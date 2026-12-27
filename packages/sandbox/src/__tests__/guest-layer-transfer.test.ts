import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerEntry,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import {
	emptyGuestLayerState,
	readGuestLayerState,
	writeGuestLayerState,
} from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import {
	fetchGuestLayer,
	GuestLayerPeerUnavailableError,
	GuestLayerPeerUnsupportedError,
	GuestLayerPrefetcher,
	type GuestLayerRangeReader,
	GuestLayerReadRefusedError,
	heldGuestLayerManifests,
	readGuestLayerObject,
} from "../unkernel/guest-layer/transfer";

const dirs: string[] = [];
function store(): GuestLayerStore {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-xfer-"));
	dirs.push(d);
	return new GuestLayerStore(d);
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

function bytes(n: number, seed: number): Uint8Array {
	const out = new Uint8Array(n);
	for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) & 0xff;
	return out;
}

/** Origin store holding a published layer of three files (one larger than a slice). */
function origin(): { s: GuestLayerStore; manifest: string; objects: string[] } {
	const s = store();
	const files = [bytes(1_000_000, 1), bytes(10, 2), bytes(70_000, 3)];
	const entries: LayerEntry[] = files.map((data, i) => ({
		path: `opt/f${i}`,
		type: "file",
		mode: 0o644,
		uid: 0,
		gid: 0,
		mtime: 1,
		size: data.length,
		hash: s.putBytes(data),
	}));
	const manifest = s.putBytes(
		serializeManifest({
			v: GUEST_LAYER_FORMAT_VERSION,
			distro: "alpine",
			arch: "aarch64",
			image: "1",
			entries,
		}),
	);
	writeGuestLayerState(s, {
		...emptyGuestLayerState("alpine"),
		base: manifest,
		published: manifest,
	});
	return { s, manifest, objects: entries.map((e) => (e.type === "file" ? e.hash : "")) };
}

/** Peer reader that serves `src` as the relay handler would. */
function peer(src: GuestLayerStore): GuestLayerRangeReader & { calls: number } {
	const fn = (async (req) => {
		fn.calls++;
		return readGuestLayerObject(src, heldGuestLayerManifests(src), req);
	}) as GuestLayerRangeReader & { calls: number };
	fn.calls = 0;
	return fn;
}

describe("guest layer transfer", () => {
	it("origin serves only objects of a held manifest, by hash", () => {
		const { s, manifest, objects } = origin();
		const held = heldGuestLayerManifests(s);
		expect(held.has(manifest)).toBe(true);
		const r = readGuestLayerObject(s, held, {
			manifest,
			hash: objects[1] as string,
			offset: 0,
			length: 100,
		});
		expect(r.size).toBe(10);
		expect(r.data.length).toBe(10);
		const stray = s.putBytes("not in any manifest");
		expect(() =>
			readGuestLayerObject(s, held, { manifest, hash: stray, offset: 0, length: 1 }),
		).toThrow(GuestLayerReadRefusedError);
		expect(() =>
			readGuestLayerObject(s, held, { manifest: stray, hash: stray, offset: 0, length: 1 }),
		).toThrow(GuestLayerReadRefusedError);
		expect(() =>
			readGuestLayerObject(s, held, { manifest, hash: "../../etc/passwd", offset: 0, length: 1 }),
		).toThrow(GuestLayerReadRefusedError);
	});

	it("transfers a layer between two hosts, resuming after an interruption partway", async () => {
		const { s: src, manifest, objects } = origin();
		const dst = store();
		const read = peer(src);
		// Host link drops after 2 range answers (the big object is mid-transfer).
		let budget = 3;
		const flaky: GuestLayerRangeReader = async (req) => {
			if (budget-- <= 0) throw new GuestLayerPeerUnavailableError("origin went offline");
			return read(req);
		};
		const first = await fetchGuestLayer({
			store: dst,
			manifest,
			read: flaky,
			concurrency: 1,
			bytesPerSecond: Number.POSITIVE_INFINITY,
		});
		expect(first.state).toBe("offline");
		expect(first.missing).toBeGreaterThan(0);
		const parts = readdirSync(dst.objectsDir).filter((n) => n.endsWith(".part"));
		expect(parts.length).toBe(1);
		const partBytes = statSync(join(dst.objectsDir, parts[0] as string)).size;
		expect(partBytes).toBeGreaterThan(0);

		// "Restart": a fresh store object over the same directory resumes from the part.
		const resumed = new GuestLayerStore(dst.root);
		const second = await fetchGuestLayer({
			store: resumed,
			manifest,
			read,
			bytesPerSecond: Number.POSITIVE_INFINITY,
		});
		expect(second).toMatchObject({ state: "complete", missing: 0, objects: 3 });
		expect(second.bytes).toBe(1_000_000 + 10 + 70_000 - partBytes);
		for (const h of objects) expect(resumed.has(h)).toBe(true);
		expect(readdirSync(resumed.objectsDir).some((n) => n.endsWith(".part"))).toBe(false);
	});

	it("rejects an object whose bytes do not match its hash and keeps nothing", async () => {
		const { s: src, manifest, objects } = origin();
		const dst = store();
		const read = peer(src);
		const corrupt: GuestLayerRangeReader = async (req) => {
			const r = await read(req);
			if (req.hash === objects[1]) return { ...r, data: r.data.map((b) => b ^ 1) };
			return r;
		};
		const st = await fetchGuestLayer({ store: dst, manifest, read: corrupt, concurrency: 1 });
		expect(st.state).toBe("failed");
		expect(st.error).toContain("SHA-256");
		expect(dst.has(objects[1] as string)).toBe(false);
		expect(existsSync(`${dst.objectPath(objects[1] as string)}.part`)).toBe(false);
	});

	it("reports an unsupported peer without fetching", async () => {
		const dst = store();
		const { manifest } = origin();
		const st = await fetchGuestLayer({
			store: dst,
			manifest,
			read: async () => {
				throw new GuestLayerPeerUnsupportedError(
					"host winbox (0.0.333) does not serve guest_layer_read",
				);
			},
		});
		expect(st).toMatchObject({ state: "unsupported", missing: 1 });
		expect(st.error).toContain("0.0.333");
	});

	it("paces received bytes to the bandwidth limit", async () => {
		const { s: src, manifest } = origin();
		const dst = store();
		let now = 0;
		let slept = 0;
		const clock = {
			now: () => now,
			sleep: async (ms: number) => {
				slept += ms;
				now += ms;
			},
		};
		const st = await fetchGuestLayer({
			store: dst,
			manifest,
			read: peer(src),
			bytesPerSecond: 1024 * 1024,
			clock,
		});
		expect(st.state).toBe("complete");
		// ~1.08 MB at 1 MiB/s: every slice after the first waits for its predecessor's share.
		expect(slept).toBeGreaterThan(650);
		expect(slept).toBeLessThan(1200);
	});

	it("a wall clock stepped back mid-transfer does not stall the pacing (#956)", async () => {
		const { s: src, manifest } = origin();
		const read = peer(src);
		const wall = Date.now();
		const waits: number[] = [];
		const realSetTimeout = globalThis.setTimeout;
		const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: () => void,
			ms?: number,
		) => {
			waits.push(ms ?? 0);
			return realSetTimeout(fn, 0);
		}) as typeof setTimeout);
		try {
			const st = await fetchGuestLayer({
				store: store(),
				manifest,
				read: async (req) => {
					// Once pacing has begun: the manifest is already charged to the limiter.
					if (req.hash !== manifest) setSystemTime(wall - 3_600_000);
					return read(req);
				},
				bytesPerSecond: 1024 * 1024,
			});
			expect(st.state).toBe("complete");
			// The layer is about 1 s of traffic, so no wait may be longer than that.
			expect(waits.length).toBeGreaterThan(0);
			expect(Math.max(...waits)).toBeLessThan(1200);
		} finally {
			timer.mockRestore();
			setSystemTime();
		}
	});

	it("prefetcher records pending, backs off while the origin is offline, then completes", async () => {
		const { s: src, manifest, objects } = origin();
		const dst = store();
		let online = false;
		const read = peer(src);
		const timers: { fn: () => void; ms: number }[] = [];
		const statuses: string[] = [];
		const pf = new GuestLayerPrefetcher({
			store: dst,
			readerFor: () => async (req) => {
				if (!online) throw new GuestLayerPeerUnavailableError("origin offline");
				return read(req);
			},
			onStatus: (_t, s) => statuses.push(s.state),
			bytesPerSecond: Number.POSITIVE_INFINITY,
			retryMinMs: 1000,
			retryMaxMs: 4000,
			setTimer: (fn, ms) => {
				const t = { fn, ms };
				timers.push(t);
				return { cancel: () => timers.splice(timers.indexOf(t), 1) };
			},
		});
		pf.request({ distro: "alpine", manifest, origin: "site-a", files: 3, bytes: 1_070_010 });
		expect(readGuestLayerState(dst, "alpine").pending).toEqual([manifest]);
		await pf.idle("alpine");
		expect(pf.status("alpine")?.state).toBe("offline");
		// One retry scheduled, never a tight loop.
		expect(timers.map((t) => t.ms)).toEqual([1000]);
		timers.shift()?.fn();
		await pf.idle("alpine");
		expect(timers.map((t) => t.ms)).toEqual([2000]);
		// Repeating the same request (a row event) neither fetches nor resets the backoff.
		const before = statuses.length;
		pf.request({ distro: "alpine", manifest, origin: "site-a", files: 3, bytes: 1_070_010 });
		pf.request({ distro: "alpine", manifest, origin: "site-a", files: 3, bytes: 1_070_010 });
		await pf.idle("alpine");
		expect(statuses.length).toBe(before);
		expect(timers.map((t) => t.ms)).toEqual([2000]);
		timers.shift()?.fn();
		await pf.idle("alpine");
		expect(timers.map((t) => t.ms)).toEqual([4000]);
		online = true;
		timers.shift()?.fn();
		await pf.idle("alpine");
		expect(statuses).toEqual(["offline", "offline", "offline", "complete"]);
		expect(timers.length).toBe(0);
		for (const h of objects) expect(dst.has(h)).toBe(true);
		pf.stop();
	});
});

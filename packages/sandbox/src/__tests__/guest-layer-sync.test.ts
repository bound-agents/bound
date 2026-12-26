import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { GUEST_LAYER_FORMAT_VERSION, serializeManifest } from "../unkernel/guest-layer/manifest";
import {
	emptyGuestLayerState,
	readGuestLayerState,
	writeGuestLayerState,
} from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { type GuestLayerRow, GuestLayerSync } from "../unkernel/guest-layer/sync";
import {
	GuestLayerPrefetcher,
	heldGuestLayerManifests,
	readGuestLayerObject,
} from "../unkernel/guest-layer/transfer";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-sync-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const HASH = "a".repeat(64);

function setup(row: GuestLayerRow | null) {
	const root = tmp();
	const store = new GuestLayerStore(join(root, "store"));
	const disk = join(root, "disk.kwdata");
	writeFileSync(disk, "disk");
	const requests: unknown[] = [];
	const published: GuestLayerRow[] = [];
	let runs = 0;
	const sync = new GuestLayerSync({
		store,
		stagingDir: join(root, "staging"),
		siteId: "local",
		readRow: () => row,
		publishRow: (_d, r) => {
			published.push(r);
		},
		prefetcher: { request: (t: unknown) => requests.push(t) } as never,
	});
	const vm = {
		distro: "alpine",
		dataDiskPath: disk,
		run: async () => {
			runs++;
			return { exitCode: 1, stdout: "", stderr: "guest broke" };
		},
	};
	return { store, sync, vm, requests, published, runs: () => runs, disk };
}

describe("GuestLayerSync", () => {
	it("does no guest work before a command when the row is unchanged or absent", async () => {
		const h = setup(null);
		expect(await h.sync.beforeCommand(h.vm)).toBeNull();
		expect(h.runs()).toBe(0);
	});

	it("asks the prefetcher and never waits when the row's objects are missing", async () => {
		const row: GuestLayerRow = {
			v: 1,
			generation: 3,
			manifest: HASH,
			origin: "peer",
			files: 1,
			bytes: 1,
			arch: "aarch64",
			image: "x",
		};
		const h = setup(row);
		expect(await h.sync.beforeCommand(h.vm)).toBeNull();
		expect(h.runs()).toBe(0);
		expect(h.requests).toEqual([
			{ distro: "alpine", manifest: HASH, origin: "peer", files: 1, bytes: 1 },
		]);
	});

	it("passes the row's totals to the fetch, which refuses a manifest that disagrees before any object read", async () => {
		const src = new GuestLayerStore(join(tmp(), "origin"));
		const data = new Uint8Array(5000).fill(7);
		const entry = {
			path: "opt/x",
			type: "file" as const,
			mode: 0o644,
			uid: 0,
			gid: 0,
			mtime: 1,
			size: data.length,
			hash: src.putBytes(data),
		};
		const manifest = src.putBytes(
			serializeManifest({
				v: GUEST_LAYER_FORMAT_VERSION,
				distro: "alpine",
				arch: "aarch64",
				image: "1",
				entries: [entry],
			}),
		);
		writeGuestLayerState(src, {
			...emptyGuestLayerState("alpine"),
			base: manifest,
			published: manifest,
		});

		const run = async (files: number, bytes: number) => {
			const dst = new GuestLayerStore(join(tmp(), "dst"));
			const reads: string[] = [];
			const statuses: { state: string; error?: string }[] = [];
			const prefetcher = new GuestLayerPrefetcher({
				store: dst,
				readerFor: () => async (req) => {
					reads.push(req.hash);
					return readGuestLayerObject(src, heldGuestLayerManifests(src), req);
				},
				onStatus: (_t, s) => statuses.push(s),
				bytesPerSecond: Number.POSITIVE_INFINITY,
				setTimer: () => ({ cancel: () => {} }),
			});
			const row: GuestLayerRow = {
				v: 1,
				generation: 1,
				manifest,
				origin: "peer",
				files,
				bytes,
				arch: "aarch64",
				image: "1",
			};
			const sync = new GuestLayerSync({
				store: dst,
				stagingDir: join(dst.root, "..", "staging"),
				siteId: "local",
				readRow: () => row,
				publishRow: () => {},
				prefetcher,
			});
			sync.refresh("alpine");
			await prefetcher.idle("alpine");
			prefetcher.stop();
			return { dst, reads, statuses, object: entry.hash };
		};

		const lying = await run(1, 999_999);
		expect(lying.statuses[0]?.state).toBe("failed");
		expect(lying.statuses[0]?.error).toContain("replicated row says 1 / 999999");
		// Only the manifest was read; no object of it.
		expect(lying.reads.every((h) => h === manifest)).toBe(true);
		expect(lying.dst.has(lying.object)).toBe(false);

		const honest = await run(1, 5000);
		expect(honest.statuses[0]?.state).toBe("complete");
		expect(honest.dst.has(honest.object)).toBe(true);
	});

	it("skips capture at stop when the disk stamp is unchanged", async () => {
		const h = setup(null);
		await h.sync.onStop(h.vm);
		expect(h.runs()).toBe(1);
		// Failed capture: no stamp written, so the next stop captures again.
		h.sync.afterStop(h.vm);
		expect(readGuestLayerState(h.store, "alpine").disk).toBeNull();
		const warning = await h.sync.beforeCommand(h.vm);
		expect(warning).toContain("capturing the guest root layer of alpine");
		expect(warning).toContain("guest's files are unchanged");
		expect(h.published).toEqual([]);

		const { statSync } = await import("node:fs");
		const st = statSync(h.disk);
		const state = readGuestLayerState(h.store, "alpine");
		writeGuestLayerState(h.store, { ...state, disk: { size: st.size, mtimeMs: st.mtimeMs } });
		const fresh = new GuestLayerSync({
			store: h.store,
			stagingDir: join(h.store.root, "..", "staging"),
			siteId: "local",
			readRow: () => null,
			publishRow: () => {},
		});
		await fresh.onStop(h.vm);
		expect(h.runs()).toBe(1);
	});
	it("reports a stored invalid legacy manifest before running any guest work (#910)", async () => {
		const row: GuestLayerRow = {
			v: 1,
			generation: 1,
			manifest: HASH,
			origin: "peer",
			files: 0,
			bytes: 0,
			arch: "aarch64",
			image: "1",
		};
		const h = setup(row);
		row.manifest = h.store.putBytes(
			serializeManifest({
				v: 1,
				distro: "alpine",
				arch: "aarch64",
				image: "1",
				entries: [
					{ path: "a", type: "symlink", target: "b/.ssh", uid: 0, gid: 0, mtime: 1 },
					{ path: "b", type: "symlink", target: "root", uid: 0, gid: 0, mtime: 1 },
				],
			}),
		);
		expect(await h.sync.beforeCommand(h.vm)).toContain("boundctl guest-layer remove alpine --yes");
		expect(h.runs()).toBe(0);
		expect(h.published).toEqual([]);
	});
});

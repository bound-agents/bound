import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	applyToGuest,
	clearGuestLayerStaging,
	writeStagedFile,
} from "../unkernel/guest-layer/guest";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerEntry,
	type LayerManifest,
	manifestStructureError,
	mergeManifests,
	normalizeManifest,
	parseManifest,
	planApply,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import { fetchGuestLayer, readGuestLayerObject } from "../unkernel/guest-layer/transfer";
import { GuestLayerPathError, restoreLayerTree } from "../unkernel/guest-layer/tree";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-sec-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const own = { uid: 0, gid: 0, mtime: 1_700_000_000 };
const dir = (path: string): LayerEntry => ({ path, type: "dir", mode: 0o755, ...own });
const link = (path: string, target: string): LayerEntry => ({
	path,
	type: "symlink",
	...own,
	target,
});
const file = (path: string, hash: string, size: number): LayerEntry => ({
	path,
	type: "file",
	mode: 0o644,
	...own,
	size,
	hash,
});
const H = "a".repeat(64);
function manifest(entries: LayerEntry[]): LayerManifest {
	return normalizeManifest({
		v: GUEST_LAYER_FORMAT_VERSION,
		distro: "alpine",
		arch: "aarch64",
		image: "3.21",
		entries,
	});
}
const GUEST = { distro: "alpine", arch: "aarch64" };

describe("B1: no write through a link", () => {
	it("refuses a file beneath a symlink in the manifest", () => {
		const m = manifest([dir("usr"), link("usr/x", "/home/user"), file("usr/x/.profile", H, 1)]);
		expect(manifestStructureError(m)).toContain("usr/x/.profile lies beneath usr/x");
		expect(() => parseManifest(serializeManifest(m))).toThrow("refusing layer manifest");
	});

	it("refuses symlinks that lead to an excluded root, directly or through a chain", () => {
		expect(manifestStructureError(manifest([link("usr/x", "/home/user")]))).toContain(
			"excluded /home",
		);
		expect(manifestStructureError(manifest([link("usr/x", "../root/.ssh")]))).toContain(
			"excluded /root/.ssh",
		);
		const chain = manifest([link("a", "b"), link("b", "c/.."), link("c", "/root"), dir("root")]);
		expect(manifestStructureError(manifest([link("a", "b"), link("b", "/home")]))).toContain(
			"excluded /home",
		);
		expect(manifestStructureError(chain)).toBeNull();
		expect(manifestStructureError(manifest([link("a", "r/.ssh"), link("r", "/root")]))).toContain(
			"excluded /root/.ssh",
		);
		expect(manifestStructureError(manifest([link("a", "b"), link("b", "a")]))).toContain(
			"does not resolve",
		);
		// An ordinary link stays allowed.
		expect(manifestStructureError(manifest([link("usr/bin/vi", "/bin/busybox")]))).toBeNull();
	});

	it("refuses a file beneath a link the target already holds, and writes nothing", () => {
		const store = new GuestLayerStore(tmp());
		const hash = store.putBytes("x");
		const dest = tmp();
		const outside = tmp();
		const from = manifest([link("opt", outside)]);
		symlinkSync(outside, join(dest, "opt"));
		const to = manifest([file("opt/f", hash, 1)]);
		expect(() => restoreLayerTree({ store, manifest: to, from, dest, expect: GUEST })).toThrow(
			GuestLayerPathError,
		);
		expect(existsSync(join(outside, "f"))).toBe(false);
	});

	it("writes links in a final pass", () => {
		const plan = planApply(null, manifest([link("a", "b"), dir("b"), file("c", H, 1)]));
		expect(plan.writes.map((e) => e.type)).toEqual(["dir", "file", "symlink"]);
	});

	it("follows a link before a later `..`, as the guest does (#918)", () => {
		// opt/d/.. is /root, not /opt: the link is followed first.
		expect(
			manifestStructureError(manifest([link("opt/d", "/root/sub"), link("opt/x", "d/../.ssh")])),
		).toContain("excluded /root/.ssh");
		expect(() =>
			parseManifest(
				serializeManifest(manifest([link("opt/d", "/root/sub"), link("opt/x", "d/../.ssh")])),
			),
		).toThrow("refusing layer manifest");
		// The other direction: the text reads /root/.ssh, the guest reaches /usr/.ssh.
		expect(
			manifestStructureError(manifest([link("root/d", "/usr/lib"), link("root/x", "d/../.ssh")])),
		).toBeNull();
	});

	it("follows `..` through a chain of two links and in an absolute target", () => {
		const chain = manifest([
			link("a", "/srv/b/../../.gnupg"),
			link("srv/b", "c/k"),
			link("srv/c", "/root/m"),
		]);
		// srv/b -> srv/c/k -> root/m/k; ../.. -> root; root/.gnupg is excluded.
		expect(manifestStructureError(chain)).toContain("excluded /root/.gnupg");
		expect(manifestStructureError(manifest([link("a", "/usr/../root/.ssh")]))).toContain(
			"excluded /root/.ssh",
		);
		// `..` above the root stays at the root, as in the kernel.
		expect(manifestStructureError(manifest([link("a", "/../../root/.ssh")]))).toContain(
			"excluded /root/.ssh",
		);
	});

	it("refuses a receiving layer whose chained link leads to an excluded path", () => {
		const store = new GuestLayerStore(tmp());
		const to = manifest([dir("opt"), link("opt/d", "/root/sub"), link("opt/x", "d/../.ssh")]);
		expect(() =>
			restoreLayerTree({ store, manifest: to, from: null, dest: tmp(), expect: GUEST }),
		).toThrow(GuestLayerPathError);
	});

	it("keeps ordinary package links", () => {
		const m = manifest([
			dir("usr"),
			dir("usr/bin"),
			dir("usr/lib"),
			link("usr/bin/python3", "python3.12"),
			link("usr/bin/python3.12", "../lib/python/bin/python3.12"),
			link("usr/lib/python", "python3.12"),
			link("usr/lib/libz.so", "libz.so.1"),
			link("usr/lib/libz.so.1", "./libz.so.1.3"),
			link("etc/alternatives/vi", "/usr/bin/vim.basic"),
			link("usr/bin/vi", "/etc/alternatives/vi"),
			link("etc/ssl/certs/ca.pem", "../../../usr/share/ca-certificates/ca.crt"),
		]);
		expect(manifestStructureError(m)).toBeNull();
	});

	it("bounds the work for many links with long targets, and refuses what it cannot finish", () => {
		const entries: LayerEntry[] = [];
		for (let i = 0; i < 50; i++) {
			entries.push(link(`l${i}`, `${"x/../".repeat(800)}l${i + 1}`));
		}
		const started = performance.now();
		expect(manifestStructureError(manifest(entries))).toContain("does not resolve");
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("B2: staged lists never follow a planted link", () => {
	it("replaces a planted symlink without touching its target", () => {
		const staging = tmp();
		const victim = join(tmp(), "victim");
		writeFileSync(victim, "host data");
		symlinkSync(victim, join(staging, "remove"));
		writeStagedFile(staging, "remove", "./x\n");
		expect(readFileSync(victim, "utf8")).toBe("host data");
		expect(lstatSync(join(staging, "remove")).isFile()).toBe(true);
		expect(readFileSync(join(staging, "remove"), "utf8")).toBe("./x\n");
	});

	it("replaces a planted directory and refuses a staging dir that is a link", () => {
		const staging = tmp();
		mkdirSync(join(staging, "keep"));
		writeStagedFile(staging, "keep", "");
		expect(lstatSync(join(staging, "keep")).isFile()).toBe(true);
		const real = tmp();
		const linked = join(tmp(), "staging");
		symlinkSync(real, linked);
		expect(() => writeStagedFile(linked, "want", "./a\n")).toThrow("not a directory");
		expect(existsSync(join(real, "want"))).toBe(false);
	});
});

describe("#817 rework: each run stages in its own fresh directory", () => {
	it("two applies get distinct unpredictable dirs, removed after success and failure", async () => {
		const stagingHost = tmp();
		const store = new GuestLayerStore(tmp());
		const paths = { upper: "/u", merged: "/", staging: "/run/bound/layer", stagingHost };
		const seen: string[] = [];
		let fail = false;
		const runner = async (argv: string[]) => {
			const guest = argv[4] as string;
			seen.push(guest);
			const host = join(stagingHost, guest.slice("/run/bound/layer/".length));
			expect(readFileSync(join(host, "remove"), "utf8")).toBe(seen.length === 1 ? "" : "./opt\n");
			// NTFS keeps no permission bits (a directory reads back as 0o666), so the
			// 0o700 is a POSIX-host protection only.
			if (process.platform !== "win32") expect(lstatSync(host).mode & 0o777).toBe(0o700);
			return { exitCode: fail ? 1 : 0, stdout: "", stderr: "boom" };
		};
		const first = manifest([dir("opt")]);
		await applyToGuest({ runner, store, paths, manifest: first, expect: GUEST });
		fail = true;
		const second = manifest([file("opt", store.putBytes("x"), 1)]);
		await expect(
			applyToGuest({ runner, store, paths, manifest: second, from: first, expect: GUEST }),
		).rejects.toThrow("boom");
		expect(seen).toHaveLength(2);
		expect(seen[0]).not.toBe(seen[1]);
		for (const s of seen) expect(s).toMatch(/^\/run\/bound\/layer\/run-[0-9a-f]{32}$/);
		expect(readdirSync(stagingHost)).toEqual([]);
	});

	it("clears leftovers at start without following a planted link", () => {
		const stagingHost = tmp();
		const victimDir = tmp();
		writeFileSync(join(victimDir, "keep"), "host data");
		mkdirSync(join(stagingHost, "run-old"));
		writeFileSync(join(stagingHost, "run-old", "list"), "stale");
		symlinkSync(victimDir, join(stagingHost, "planted"));
		clearGuestLayerStaging(stagingHost);
		expect(readdirSync(stagingHost)).toEqual([]);
		expect(readFileSync(join(victimDir, "keep"), "utf8")).toBe("host data");
	});
});

describe("B3: peer-reported sizes are bounded", () => {
	function origin(entries: (hash: string) => LayerEntry[]) {
		const store = new GuestLayerStore(tmp());
		const hash = store.putBytes("payload");
		const m = manifest(entries(hash));
		const mh = store.putBytes(serializeManifest(m));
		let objectReads = 0;
		const read = async (req: {
			manifest: string;
			hash: string;
			offset: number;
			length: number;
		}) => {
			if (req.hash !== mh) objectReads++;
			return readGuestLayerObject(store, new Set([mh]), req);
		};
		return { mh, read, reads: () => objectReads };
	}

	it("refuses a manifest the origin says is huge", async () => {
		const target = new GuestLayerStore(tmp());
		const status = await fetchGuestLayer({
			store: target,
			manifest: H,
			read: async () => ({ size: 2 ** 53, data: new Uint8Array(0) }),
		});
		expect(status.state).toBe("failed");
		expect(status.error).toContain("manifest limit");
	});

	it("applies limits, row totals and free space before fetching any object", async () => {
		const big = origin((h) => [file("f", h, 5 * 1024 * 1024)]);
		const s1 = await fetchGuestLayer({
			store: new GuestLayerStore(tmp()),
			manifest: big.mh,
			read: big.read,
			limits: { maxFileBytes: 1024 * 1024 },
		});
		expect(s1.state).toBe("failed");
		expect(s1.error).toContain("per-file limit");

		const ok = origin((h) => [file("f", h, 7)]);
		const s2 = await fetchGuestLayer({
			store: new GuestLayerStore(tmp()),
			manifest: ok.mh,
			read: ok.read,
			expect: { files: 1, bytes: 1 },
		});
		expect(s2.error).toContain("replicated row says");
		const s3 = await fetchGuestLayer({
			store: new GuestLayerStore(tmp()),
			manifest: ok.mh,
			read: ok.read,
			freeBytes: () => 3,
		});
		expect(s3.error).toContain("free");
		expect(big.reads() + ok.reads()).toBe(0);

		const s4 = await fetchGuestLayer({
			store: new GuestLayerStore(tmp()),
			manifest: ok.mh,
			read: ok.read,
			expect: { files: 1, bytes: 7 },
		});
		expect(s4.state).toBe("complete");
	});
});

describe("B4: a file never has children", () => {
	it("refuses a manifest with a file and a path beneath it", () => {
		const m = manifest([file("opt", H, 1), file("opt/x", H, 1)]);
		expect(() => parseManifest(serializeManifest(m))).toThrow("opt/x lies beneath opt");
	});

	describe("#817 rework: entry type changes on the target", () => {
		it("symlink to directory: the link is held for checks and removed before extraction", () => {
			const from = manifest([dir("usr"), link("usr/x", "/home/user")]);
			const to = manifest([dir("usr"), dir("usr/x"), file("usr/x/.profile", H, 1)]);
			const plan = planApply(from, to);
			expect(plan.removals).toContain("usr/x");
			expect(manifestStructureError(to, from)).toBeNull();
			// A link the new layer keeps identical needs no removal; a changed one is held.
			const safeFrom = manifest([dir("usr"), link("usr/x", "/opt")]);
			const kept = manifest([dir("usr"), link("usr/x", "/opt"), file("usr/y", H, 1)]);
			expect(manifestStructureError(kept, safeFrom)).toBeNull();
			expect(planApply(safeFrom, kept).removals).not.toContain("usr/x");
			const under = manifest([dir("usr"), file("usr/x/a", H, 1)]);
			expect(manifestStructureError(under, safeFrom)).toContain("lies beneath symlink usr/x");
		});

		it("file to directory and directory to file are removed first", () => {
			const a = manifest([dir("opt"), file("opt/t", H, 1)]);
			const b = manifest([dir("opt"), dir("opt/t"), file("opt/t/x", H, 1)]);
			expect(planApply(a, b).removals).toContain("opt/t");
			expect(planApply(b, a).removals).toContain("opt/t");
		});

		it("never removes excluded paths and refuses a type change over one", () => {
			const from = manifest([dir("root"), link("root/.ssh", "/opt")]);
			const to = manifest([dir("root"), file("root/x", H, 1)]);
			expect(planApply(from, to).removals).not.toContain("root/.ssh");
			const overRoot = manifest([file("root", H, 1)]);
			expect(manifestStructureError(overRoot, manifest([dir("root")]))).toContain(
				"holds excluded paths",
			);
		});

		it("restore turns a held link into a directory without writing through it", () => {
			const store = new GuestLayerStore(tmp());
			const hash = store.putBytes("x");
			const dest = tmp();
			const victim = tmp();
			mkdirSync(join(dest, "usr"));
			symlinkSync(victim, join(dest, "usr/x"));
			const from = manifest([dir("usr"), link("usr/x", "/home/user")]);
			const to = manifest([dir("usr"), dir("usr/x"), file("usr/x/.profile", hash, 1)]);
			restoreLayerTree({ store, manifest: to, dest, from, expect: GUEST });
			expect(lstatSync(join(dest, "usr/x")).isDirectory()).toBe(true);
			expect(readFileSync(join(dest, "usr/x/.profile"), "utf8")).toBe("x");
			expect(existsSync(join(victim, ".profile"))).toBe(false);
		});
	});

	it("makes descendants follow the winning parent in a merge and reports them", () => {
		const base = manifest([dir("opt")]);
		const local = manifest([{ ...file("opt", H, 1), mtime: own.mtime + 10 }]);
		const remote = manifest([dir("opt"), file("opt/x", H, 1)]);
		const merged = mergeManifests(base, local, remote);
		expect(merged.manifest.entries.map((e) => e.path)).toEqual(["opt"]);
		expect(merged.conflicts).toContain("opt/x");
		expect(manifestStructureError(merged.manifest)).toBeNull();
	});
});

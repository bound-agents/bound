import { afterEach, describe, expect, it } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerManifest,
	manifestObjects,
	parseManifest,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import { GuestLayerIntegrityError, GuestLayerStore } from "../unkernel/guest-layer/store";
import {
	captureLayerTree,
	GuestLayerLimitError,
	GuestLayerMismatchError,
	GuestLayerPathError,
	hostLinkTarget,
	restoreLayerTree,
	symlinkEscapesRoot,
} from "../unkernel/guest-layer/tree";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const GUEST = { distro: "alpine", arch: "aarch64" };
const WIN = process.platform === "win32";
const VOLUME = "guest root layer of alpine at /data/distros/alpine/upper on the bms_bash data disk";

function sampleTree(): string {
	const root = tmp();
	mkdirSync(join(root, "usr/local/bin"), { recursive: true });
	writeFileSync(join(root, "usr/local/bin/tool"), "#!/bin/sh\necho hi\n");
	chmodSync(join(root, "usr/local/bin/tool"), 0o750);
	writeFileSync(join(root, "usr/local/lib.so"), new Uint8Array(70_000).fill(7));
	chmodSync(join(root, "usr/local/lib.so"), 0o640);
	symlinkSync("tool", join(root, "usr/local/bin/alias"));
	symlinkSync("/usr/local/bin/tool", join(root, "usr/local/bin/abs"));
	chmodSync(join(root, "usr/local"), 0o711);
	utimesSync(join(root, "usr/local/bin/tool"), 1_700_000_000, 1_700_000_000);
	// Excluded secrets and mount points never leave the host.
	mkdirSync(join(root, "root/.ssh"), { recursive: true });
	writeFileSync(join(root, "root/.ssh/id_ed25519"), "secret");
	mkdirSync(join(root, "tmp"));
	writeFileSync(join(root, "tmp/scratch"), "x");
	return root;
}

function capture(root: string, store: GuestLayerStore, extra: object = {}) {
	return captureLayerTree({ store, root, ...GUEST, image: "3.21", volume: VOLUME, ...extra });
}

function remoteCopy(from: GuestLayerStore, to: GuestLayerStore, manifest: LayerManifest) {
	return Promise.all(
		[...manifestObjects(manifest)].map(([hash, size]) =>
			to.fetch(hash, size, async (h, off, len) => from.readSlice(h, off, len), 1024),
		),
	);
}

describe("guest layer tree capture and restore", () => {
	it("round-trips a tree into another directory and store, keeping modes, owners, times and links", async () => {
		const src = sampleTree();
		const a = new GuestLayerStore(tmp());
		const cap = capture(src, a);
		expect(cap.files).toBe(2);
		expect(cap.bytes).toBe(70_000 + 18);
		const paths = cap.manifest.entries.map((e) => e.path);
		expect(paths).not.toContain("root/.ssh/id_ed25519");
		expect(paths).not.toContain("tmp/scratch");
		// The manifest is an object too, and parses back to the same layer.
		expect(parseManifest(a.readText(cap.manifestHash))).toEqual(cap.manifest);

		const b = new GuestLayerStore(tmp());
		await remoteCopy(a, b, cap.manifest);
		const dest = tmp();
		const res = restoreLayerTree({ store: b, manifest: cap.manifest, dest, expect: GUEST });
		// NTFS has no POSIX owners, so restore there reports every entry instead.
		if (!WIN) expect(res.ownershipSkipped).toEqual([]);

		expect(readFileSync(join(dest, "usr/local/bin/tool"), "utf8")).toBe("#!/bin/sh\necho hi\n");
		// NTFS keeps no permission bits (lstat reports 0o666 for every entry), so
		// the modes set above never reach the source tree's manifest there.
		if (!WIN) {
			expect(lstatSync(join(dest, "usr/local/bin/tool")).mode & 0o7777).toBe(0o750);
			expect(lstatSync(join(dest, "usr/local/lib.so")).mode & 0o7777).toBe(0o640);
			expect(lstatSync(join(dest, "usr/local")).mode & 0o7777).toBe(0o711);
		}
		expect(Math.floor(lstatSync(join(dest, "usr/local/bin/tool")).mtimeMs / 1000)).toBe(
			1_700_000_000,
		);
		const link = (p: string) => hostLinkTarget(readlinkSync(join(dest, p)), process.platform);
		expect(link("usr/local/bin/alias")).toBe("tool");
		expect(link("usr/local/bin/abs")).toBe("/usr/local/bin/tool");
		const st = lstatSync(join(dest, "usr/local/lib.so"));
		const entry = cap.manifest.entries.find((e) => e.path === "usr/local/lib.so");
		expect(entry && entry.type === "file" && [entry.uid, entry.gid]).toEqual([st.uid, st.gid]);

		// Recapturing the restored copy gives the same layer.
		const again = capture(dest, b);
		expect(serializeManifest(again.manifest)).toBe(serializeManifest(cap.manifest));
	});

	it("records ownership it cannot set instead of failing", () => {
		if (process.getuid?.() === 0) return;
		const store = new GuestLayerStore(tmp());
		const hash = store.putBytes("x");
		const manifest: LayerManifest = {
			v: GUEST_LAYER_FORMAT_VERSION,
			...GUEST,
			image: "3.21",
			entries: [
				{ path: "etc/owned", type: "file", mode: 0o600, uid: 0, gid: 0, mtime: 1, size: 1, hash },
			],
		};
		const res = restoreLayerTree({ store, manifest, dest: tmp(), expect: GUEST });
		expect(res.ownershipSkipped).toEqual(["etc/owned"]);
	});

	it("reports every owner as unset on Windows, where chown does nothing", () => {
		const store = new GuestLayerStore(tmp());
		const hash = store.putBytes("x");
		const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mtime: 1 };
		const manifest: LayerManifest = {
			v: GUEST_LAYER_FORMAT_VERSION,
			...GUEST,
			image: "3.21",
			entries: [
				{ path: "etc", type: "dir", mode: 0o755, ...own },
				{ path: "etc/owned", type: "file", mode: 0o600, ...own, size: 1, hash },
			],
		};
		const res = restoreLayerTree({
			store,
			manifest,
			dest: tmp(),
			expect: GUEST,
			platform: "win32",
		});
		expect(res.ownershipSkipped).toEqual(["etc", "etc/owned"]);
	});

	it("reads Windows link targets with `\\` separators before the escape check", () => {
		const src = tmp();
		// What readlink returns on Windows for a link made as ../../../etc/passwd.
		symlinkSync("..\\..\\..\\etc\\passwd", join(src, "leak"));
		symlinkSync("bin\\tool", join(src, "ok"));
		// Windows gives an absolute target the current drive: /usr/bin/tool reads back as this.
		symlinkSync("D:\\usr\\bin\\tool", join(src, "abs"));
		const cap = capture(src, new GuestLayerStore(tmp()), { platform: "win32" });
		expect(cap.skipped).toEqual(["leak"]);
		expect(cap.manifest.entries).toMatchObject([
			{ path: "abs", target: "/usr/bin/tool" },
			{ path: "ok", target: "bin/tool" },
		]);
		expect(hostLinkTarget("a\\b", "linux")).toBe("a\\b");
		expect(hostLinkTarget("D:/usr", "linux")).toBe("D:/usr");
	});

	it("refuses on Windows a link target holding `\\`, which Windows reads as a separator", () => {
		const store = new GuestLayerStore(tmp());
		const own = { uid: 0, gid: 0, mtime: 1 };
		const manifest: LayerManifest = {
			v: GUEST_LAYER_FORMAT_VERSION,
			...GUEST,
			image: "3.21",
			entries: [{ path: "usr/x", type: "symlink", ...own, target: "a\\..\\..\\..\\outside" }],
		};
		const dest = tmp();
		expect(() =>
			restoreLayerTree({ store, manifest, dest, expect: GUEST, platform: "win32" }),
		).toThrow(GuestLayerPathError);
		expect(existsSync(join(dest, "usr"))).toBe(false);
	});

	it("applies deletions, whiteouts and opaque directories as a difference", () => {
		const src = sampleTree();
		const store = new GuestLayerStore(tmp());
		const first = capture(src, store).manifest;
		const dest = tmp();
		restoreLayerTree({ store, manifest: first, dest, expect: GUEST });
		// The image's own files on the target.
		mkdirSync(join(dest, "etc/apk"), { recursive: true });
		writeFileSync(join(dest, "etc/motd"), "image");
		writeFileSync(join(dest, "etc/apk/old"), "image");

		const next: LayerManifest = {
			...first,
			entries: [
				...first.entries.filter((e) => e.path !== "usr/local/lib.so"),
				{ path: "etc", type: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 1 },
				{ path: "etc/motd", type: "whiteout" },
				{ path: "etc/apk", type: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 1, opaque: true },
			],
		};
		// Owners of the synthetic entries follow the test user so restore can apply them.
		for (const e of next.entries) {
			if (e.type !== "whiteout" && e.uid === 0)
				Object.assign(e, { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 });
		}
		const res = restoreLayerTree({ store, manifest: next, dest, from: first, expect: GUEST });
		expect(existsSync(join(dest, "usr/local/lib.so"))).toBe(false);
		expect(res.unrestorable).toEqual(["usr/local/lib.so"]);
		expect(existsSync(join(dest, "etc/motd"))).toBe(false);
		expect(existsSync(join(dest, "etc/apk/old"))).toBe(false);
		expect(existsSync(join(dest, "usr/local/bin/tool"))).toBe(true);
	});

	it("refuses paths and symlinks that escape the root, before writing anything", () => {
		const store = new GuestLayerStore(tmp());
		const base = { v: GUEST_LAYER_FORMAT_VERSION, ...GUEST, image: "3.21" } as const;
		const owner = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mtime: 1 };
		const dest = tmp();
		const escaping: LayerManifest = {
			...base,
			entries: [
				{ path: "aaa", type: "dir", mode: 0o755, ...owner },
				{ path: "usr/evil", type: "symlink", ...owner, target: "../../outside" },
			],
		};
		expect(() => restoreLayerTree({ store, manifest: escaping, dest, expect: GUEST })).toThrow(
			GuestLayerPathError,
		);
		expect(existsSync(join(dest, "aaa"))).toBe(false);
		const dotdot: LayerManifest = { ...base, entries: [{ path: "../x", type: "whiteout" }] };
		expect(() => restoreLayerTree({ store, manifest: dotdot, dest, expect: GUEST })).toThrow(
			GuestLayerPathError,
		);
		expect(() => parseManifest(JSON.stringify(dotdot))).toThrow("invalid path");

		// A parent that is a link out of the root is never followed.
		const outside = tmp();
		symlinkSync(outside, join(dest, "usr"));
		const hash = store.putBytes("payload");
		const through: LayerManifest = {
			...base,
			entries: [{ path: "usr/x", type: "file", mode: 0o644, ...owner, size: 7, hash }],
		};
		expect(() => restoreLayerTree({ store, manifest: through, dest, expect: GUEST })).toThrow(
			GuestLayerPathError,
		);
		expect(existsSync(join(outside, "x"))).toBe(false);

		expect(symlinkEscapesRoot("a/b", "../../c")).toBe(true);
		expect(symlinkEscapesRoot("a/b", "../c")).toBe(false);
		expect(symlinkEscapesRoot("a/b", "/etc/passwd")).toBe(false);
	});

	it("skips escaping links during capture", () => {
		const src = tmp();
		symlinkSync("../../../etc/passwd", join(src, "leak"));
		const cap = capture(src, new GuestLayerStore(tmp()));
		expect(cap.skipped).toEqual(["leak"]);
		expect(cap.manifest.entries).toEqual([]);
	});

	it("refuses a layer from another distro or architecture cleanly", () => {
		const src = sampleTree();
		const store = new GuestLayerStore(tmp());
		const { manifest } = capture(src, store);
		const dest = tmp();
		expect(() =>
			restoreLayerTree({ store, manifest, dest, expect: { distro: "alpine", arch: "x86_64" } }),
		).toThrow(GuestLayerMismatchError);
		expect(() =>
			restoreLayerTree({ store, manifest, dest, expect: { distro: "debian", arch: "aarch64" } }),
		).toThrow("alpine/aarch64");
		expect(existsSync(join(dest, "usr"))).toBe(false);
		// Another image version of the same distro applies and says so.
		const res = restoreLayerTree({
			store,
			manifest,
			dest,
			from: { ...manifest, image: "3.20", entries: [] },
			expect: GUEST,
		});
		expect(res.imageChanged).toBe(true);
	});

	it("verifies received chunks and resumes an interrupted fetch", async () => {
		const a = new GuestLayerStore(tmp());
		const data = new Uint8Array(5000).map((_, i) => i % 251);
		const hash = a.putBytes(data);
		const b = new GuestLayerStore(tmp());

		const tampered = async (h: string, off: number, len: number) => {
			const s = a.readSlice(h, off, len);
			return off === 0 ? s.map((x) => x ^ 1) : s;
		};
		await expect(b.fetch(hash, data.length, tampered, 1024)).rejects.toThrow(
			GuestLayerIntegrityError,
		);
		expect(b.has(hash)).toBe(false);
		expect(existsSync(`${b.objectPath(hash)}.part`)).toBe(false);

		let calls = 0;
		const flaky = async (h: string, off: number, len: number) => {
			if (++calls === 3) throw new Error("link dropped");
			return a.readSlice(h, off, len);
		};
		await expect(b.fetch(hash, data.length, flaky, 1024)).rejects.toThrow("link dropped");
		const offsets: number[] = [];
		await b.fetch(
			hash,
			data.length,
			async (h, off, len) => {
				offsets.push(off);
				return a.readSlice(h, off, len);
			},
			1024,
		);
		expect(offsets[0]).toBe(2048);
		expect(b.has(hash)).toBe(true);
	});

	it("refuses a store object whose bytes no longer match its hash", () => {
		const src = sampleTree();
		const store = new GuestLayerStore(tmp());
		const { manifest } = capture(src, store);
		const tool = manifest.entries.find((e) => e.path === "usr/local/bin/tool");
		if (tool?.type !== "file") throw new Error("missing tool");
		writeFileSync(store.objectPath(tool.hash), "#!/bin/sh\nrm -rf /\n");
		const dest = tmp();
		expect(() => restoreLayerTree({ store, manifest, dest, expect: GUEST })).toThrow(
			GuestLayerIntegrityError,
		);
		expect(existsSync(join(dest, "usr/local/bin/tool"))).toBe(false);
	});

	it("finishes an interrupted restore when run again", () => {
		const src = sampleTree();
		const store = new GuestLayerStore(tmp());
		const { manifest } = capture(src, store);
		const dest = tmp();
		let steps = 0;
		expect(() =>
			restoreLayerTree({
				store,
				manifest,
				dest,
				expect: GUEST,
				onStep: () => {
					if (++steps === 4) throw new Error("host stopped");
				},
			}),
		).toThrow("host stopped");
		expect(existsSync(join(dest, "usr/local/lib.so"))).toBe(false);
		restoreLayerTree({ store, manifest, dest, expect: GUEST });
		expect(serializeManifest(capture(dest, store).manifest)).toBe(serializeManifest(manifest));
	});

	it("names the volume and the limit when a layer is too large", () => {
		const src = sampleTree();
		const store = new GuestLayerStore(tmp());
		expect(() => capture(src, store, { limits: { maxBytes: 1000 } })).toThrow(
			`${VOLUME} holds at least 70018 bytes of files, over the layer limit of 1000 bytes; the layer was not published`,
		);
		expect(() => capture(src, store, { limits: { maxFileBytes: 100 } })).toThrow(
			"over the per-file limit of 100 bytes",
		);
		try {
			capture(src, store, { limits: { maxEntries: 2 } });
			throw new Error("no limit error");
		} catch (error) {
			expect(error).toBeInstanceOf(GuestLayerLimitError);
			expect((error as GuestLayerLimitError).volume).toBe(VOLUME);
			expect((error as Error).message).toContain("entry limit of 2");
		}
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { captureFromGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import { parseManifest, serializeManifest } from "../unkernel/guest-layer/manifest";
import {
	collectGuestLayerGarbage,
	emptyGuestLayerState,
	readGuestLayerState,
	writeGuestLayerState,
} from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import {
	GUEST_LAYER_STAGING_MOUNT,
	type GuestLayerRow,
	GuestLayerSync,
	type GuestLayerSyncOptions,
} from "../unkernel/guest-layer/sync";

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-intent-"));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

const gstat = Bun.which("gstat");
const shellUsable =
	process.platform !== "win32" && (process.platform === "linux" || gstat !== null);
const UPPER = "/data/distros/alpine/upper";
const BIG = "opt/big";

/**
 * A fake guest: one host directory is both the upper layer and the merged
 * root, and guest paths in the scripts' arguments are mapped onto it.
 * `dieAfterHalf` apply runs extract, then leave the big file half written
 * with a fresh mtime and fail, as an expiry midway through tar -x does.
 */
function fakeGuest(stagingDir: string, skewSeconds = 0) {
	const root = tmp();
	mkdirSync(join(root, "usr/lib"), { recursive: true });
	writeFileSync(join(root, "usr/lib/kw-distro"), "alpine\n");
	writeFileSync(join(root, "usr/lib/kw-image"), "1\n");
	const shim = tmp();
	if (gstat) symlinkSync(gstat, join(shim, "stat"));
	// The guest's clocks: wall (the host's, shifted) and monotonic uptime.
	const uptime = join(shim, "uptime");
	let skew = 0;
	const setSkew = (seconds: number) => {
		skew = seconds;
		writeFileSync(join(shim, "date"), `#!/bin/sh\nexpr $(/bin/date +%s) + ${skew}\n`, {
			mode: 0o755,
		});
	};
	setSkew(skewSeconds);
	const map = (a: string) =>
		a === UPPER || a === "/"
			? root
			: a.startsWith(`${GUEST_LAYER_STAGING_MOUNT}/`)
				? join(stagingDir, a.slice(GUEST_LAYER_STAGING_MOUNT.length + 1))
				: a;
	let dieAfterHalf = 0;
	/** Seconds the wall clock jumps forward just before the dying write. */
	let jump = 0;
	/** Seconds the wall clock steps after the partial file is stamped. */
	let step = 0;
	/** The VM is gone once an apply dies: later calls fail. */
	let vmGone = false;
	let gone = false;
	const run: GuestRunner = async (argv) => {
		if (gone) throw new Error("the VM stopped during the guest root layer step");
		const args = argv.slice(0, 4);
		if (args[2]?.includes("/proc/uptime")) {
			writeFileSync(uptime, `${(performance.now() / 1000).toFixed(2)} 0.00\n`);
			args[2] = args[2].replace("/proc/uptime", uptime);
		}
		const proc = Bun.spawn([...args, ...argv.slice(4).map(map)], {
			cwd: shim,
			env: { ...process.env, PATH: `${shim}:${process.env.PATH ?? ""}`, COPYFILE_DISABLE: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (argv[2]?.includes("apply.tar") && dieAfterHalf > 0) {
			dieAfterHalf--;
			setSkew(skew + jump);
			const big = join(root, BIG);
			truncateSync(big, Math.floor(readFileSync(big).length / 2));
			const now = Date.now() / 1000 + skew;
			utimesSync(big, now, now);
			if (step !== 0) setSkew(skew + step);
			gone = vmGone;
			return { exitCode: 137, stdout: "", stderr: "guest stopped mid-extract" };
		}
		return { exitCode, stdout, stderr };
	};
	return {
		root,
		run,
		dies: (n: number, opts: { jump?: number; step?: number; vmGone?: boolean } = {}) => {
			dieAfterHalf = n;
			jump = opts.jump ?? 0;
			step = opts.step ?? 0;
			vmGone = opts.vmGone ?? false;
		},
		reboot: () => {
			gone = false;
		},
	};
}

/** Capture an origin guest holding `big` at opt/big and return its row. */
async function originRow(store: GuestLayerStore, big: Uint8Array, generation: number) {
	const staging = tmp();
	const g = fakeGuest(staging);
	mkdirSync(join(g.root, "opt"));
	writeFileSync(join(g.root, BIG), big);
	utimesSync(join(g.root, BIG), 1_700_000_000 + generation, 1_700_000_000 + generation);
	const c = await captureFromGuest({
		runner: g.run,
		store,
		paths: { upper: UPPER, merged: "/", staging: GUEST_LAYER_STAGING_MOUNT, stagingHost: staging },
		volume: "v",
	});
	const row: GuestLayerRow = {
		v: 1,
		generation,
		manifest: c.manifestHash,
		origin: "peer",
		files: c.files,
		bytes: c.bytes,
		arch: c.manifest.arch,
		image: c.manifest.image,
	};
	return row;
}

function target(
	store: GuestLayerStore,
	row: () => GuestLayerRow | null,
	retryMinMs = 0,
	skewSeconds = 0,
	extra: Partial<GuestLayerSyncOptions> = {},
) {
	const stagingDir = tmp();
	const g = fakeGuest(stagingDir, skewSeconds);
	const disk = join(tmp(), "disk");
	writeFileSync(disk, "d");
	const published: GuestLayerRow[] = [];
	const make = (override: Partial<GuestLayerSyncOptions> = {}) =>
		new GuestLayerSync({
			store,
			stagingDir,
			siteId: "local",
			readRow: () => row(),
			publishRow: (_d, r) => {
				published.push(r);
			},
			retryMinMs,
			...extra,
			...override,
		});
	const vm = { distro: "alpine", dataDiskPath: disk, run: g.run };
	return { g, vm, published, make };
}

const MIB = 1024 * 1024;

describe.skipIf(!shellUsable)("an apply cut short never publishes partial files (#817)", () => {
	it("recovers across a restart and the large layer eventually applies", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const big = randomBytes(3 * MIB);
		const row = await originRow(store, big, 1);
		const t = target(store, () => row);
		t.g.dies(2);
		expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		expect(readFileSync(join(t.g.root, BIG)).length).toBe(1.5 * MIB);
		// Restart: a fresh sync over the same store, interrupted again.
		expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		expect(t.published).toEqual([]);
		// And a stop's capture in between publishes nothing either.
		const restarted = t.make();
		await restarted.onStop(t.vm);
		expect(t.published).toEqual([]);
		expect(await restarted.beforeCommand(t.vm)).toBeNull();
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
		expect(t.published).toEqual([]);
		const state = readGuestLayerState(store, "alpine");
		expect(state.base).toBe(row.manifest);
		expect(state.applying).toBeNull();
	});

	it("takes a newer row that arrived before recovery", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const first = await originRow(store, randomBytes(MIB), 1);
		const newer = randomBytes(MIB);
		const second = await originRow(store, newer, 2);
		let current = first;
		const t = target(store, () => current);
		t.g.dies(1);
		await t.make().beforeCommand(t.vm);
		current = second;
		expect(await t.make().beforeCommand(t.vm)).toBeNull();
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), newer)).toBe(0);
		expect(t.published).toEqual([]);
	});

	it("keeps a genuine local edit made after the interruption", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		const t = target(store, () => row);
		t.g.dies(1);
		const sync = t.make();
		await sync.beforeCommand(t.vm);
		const later = Math.floor(Date.now() / 1000) + 5;
		writeFileSync(join(t.g.root, BIG), "mine\n");
		utimesSync(join(t.g.root, BIG), later, later);
		expect(await sync.beforeCommand(t.vm)).toContain("newer copy was kept");
		expect(readFileSync(join(t.g.root, BIG), "utf8")).toBe("mine\n");
		expect(t.published).toHaveLength(1);
		const m = JSON.parse(store.readText(t.published[0]?.manifest as string));
		const e = m.entries.find((x: { path: string }) => x.path === BIG);
		expect(e.size).toBe(5);
	});

	/** `row` with one more symlink in its manifest. */
	const withLink = (store: GuestLayerStore, row: GuestLayerRow, path: string, target: string) => {
		const m = parseManifest(store.readText(row.manifest));
		// The fake guest cannot chown, and another owner would read as a local edit.
		const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
		const entry = { path, target, type: "symlink" as const, ...own, mtime: 5 };
		const entries = [...m.entries, entry];
		return { ...row, manifest: store.putBytes(serializeManifest({ ...m, entries })) };
	};

	for (const held of [false, true])
		it(`changes nothing when combined symlinks are unsafe, and recovers once one is changed (unreadable state: ${held}, #910)`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const row = withLink(store, await originRow(store, randomBytes(100), 1), "bin/zsh", "sh");
			const t = target(store, () => row, 1);
			if (held) writeFileSync(join(store.root, "state-alpine.json"), "torn");
			mkdirSync(join(t.g.root, "bin"));
			const sh = join(t.g.root, "bin/sh");
			symlinkSync("zsh", sh);
			const sync = t.make();
			for (let i = 0; i < 2; i++) {
				const warning = await sync.beforeCommand(t.vm);
				expect(warning).toContain("cannot be shared safely");
				expect(warning).toContain("distro file: /bin/sh");
				// The wait never grows, so a changed link takes effect soon.
				const retry = (sync as unknown as { retry: Map<string, { delay: number }> }).retry;
				expect(retry.get("alpine")?.delay).toBe(1);
				await Bun.sleep(5);
			}
			if (!held) {
				await sync.onStop(t.vm);
				await Bun.sleep(5);
				expect(await sync.beforeCommand(t.vm)).toContain("was not shared: symlinks");
			}
			expect(readlinkSync(sh)).toBe("zsh");
			expect(existsSync(join(t.g.root, BIG))).toBe(false);
			expect(t.published).toEqual([]);
			expect(readGuestLayerState(store, "alpine").applying).toBeNull();

			rmSync(sh);
			symlinkSync("/usr/bin/safe", sh);
			await Bun.sleep(5);
			expect((await sync.beforeCommand(t.vm)) ?? "").not.toContain("cannot be shared");
			expect(readlinkSync(sh)).toBe("/usr/bin/safe");
			expect(readlinkSync(join(t.g.root, "bin/zsh"))).toBe("sh");
			expect(existsSync(join(t.g.root, BIG))).toBe(true);
		});

	it("a host replaces the invalid layer it captured itself once the link is fixed (#910)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const bare = await originRow(store, randomBytes(100), 1);
		let row = { ...withLink(store, bare, "etc/off", "/dev/null"), origin: "local" };
		const invalid = row.manifest;
		// What v0.0.348 records after publishing its own capture.
		writeGuestLayerState(store, {
			...emptyGuestLayerState("alpine"),
			base: invalid,
			baseGeneration: 1,
			published: invalid,
		});
		const t = target(store, () => row);
		mkdirSync(join(t.g.root, "etc"));
		const off = join(t.g.root, "etc/off");
		symlinkSync("/dev/null", off);
		const sync = t.make();
		await sync.onStop(t.vm);
		expect(await sync.beforeCommand(t.vm)).toContain("/etc/off");
		expect(t.published).toEqual([]);

		rmSync(off);
		symlinkSync("/usr/bin/safe", off);
		await sync.onStop(t.vm);
		expect(t.published).toHaveLength(1);
		row = t.published[0] as typeof row;
		expect(row.generation).toBe(2);
		const entries = parseManifest(store.readText(row.manifest)).entries;
		expect(entries.find((e) => e.path === "etc/off")).toMatchObject({ target: "/usr/bin/safe" });
		expect(readGuestLayerState(store, "alpine").base).toBe(row.manifest);
		expect(await sync.beforeCommand(t.vm)).toBeNull();
	});

	it("says which unlisted paths were deleted and which were kept (#910)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const bare = await originRow(store, randomBytes(100), 1);
		const bareText = store.readText(bare.manifest);
		let row = withLink(store, withLink(store, bare, "root/.l", "/opt"), "bin/x", "/opt");
		const t = target(store, () => row);
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toBeNull();
		// Collection after the first apply removed the manifest no state names.
		row = { ...bare, generation: 2, manifest: store.putBytes(bareText) };
		const warning = await sync.beforeCommand(t.vm);
		expect(warning).toMatch(/1 path\(s\)[^\n]* were deleted here[^\n]*: \/bin\/x(\n|$)/);
		expect(warning).toMatch(/1 path\(s\)[^\n]* were kept here[^\n]*: \/root\/\.l(\n|$)/);
		expect(readlinkSync(join(t.g.root, "root/.l"))).toBe("/opt");
		expect(() => readlinkSync(join(t.g.root, "bin/x"))).toThrow();
	});

	it("records no intent when the layer is refused before the guest script runs", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		// Same layer, another distro: refused before any guest write.
		const m = parseManifest(store.readText(row.manifest));
		const foreign = {
			...row,
			manifest: store.putBytes(serializeManifest({ ...m, distro: "debian" })),
		};
		const t = target(store, () => foreign);
		expect(await t.make().beforeCommand(t.vm)).toContain("was not applied");
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
	});

	it("backs off after a failure, warns with the pending paths, and can be cleared", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const big = randomBytes(MIB);
		const row = await originRow(store, big, 1);
		const t = target(store, () => row, 60_000);
		t.g.dies(2);
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		const second = await sync.beforeCommand(t.vm);
		// Backed off: no second extract ran, the warning names the paths and the remedy.
		expect(second).not.toContain("guest stopped mid-extract");
		expect(second).toContain("1 path(s)");
		expect(second).toContain("clear-apply-alpine");
		const before = readGuestLayerState(store, "alpine").applying;
		expect(before?.paths).toEqual([BIG]);
		// The window does not widen while backed off.
		await sync.beforeCommand(t.vm);
		expect(readGuestLayerState(store, "alpine").applying).toEqual(before);
		writeFileSync(join(store.root, "clear-apply-alpine"), "");
		t.g.dies(0);
		expect(await sync.beforeCommand(t.vm)).toContain("cleared");
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
	});

	it("publishes nothing from an unusable state file until the row applies cleanly", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const big = randomBytes(MIB);
		const row = await originRow(store, big, 1);
		const t = target(store, () => row);
		mkdirSync(join(t.g.root, "opt"));
		writeFileSync(join(t.g.root, BIG), big.subarray(0, MIB / 2));
		writeFileSync(join(store.root, "state-alpine.json"), '{"v":1,"distro":"alp');
		const sync = t.make();
		await sync.onStop(t.vm);
		expect(t.published).toEqual([]);
		expect(await sync.beforeCommand(t.vm)).toContain("state file");
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
		expect(t.published).toEqual([]);
		const state = readGuestLayerState(store, "alpine");
		expect(state.held).toBeFalsy();
		expect(state.base).toBe(row.manifest);
		// Afterwards a genuine local change publishes again.
		writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
		writeFileSync(t.vm.dataDiskPath, "dd");
		await t.make().onStop(t.vm);
		expect(t.published).toHaveLength(1);
	});

	it("an unusable state file with no row is not held forever", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const t = target(store, () => null);
		mkdirSync(join(t.g.root, "opt"));
		writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
		writeFileSync(join(store.root, "state-alpine.json"), "garbage");
		await t.make().onStop(t.vm);
		expect(t.published).toHaveLength(1);
	});

	it("the clear file releases a held state whose row can never apply (#817 R1)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		// Same layer, another distro: this alpine guest can never apply it.
		const m = parseManifest(store.readText(row.manifest));
		const foreign = {
			...row,
			manifest: store.putBytes(serializeManifest({ ...m, distro: "debian" })),
		};
		const t = target(store, () => foreign);
		mkdirSync(join(t.g.root, "opt"));
		writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
		writeFileSync(join(store.root, "state-alpine.json"), "garbage");
		const sync = t.make();
		const first = await sync.beforeCommand(t.vm);
		expect(first).toContain("state file");
		// The held warning names the file that releases it.
		expect(first).toContain(join(store.root, "clear-apply-alpine"));
		await sync.onStop(t.vm);
		expect(t.published).toEqual([]);
		writeFileSync(join(store.root, "clear-apply-alpine"), "");
		const released = await sync.beforeCommand(t.vm);
		expect(released).toContain("released");
		expect(released).toContain("partly written");
		expect(existsSync(join(store.root, "clear-apply-alpine"))).toBe(false);
		expect(readGuestLayerState(store, "alpine").held).toBeFalsy();
		writeFileSync(t.vm.dataDiskPath, "dd");
		await sync.onStop(t.vm);
		expect(t.published).toHaveLength(1);
	});

	it("does not start the guest script when the intent cannot be saved durably (#817 R2)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		const eio = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const t = target(store, () => row, 0, 0, {
			stateFileOps: {
				platform: process.platform,
				openSync: (p, f, mode) => openSync(p, f, mode),
				writeSync: (fd, b, o, l) => writeSync(fd, b, o, l),
				fsyncSync: () => {
					throw eio;
				},
				closeSync: (fd) => closeSync(fd),
				renameSync: (a, b) => renameSync(a, b),
				rmSync: (p, o) => rmSync(p, o),
			},
		});
		void fsyncSync;
		const scripts: string[] = [];
		const vm = {
			...t.vm,
			run: ((argv) => {
				scripts.push(argv[2] ?? "");
				return t.g.run(argv);
			}) as GuestRunner,
		};
		const warn = await t.make().beforeCommand(vm);
		expect(warn).toContain("EIO");
		expect(scripts.some((s) => s.includes("apply.tar"))).toBe(false);
		expect(existsSync(join(t.g.root, BIG))).toBe(false);
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
	});

	it("backs off a failing revert of a pending apply after the row is deleted", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		let current: GuestLayerRow | null = row;
		const t = target(store, () => current);
		t.g.dies(1);
		expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		// A restart: the pending apply is on disk, no backoff carried over.
		const sync = t.make({ retryMinMs: 60_000 });
		current = null;
		let applies = 0;
		const vm = {
			...t.vm,
			run: (async (argv) => {
				if (argv[2]?.includes("apply.tar")) {
					applies++;
					return { exitCode: 1, stdout: "", stderr: "revert broke" };
				}
				return t.g.run(argv);
			}) as GuestRunner,
		};
		expect(await sync.beforeCommand(vm)).toContain("revert broke");
		const second = await sync.beforeCommand(vm);
		expect(applies).toBe(1);
		expect(second).toContain("next try");
		writeFileSync(join(store.root, "clear-apply-alpine"), "");
		expect(await sync.beforeCommand(vm)).toContain("cleared");
	});

	for (const skew of [-3600, 3600]) {
		it(`publishes nothing partial when the guest clock is ${skew} s off the host's`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const big = randomBytes(MIB);
			const row = await originRow(store, big, 1);
			const t = target(store, () => row, 0, skew);
			t.g.dies(1);
			expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
			await t.make().onStop(t.vm);
			expect(t.published).toEqual([]);
			expect(await t.make().beforeCommand(t.vm)).toBeNull();
			expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
			expect(t.published).toEqual([]);
		});
	}

	it("a row deleted while an apply is pending publishes no deletion of its paths, and the intent clears", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const oldBig = randomBytes(MIB);
		const first = await originRow(store, oldBig, 1);
		const firstEntries = parseManifest(store.readText(first.manifest)).entries;
		const firstEntry = firstEntries.find((e) => e.path === BIG);
		let current: GuestLayerRow | null = first;
		const t = target(store, () => current);
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toBeNull();
		// Created after the first apply, whose collection would drop unreferenced objects.
		const second = await originRow(store, randomBytes(MIB), 2);
		current = second;
		t.g.dies(1);
		expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		current = null;
		const bigOf = (hash: string) =>
			parseManifest(store.readText(hash)).entries.find((e) => e.path === BIG);
		writeFileSync(t.vm.dataDiskPath, "dd");
		await sync.onStop(t.vm);
		for (const r of t.published) expect(bigOf(r.manifest)).toEqual(firstEntry);
		const warn = await sync.beforeCommand(t.vm);
		expect(warn).toContain("removed from the cluster");
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), oldBig)).toBe(0);
		writeFileSync(t.vm.dataDiskPath, "ddd");
		await t.make().onStop(t.vm);
		// A deleted row retires the layer (#869): the undone layer is not republished.
		expect(t.published).toEqual([]);
		// A real local change after the revert publishes the whole layer: layer 1's
		// copy of the pending path (no partial bytes) and every layer 1 path (no deletions).
		writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
		writeFileSync(t.vm.dataDiskPath, "dddd");
		await t.make().onStop(t.vm);
		expect(t.published).toHaveLength(1);
		const after = parseManifest(store.readText((t.published[0] as GuestLayerRow).manifest));
		expect(after.entries.find((e) => e.path === BIG)).toEqual(firstEntry);
		const paths = new Set(after.entries.map((e) => e.path));
		for (const e of firstEntries) {
			expect(paths.has(e.path), e.path).toBe(true);
		}
		expect(after.entries.some((e) => e.type === "whiteout")).toBe(false);
		expect(paths.has("opt/mine")).toBe(true);
	});

	describe("a deleted row retires the layer (#869)", () => {
		async function applied() {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const first = await originRow(store, randomBytes(MIB), 1);
			const firstEntry = parseManifest(store.readText(first.manifest)).entries.find(
				(e) => e.path === BIG,
			);
			const box: { current: GuestLayerRow | null } = { current: first };
			const t = target(store, () => box.current);
			expect(await t.make().beforeCommand(t.vm)).toBeNull();
			return { store, first, firstEntry, box, t };
		}

		it("a host that was offline during the deletion does not republish when it returns", async () => {
			const { box, t } = await applied();
			box.current = null;
			// The daemon restarts with the tombstone already synced; the disk was used.
			const back = t.make();
			expect(await back.beforeCommand(t.vm)).toBeNull();
			writeFileSync(t.vm.dataDiskPath, "dd");
			await back.onStop(t.vm);
			expect(t.published).toEqual([]);
		});

		it("a directory whose only difference is its mtime is not a change", async () => {
			const { box, t } = await applied();
			box.current = null;
			utimesSync(join(t.g.root, "opt"), 1_800_000_000, 1_800_000_000);
			writeFileSync(t.vm.dataDiskPath, "dd");
			await t.make().onStop(t.vm);
			expect(t.published).toEqual([]);
		});

		it("a real local change afterwards publishes the whole local layer, not only the change", async () => {
			const { store, firstEntry, box, t } = await applied();
			box.current = null;
			writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			writeFileSync(t.vm.dataDiskPath, "dd");
			await t.make().onStop(t.vm);
			expect(t.published).toHaveLength(1);
			const row = t.published[0] as GuestLayerRow;
			expect(row.generation).toBe(2);
			const entries = parseManifest(store.readText(row.manifest)).entries;
			expect(entries.find((e) => e.path === BIG)).toEqual(firstEntry);
			expect(entries.map((e) => e.path)).toContain("opt/mine");
		});

		it("a first-ever publish with no row and no base still works", async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const t = target(store, () => null);
			mkdirSync(join(t.g.root, "opt"));
			writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			await t.make().onStop(t.vm);
			expect(t.published).toHaveLength(1);
			expect(t.published[0]?.generation).toBe(1);
		});
	});

	// A revert of a pending apply writes into the guest too: cut partway through a
	// file, its bytes must never pass as a local edit once a new row arrives.
	for (const cut of ["time limit", "crash"] as const) {
		it(`a revert cut by a ${cut} publishes nothing partial (#817)`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const bigOf = (hash: string) =>
				JSON.stringify(parseManifest(store.readText(hash)).entries.find((e) => e.path === BIG));
			const whole = new Set<string>();
			const first = await originRow(store, randomBytes(MIB), 1);
			whole.add(bigOf(first.manifest));
			let current: GuestLayerRow | null = first;
			const t = target(store, () => current);
			const sync = t.make();
			expect(await sync.beforeCommand(t.vm)).toBeNull();
			const second = await originRow(store, randomBytes(MIB), 2);
			whole.add(bigOf(second.manifest));
			current = second;
			t.g.dies(1);
			expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
			current = null;
			// The revert's own writes land well after the interrupted apply's window.
			await Bun.sleep(4500);
			let cutDone: () => void = () => {};
			const cutSeen = new Promise<void>((resolve) => {
				cutDone = resolve;
			});
			const reverting = {
				...t.vm,
				run: (async (argv) => {
					const r = await t.g.run(argv);
					if (!argv[2]?.includes("apply.tar")) return r;
					const big = join(t.g.root, BIG);
					truncateSync(big, Math.floor(readFileSync(big).length / 2));
					const now = Date.now() / 1000;
					utimesSync(big, now, now);
					cutDone();
					if (cut === "crash") return new Promise<never>(() => {});
					return { exitCode: 137, stdout: "", stderr: "guest stopped mid-revert" };
				}) as GuestRunner,
			};
			const revert = sync.beforeCommand(reverting);
			await cutSeen;
			let after = sync;
			if (cut === "crash") after = t.make();
			else expect(await revert).toContain("guest stopped mid-revert");
			const third = await originRow(store, randomBytes(MIB), 3);
			whole.add(bigOf(third.manifest));
			current = third;
			writeFileSync(t.vm.dataDiskPath, "dd");
			await after.onStop(t.vm);
			for (const r of t.published) expect(whole.has(bigOf(r.manifest))).toBe(true);
		}, 30_000);
	}

	it("keeps the clear file when the released state cannot be saved", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const eio = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		const t = target(store, () => null, 0, 0, {
			stateFileOps: {
				platform: process.platform,
				openSync: (p, f, mode) => openSync(p, f, mode),
				writeSync: (fd, b, o, l) => writeSync(fd, b, o, l),
				fsyncSync: () => {
					throw eio;
				},
				closeSync: (fd) => closeSync(fd),
				renameSync: (a, b) => renameSync(a, b),
				rmSync: (p, o) => rmSync(p, o),
			},
		});
		writeFileSync(join(store.root, "state-alpine.json"), "garbage");
		const clear = join(store.root, "clear-apply-alpine");
		writeFileSync(clear, "");
		expect(await t.make().beforeCommand(t.vm)).toContain("EIO");
		expect(existsSync(clear)).toBe(true);
	});

	it("a clear made while an apply hangs takes effect only after that apply ended (#869)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		const t = target(store, () => row);
		const warnings: string[] = [];
		const sync = t.make({ onWarning: (w) => warnings.push(w) });
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let seen: () => void = () => {};
		const started = new Promise<void>((r) => {
			seen = r;
		});
		const hung = {
			...t.vm,
			run: (async (argv) => {
				if (!argv[2]?.includes("apply.tar")) return t.g.run(argv);
				seen();
				await gate;
				return { exitCode: 137, stdout: "", stderr: "guest stopped mid-extract" };
			}) as GuestRunner,
		};
		const first = sync.beforeCommand(hung);
		await started;
		const clear = join(store.root, "clear-apply-alpine");
		writeFileSync(clear, "");
		const second = sync.beforeCommand(t.vm);
		await Bun.sleep(50);
		// While the hung apply can still save its intent, nothing may be reported cleared.
		expect(warnings.some((w) => w.includes("cleared"))).toBe(false);
		expect(existsSync(clear)).toBe(true);
		release();
		await first;
		expect(await second).toContain("cleared");
		expect(existsSync(clear)).toBe(false);
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
	});

	it("a command whose clear cannot be saved does not apply (#869)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		const eio = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
		let failNext = false;
		const t = target(store, () => row, 0, 0, {
			stateFileOps: {
				platform: process.platform,
				openSync: (p, f, mode) => openSync(p, f, mode),
				writeSync: (fd, b, o, l) => writeSync(fd, b, o, l),
				fsyncSync: (fd) => {
					if (failNext) {
						failNext = false;
						throw eio;
					}
					fsyncSync(fd);
				},
				closeSync: (fd) => closeSync(fd),
				renameSync: (a, b) => renameSync(a, b),
				rmSync: (p, o) => rmSync(p, o),
			},
		});
		t.g.dies(1);
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		const clear = join(store.root, "clear-apply-alpine");
		writeFileSync(clear, "");
		const scripts: string[] = [];
		const vm = {
			...t.vm,
			run: ((argv) => {
				scripts.push(argv[2] ?? "");
				return t.g.run(argv);
			}) as GuestRunner,
		};
		failNext = true;
		const warn = await sync.beforeCommand(vm);
		expect(warn).toContain("EIO");
		expect(scripts.some((s) => s.includes("apply.tar"))).toBe(false);
		expect(existsSync(clear)).toBe(true);
		// The next command consumes the clear, then applies.
		expect(await sync.beforeCommand(vm)).toContain("cleared");
		expect(existsSync(clear)).toBe(false);
		expect(readGuestLayerState(store, "alpine").applying).toBeNull();
	});

	// The window's end is measured on the guest's monotonic clock (#869).
	it("publishes nothing partial when the guest clock jumps forward mid-apply", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const big = randomBytes(MIB);
		const row = await originRow(store, big, 1);
		const t = target(store, () => row);
		t.g.dies(1, { jump: 3600 });
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		await sync.onStop(t.vm);
		expect(t.published).toEqual([]);
		expect(await sync.beforeCommand(t.vm)).toBeNull();
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
		expect(t.published).toEqual([]);
	});

	it("publishes nothing partial when the guest clock steps back after the partial write", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const big = randomBytes(MIB);
		const row = await originRow(store, big, 1);
		const t = target(store, () => row);
		// The partial file is stamped first, then the clock goes back an hour: the
		// window must still reach its mtime, which only the uptime term does.
		t.g.dies(1, { step: -3600 });
		const sync = t.make();
		expect(await sync.beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		await sync.onStop(t.vm);
		expect(t.published).toEqual([]);
		expect(await sync.beforeCommand(t.vm)).toBeNull();
		expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
		expect(t.published).toEqual([]);
	});

	describe("undoing an apply without a loadable base (#925)", () => {
		/** Rows 1 and 2 applied, row 3 cut short: `base` is row 2, row 1 an ancestor. */
		async function interrupted() {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const box: { current: GuestLayerRow | null } = { current: null };
			const t = target(store, () => box.current);
			const rows: GuestLayerRow[] = [];
			for (const n of [1, 2, 3]) {
				box.current = await originRow(store, randomBytes(1000), n);
				rows.push(box.current);
				if (n === 3) t.g.dies(1);
				await t.make().beforeCommand(t.vm);
			}
			const state = readGuestLayerState(store, "alpine");
			expect(state.applying?.paths).toEqual([BIG]);
			expect(state.base).toBe(rows[1]?.manifest as string);
			expect(state.ancestors.map((a) => a.manifest)).toContain(rows[0]?.manifest as string);
			return {
				store,
				box,
				t,
				base: rows[1] as GuestLayerRow,
				file: join(store.root, "state-alpine.json"),
			};
		}

		for (const lost of ["missing", "invalid", "malformed in the state file", "unknown (held)"])
			it(`refuses and keeps every file when the base is ${lost}`, async () => {
				const { store, box, t, base, file } = await interrupted();
				if (lost === "missing") rmSync(store.objectPath(base.manifest));
				else if (lost === "invalid") writeFileSync(store.objectPath(base.manifest), "{}");
				else {
					const change = lost.startsWith("malformed") ? { base: "zz" } : { base: null, held: true };
					writeFileSync(
						file,
						JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...change }),
					);
				}
				box.current = null;
				const [state, big] = [readFileSync(file, "utf8"), readFileSync(join(t.g.root, BIG))];
				const sync = t.make();
				for (let i = 0; i < 2; i++) {
					const warning = await sync.beforeCommand(t.vm);
					expect(warning).toContain("last applied copy cannot be loaded");
					expect(warning).toContain(join(store.root, "clear-apply-alpine"));
					expect(existsSync(join(t.g.root, BIG))).toBe(true);
					expect(Buffer.compare(readFileSync(join(t.g.root, BIG)), big)).toBe(0);
					expect(readFileSync(file, "utf8")).toBe(state);
					await sync.onStop(t.vm);
					expect(t.published).toEqual([]);
					expect(readFileSync(file, "utf8")).toBe(state);
				}
				// The way out: the clear file makes the paths this host's own files.
				writeFileSync(join(store.root, "clear-apply-alpine"), "");
				expect(await sync.beforeCommand(t.vm)).toContain("count as local files again");
				await sync.onStop(t.vm);
				expect(t.published).toHaveLength(1);
				const shared = parseManifest(store.readText(t.published[0]?.manifest as string));
				expect(shared.entries.find((e) => e.path === BIG)).toMatchObject({ size: 500 });
			});

		it("a host that never had a base removes only what the apply added", async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			let current: GuestLayerRow | null = await originRow(store, randomBytes(1000), 1);
			const t = target(store, () => current);
			mkdirSync(join(t.g.root, "opt"));
			writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			t.g.dies(1);
			expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
			current = null;
			expect(await t.make().beforeCommand(t.vm)).toContain("removed from the cluster");
			expect(existsSync(join(t.g.root, BIG))).toBe(false);
			expect(readFileSync(join(t.g.root, "opt/mine"), "utf8")).toBe("mine\n");
			expect(readGuestLayerState(store, "alpine").applying).toBeNull();
		});

		type Cut = "untouched" | "partly written" | "fully written";
		const cuts: Cut[] = ["untouched", "partly written", "fully written"];
		/** `t.vm` whose guest goes away at the apply, with the shared file in the state `cut`. */
		const cutVm = (t: ReturnType<typeof target>, cut: Cut) => {
			let gone = false;
			const run: GuestRunner = async (argv) => {
				if (gone) throw new Error("the VM stopped");
				if (!argv[2]?.includes("apply.tar")) return t.g.run(argv);
				if (cut === "partly written") t.g.dies(1);
				if (cut !== "untouched") await t.g.run(argv);
				gone = true;
				throw new Error("the VM stopped");
			};
			return { ...t.vm, run };
		};
		const withoutBig = (store: GuestLayerStore, row: GuestLayerRow, generation: number) => {
			const m = parseManifest(store.readText(row.manifest));
			const entries = m.entries.filter((e) => e.path !== BIG);
			const manifest = store.putBytes(serializeManifest({ ...m, entries }));
			return { ...row, generation, manifest };
		};
		/** This guest has its own opt/big; the apply of a newer shared one was cut short with an unknown end. */
		async function conflict(cut: Cut, base: boolean, own = true) {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const box: { current: GuestLayerRow | null } = { current: null };
			const t = target(store, () => box.current);
			if (base) {
				box.current = withoutBig(store, await originRow(store, randomBytes(9), 1), 1);
				await t.make().beforeCommand(t.vm);
				expect(readGuestLayerState(store, "alpine").base).toBe(box.current.manifest);
			}
			mkdirSync(join(t.g.root, "opt"), { recursive: true });
			const big = join(t.g.root, BIG);
			if (own) {
				writeFileSync(big, "mine\n");
				utimesSync(big, 1_600_000_000, 1_600_000_000);
			}
			const shared = await originRow(store, randomBytes(1000), 2);
			const later = withoutBig(store, shared, 3);
			box.current = shared;
			await t.make().beforeCommand(cutVm(t, cut));
			const { applying } = readGuestLayerState(store, "alpine");
			expect(applying).toMatchObject({ paths: [BIG], endedAt: null });
			if (cut !== "untouched")
				expect(readFileSync(big).length).toBe(cut === "partly written" ? 500 : 1000);
			collectGuestLayerGarbage(store, [], [later.manifest]);
			return { store, box, t, big, later, file: join(store.root, "state-alpine.json") };
		}

		for (const base of [false, true])
			for (const cut of cuts)
				it(`puts this guest's own file back when it was ${cut} (${base ? "base lacks it" : "no base"})`, async () => {
					const { store, box, t, big } = await conflict(cut, base);
					box.current = null;
					expect(await t.make().beforeCommand(t.vm)).toContain("removed from the cluster");
					expect(existsSync(big)).toBe(true);
					expect(readFileSync(big, "utf8")).toBe("mine\n");
					expect(readGuestLayerState(store, "alpine").applying).toBeNull();
				});

		it("restores the first copy after a second apply was cut short too", async () => {
			const { box, t, big } = await conflict("partly written", false);
			await t.make().beforeCommand(cutVm(t, "untouched"));
			box.current = null;
			expect(await t.make().beforeCommand(t.vm)).toContain("removed from the cluster");
			expect(readFileSync(big, "utf8")).toBe("mine\n");
		});

		for (const own of [true, false])
			it(`keeps a file edited after a window without an end (guest held one before: ${own})`, async () => {
				const { store, box, t, big, file } = await conflict("partly written", false, own);
				writeFileSync(big, "edited\n");
				box.current = null;
				const sync = t.make();
				for (let i = 0; i < 2; i++) {
					const warning = await sync.beforeCommand(t.vm);
					expect(existsSync(big)).toBe(true);
					expect(readFileSync(big, "utf8")).toBe("edited\n");
					expect(warning).toContain(`could not tell`);
					expect(warning).toContain(`/${BIG}`);
					expect(warning).toContain(join(store.root, "clear-apply-alpine"));
					await sync.onStop(t.vm);
					expect(t.published).toEqual([]);
				}
				expect(JSON.parse(readFileSync(file, "utf8")).applying.paths).toEqual([BIG]);
				writeFileSync(join(store.root, "clear-apply-alpine"), "");
				expect(await sync.beforeCommand(t.vm)).toContain("count as local files again");
				await sync.onStop(t.vm);
				expect(t.published).toHaveLength(1);
			});

		for (const base of [false, true])
			for (const cut of cuts)
				it(`keeps a file ${cut} when a v0.0.350 intent does not say what was there (${base ? "base lacks it" : "no base"})`, async () => {
					const { box, t, big, file } = await conflict(cut, base);
					const state = JSON.parse(readFileSync(file, "utf8"));
					const { paths, startedAt, endedAt } = state.applying;
					state.applying = { paths, startedAt, endedAt };
					writeFileSync(file, JSON.stringify(state));
					const before = readFileSync(big);
					box.current = null;
					const sync = t.make();
					const warning = await sync.beforeCommand(t.vm);
					expect(existsSync(big)).toBe(true);
					expect(Buffer.compare(readFileSync(big), before)).toBe(0);
					expect(warning).toContain(`could not tell`);
					await sync.onStop(t.vm);
					expect(t.published).toEqual([]);
				});

		for (const cut of cuts)
			it(`a later layer without the path puts this guest's own file back when it was ${cut}`, async () => {
				const { store, box, t, big, later } = await conflict(cut, false);
				box.current = later;
				await t.make().beforeCommand(t.vm);
				expect(existsSync(big)).toBe(true);
				expect(readFileSync(big, "utf8")).toBe("mine\n");
				expect(readGuestLayerState(store, "alpine").applying).toBeNull();
			});

		it("a later layer without the path is refused while an edited file there cannot be told apart", async () => {
			const { box, t, big, later } = await conflict("partly written", false);
			writeFileSync(big, "edited\n");
			box.current = later;
			const warning = await t.make().beforeCommand(t.vm);
			expect(existsSync(big)).toBe(true);
			expect(readFileSync(big, "utf8")).toBe("edited\n");
			expect(warning).toContain("could not tell");
			expect(warning).toContain("clear-apply-alpine");
			expect(t.published).toEqual([]);
		});

		it("warns of the pending apply when the row is invalid and equals base", async () => {
			const { store, box, t, base } = await interrupted();
			writeFileSync(store.objectPath(base.manifest), "{}");
			box.current = base;
			const warning = await t.make().beforeCommand(t.vm);
			expect(warning).toContain("an interrupted apply");
			expect(warning).toContain(join(store.root, "clear-apply-alpine"));
			expect(existsSync(join(t.g.root, BIG))).toBe(true);
		});

		it("a publish while an apply is pending leaves base as it was, and the apply still completes", async () => {
			const { store, box, t, base } = await interrupted();
			box.current = base;
			writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			await t.make().onStop(t.vm);
			expect(t.published).toHaveLength(1);
			expect(readGuestLayerState(store, "alpine").base).toBe(base.manifest);
			box.current = t.published[0] as GuestLayerRow;
			expect(await t.make().beforeCommand(t.vm)).toBeNull();
			expect(readFileSync(join(t.g.root, BIG)).length).toBe(1000);
			expect(existsSync(join(t.g.root, "opt/mine"))).toBe(true);
			expect(readGuestLayerState(store, "alpine").applying).toBeNull();
		});
	});

	for (const merged of [false, true])
		it(`says the layer was applied when only recording it failed (merge shared: ${merged}, #946)`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const row = await originRow(store, randomBytes(100), 1);
			const t = target(store, () => row, 0, 0, {
				stateFileOps: {
					platform: process.platform,
					openSync: (p, f, mode) => openSync(p, f, mode),
					writeSync: (fd, b, o, l) => {
						// The intent is saved; the state after the apply is not.
						if (Buffer.from(b).includes('"applying":null')) throw new Error("ENOSPC");
						return writeSync(fd, b, o, l);
					},
					fsyncSync: (fd) => fsyncSync(fd),
					closeSync: (fd) => closeSync(fd),
					renameSync: (a, b) => renameSync(a, b),
					rmSync: (p, o) => rmSync(p, o),
				},
			});
			if (merged) {
				mkdirSync(join(t.g.root, "opt"));
				writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			}
			const warning = await t.make().beforeCommand(t.vm);
			expect(readFileSync(join(t.g.root, BIG)).length).toBe(100);
			expect(t.published).toHaveLength(merged ? 1 : 0);
			expect(warning).toContain("ENOSPC");
			expect(warning).not.toContain("keeps its current files");
			expect(warning).toContain(merged ? "was applied here and shared" : "was applied here, but");
		});

	it("says files can be half written when an apply was cut short (#946)", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(100), 1);
		const t = target(store, () => row);
		t.g.dies(1);
		const warning = await t.make().beforeCommand(t.vm);
		expect(warning).not.toContain("keeps its current files");
		expect(warning).toContain("half written");
	});

	it("leaves the window open when the guest cannot be read after a failed apply", async () => {
		const store = new GuestLayerStore(join(tmp(), "store"));
		const row = await originRow(store, randomBytes(MIB), 1);
		const t = target(store, () => row);
		t.g.dies(1, { jump: 3600, vmGone: true });
		expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
		expect(readGuestLayerState(store, "alpine").applying?.endedAt).toBeNull();
		t.g.reboot();
		await t.make().onStop(t.vm);
		expect(t.published).toEqual([]);
	});

	for (const shared of [true, false])
		it(`the remedy for an unreadable state file works (layer shared: ${shared}, #945)`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const row = await originRow(store, randomBytes(100), 1);
			writeFileSync(join(store.root, "state-alpine.json"), "torn");
			const collect = () => collectGuestLayerGarbage(store, [emptyGuestLayerState("debian")]);
			expect(collect).toThrow("Do not delete state-alpine.json");
			expect(collect).toThrow("set sandbox.distro to alpine");
			expect(collect).toThrow(join(store.root, "clear-apply-alpine"));
			const t = target(store, () => (shared ? row : null));
			const sync = t.make();
			await sync.beforeCommand(t.vm);
			if (!shared) await sync.onStop(t.vm);
			expect(collect).not.toThrow();
		});

	for (const at of ["command", "stop"])
		it(`a ${at} of one distro keeps the other's base and files (#945)`, async () => {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const row = await originRow(store, randomBytes(100), 1);
			const file = store.putBytes("debian file");
			const entry = {
				path: "opt/deb",
				type: "file" as const,
				mode: 0o644,
				uid: 0,
				gid: 0,
				mtime: 1,
			};
			const base = store.putBytes(
				serializeManifest({
					...parseManifest(store.readText(row.manifest)),
					distro: "debian",
					entries: [{ ...entry, size: 11, hash: file }],
				}),
			);
			writeGuestLayerState(store, { ...emptyGuestLayerState("debian"), base, baseGeneration: 1 });
			const dead = store.putBytes("dead");
			const t = target(store, () => (at === "command" ? row : null));
			const sync = t.make();
			if (at === "command") expect(await sync.beforeCommand(t.vm)).toBeNull();
			else await sync.onStop(t.vm);
			expect(store.has(dead)).toBe(false);
			expect([store.has(base), store.has(file)]).toEqual([true, true]);
		});
});

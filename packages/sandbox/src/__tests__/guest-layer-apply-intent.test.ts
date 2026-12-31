import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	lutimesSync,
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
import {
	captureFromGuest,
	GUEST_LIST_SCRIPT,
	type GuestRunner,
} from "../unkernel/guest-layer/guest";
import {
	type LayerEntry,
	manifestStructureError,
	mergeManifests,
	parseManifest,
	planApply,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import {
	collectGuestLayerGarbage,
	emptyGuestLayerState,
	loadManifest,
	narrowIntent,
	readGuestLayerState,
	recordIntent,
	resolveApplyIntent,
	undoLeftovers,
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
	setSystemTime();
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
	return { g, vm, published, make, stagingDir };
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

	describe("the retry wait ignores wall-clock steps (#956)", () => {
		const HOUR = 3_600_000;
		const MINUTE = 60_000;

		/** A pending apply or undo whose guest script fails every time and is counted. */
		async function failing(kind: "apply" | "undo", options: Partial<GuestLayerSyncOptions>) {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const row = await originRow(store, randomBytes(1000), 1);
			let current: GuestLayerRow | null = row;
			const t = target(store, () => current);
			t.g.dies(1);
			expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
			if (kind === "undo") current = null;
			// A restart: the pending apply is on disk, no backoff carried over.
			const sync = t.make(options);
			let tries = 0;
			const vm = {
				...t.vm,
				run: (async (argv) => {
					if (!argv[2]?.includes("apply.tar")) return t.g.run(argv);
					tries++;
					return { exitCode: 1, stdout: "", stderr: "script broke" };
				}) as GuestRunner,
			};
			return { command: () => sync.beforeCommand(vm), tries: () => tries };
		}

		for (const kind of ["apply", "undo"] as const) {
			for (const step of [-HOUR, HOUR])
				it(`a failed ${kind} is retried on time after a ${step / 1000} s step`, async () => {
					let elapsed = 5000;
					const f = await failing(kind, { retryMinMs: MINUTE, monotonicNow: () => elapsed });
					const wall = Date.now();
					setSystemTime(wall);
					expect(await f.command()).toContain("The next try is in 60 s.");
					expect(f.tries()).toBe(1);

					setSystemTime(wall + step);
					expect(await f.command()).toContain("The next try is in 60 s.");
					elapsed += MINUTE - 1;
					setSystemTime(wall + step + MINUTE - 1);
					expect(await f.command()).toContain("The next try is in 1 s.");
					expect(f.tries()).toBe(1);

					elapsed += 1;
					setSystemTime(wall + step + MINUTE);
					expect(await f.command()).toContain("The next try is in 120 s.");
					expect(f.tries()).toBe(2);
				});

			it(`a failed ${kind} is not held up by a step back on the default clock`, async () => {
				const f = await failing(kind, { retryMinMs: 0 });
				await f.command();
				setSystemTime(Date.now() - HOUR);
				await f.command();
				expect(f.tries()).toBe(2);
			});

			it(`a failed ${kind} is not retried early by a step forward on the default clock`, async () => {
				const f = await failing(kind, { retryMinMs: HOUR });
				await f.command();
				setSystemTime(Date.now() + 2 * HOUR);
				expect(await f.command()).toContain("The next try is in ");
				expect(f.tries()).toBe(1);
			});
		}

		it("the wait doubles up to 30 minutes", async () => {
			let elapsed = 0;
			const f = await failing("apply", { retryMinMs: undefined, monotonicNow: () => elapsed });
			for (const seconds of [30, 60, 120, 240, 480, 960, 1800, 1800]) {
				expect(await f.command()).toContain(`The next try is in ${seconds} s.`);
				elapsed += seconds * 1000;
			}
			expect(f.tries()).toBe(8);
		});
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

	describe("what an undo cannot take back (#951)", () => {
		const TOOL = "root/.local/bin/tool";
		const IMAGE = "usr/bin/img";
		const DAY = 86_400;
		const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
		const fileAt = (store: GuestLayerStore, path: string, mtime = 5): LayerEntry => {
			const data = `shared ${path}\n`;
			const hash = store.putBytes(data);
			return { path, type: "file", mode: 0o644, ...own, mtime, size: data.length, hash };
		};
		/** `t.vm` over an image holding IMAGE: once a step removed it, its absence is a whiteout. */
		const overImage = (t: ReturnType<typeof target>) => {
			let removed = false;
			const run: GuestRunner = async (argv) => {
				const staged = (script: string, dir: string) =>
					t.g.run(["/bin/sh", "-c", script, "sh", dir]);
				if (argv[2]?.includes("apply.tar")) {
					const list = await staged('cat "$1/remove"', argv[4] as string);
					removed ||= list.stdout.split("\n").includes(`./${IMAGE}`);
				}
				const result = await t.g.run(argv);
				if (argv[2] === GUEST_LIST_SCRIPT && removed && !existsSync(join(t.g.root, IMAGE)))
					await staged(`echo '2000 0 0 1 0 0 0 ./${IMAGE}' >> "$1/list"`, argv[5] as string);
				return result;
			};
			return { ...t.vm, run };
		};
		/** An apply of BIG and `extra` cut short with a known end, its row then removed. */
		async function cut(extra: (store: GuestLayerStore) => LayerEntry[], mine = false) {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const bare = await originRow(store, randomBytes(1000), 1);
			const bareText = store.readText(bare.manifest);
			const m = parseManifest(bareText);
			const entries = [...m.entries, ...extra(store)];
			const manifest = store.putBytes(serializeManifest({ ...m, entries }));
			const box: { current: GuestLayerRow | null } = { current: { ...bare, manifest } };
			const t = target(store, () => box.current);
			if (mine) {
				mkdirSync(join(t.g.root, "opt"));
				writeFileSync(join(t.g.root, BIG), "mine\n");
				utimesSync(join(t.g.root, BIG), 1_600_000_000, 1_600_000_000);
			}
			const vm = overImage(t);
			t.g.dies(1);
			expect(await t.make().beforeCommand(vm)).toContain("guest stopped mid-extract");
			box.current = null;
			const intent = () => readGuestLayerState(store, "alpine").applying;
			const end = intent()?.endedAt;
			expect(end).toBeNumber();
			return { store, t, vm, box, bare, bareText, intent, end };
		}

		const leftovers: [string, string, (store: GuestLayerStore) => LayerEntry[]][] = [
			["a new file under /root/.<name>", TOOL, (s) => [fileAt(s, TOOL)]],
			[
				"a future-dated file under /root/.<name>",
				TOOL,
				(s) => [fileAt(s, TOOL, Math.floor(Date.now() / 1000) + DAY)],
			],
			["a deleted image file", IMAGE, () => [{ path: IMAGE, type: "whiteout" }]],
			["a replaced image file", IMAGE, (s) => [fileAt(s, IMAGE)]],
		];
		for (const [what, path, extra] of leftovers)
			it(`does not report success or publish ${what}`, async () => {
				const { store, t, vm, intent, end } = await cut(extra);
				for (let i = 0; i < 2; i++) {
					const sync = t.make();
					const warning = await sync.beforeCommand(vm);
					expect(intent()).toMatchObject({ paths: [path], endedAt: end });
					expect(warning).toContain(`/${path}`);
					expect(warning).toContain("could not undo");
					expect(warning).toContain(join(store.root, "clear-apply-alpine"));
					expect(existsSync(join(t.g.root, BIG))).toBe(false);
					writeFileSync(t.vm.dataDiskPath, `d${i}`);
					await sync.onStop(vm);
					expect(t.published).toEqual([]);
				}
				if (path !== TOOL) return;
				// Deleting the leftover by hand ends it.
				expect(existsSync(join(t.g.root, TOOL))).toBe(true);
				rmSync(join(t.g.root, TOOL));
				await t.make().beforeCommand(vm);
				expect(intent()).toBeNull();
			});

		it("drops released paths from the record, so a file deleted since stays deleted", async () => {
			const { store, t, vm, intent } = await cut((s) => [fileAt(s, TOOL)], true);
			await t.make().beforeCommand(vm);
			expect(readFileSync(join(t.g.root, BIG), "utf8")).toBe("mine\n");
			expect(intent()?.paths).toEqual([TOOL]);
			const before = parseManifest(store.readText(intent()?.before as string));
			expect(before.entries.map((e) => e.path)).toEqual([]);
			rmSync(join(t.g.root, BIG));
			await t.make().beforeCommand(vm);
			expect(existsSync(join(t.g.root, BIG))).toBe(false);
		});

		it("removes a future-dated file the apply wrote", async () => {
			const late = Math.floor(Date.now() / 1000) + DAY;
			const { t, vm, intent } = await cut((s) => [fileAt(s, "opt/late", late)]);
			expect(existsSync(join(t.g.root, "opt/late"))).toBe(true);
			await t.make().beforeCommand(vm);
			expect(existsSync(join(t.g.root, "opt/late"))).toBe(false);
			expect(intent()).toBeNull();
		});

		it("a later layer's apply does not publish what it could not take back", async () => {
			const { store, t, vm, box, bare, bareText, intent, end } = await cut((s) => [
				fileAt(s, TOOL),
			]);
			box.current = { ...bare, generation: 2, manifest: store.putBytes(bareText) };
			const warning = await t.make().beforeCommand(vm);
			expect(intent()).toMatchObject({ paths: [TOOL], endedAt: end });
			expect(warning).toContain("could not undo");
			// The layer lists no parent directories, so the ones here count as this guest's.
			box.current = t.published[0] ?? box.current;
			expect(readGuestLayerState(store, "alpine").base).toBe(box.current.manifest);
			writeFileSync(join(t.g.root, "opt/mine"), "mine\n");
			writeFileSync(t.vm.dataDiskPath, "dd");
			await t.make().onStop(vm);
			const shared = t.published.map((r) =>
				parseManifest(store.readText(r.manifest)).entries.map((e) => e.path),
			);
			expect(shared.at(-1)).toContain("opt/mine");
			expect(shared.flat()).not.toContain(TOOL);
			expect(existsSync(join(t.g.root, TOOL))).toBe(true);
		});

		const CONF = "etc/conf";
		const IMG = [`${CONF}/a`, `${CONF}/b`];
		const dirAt = (path: string, opaque = false): LayerEntry => ({
			path,
			type: "dir",
			mode: 0o755,
			...own,
			mtime: 5,
			...(opaque ? { opaque } : {}),
		});
		/**
		 * `t.vm` as an overlay over an image holding IMG: an untouched image file is
		 * not in the upper layer, a deleted one is a whiteout, and a directory made
		 * again after a deletion is opaque and lists none.
		 */
		const overlay = (t: ReturnType<typeof target>) => {
			const at = (p: string) => join(t.g.root, p);
			mkdirSync(at(CONF), { recursive: true });
			for (const p of IMG) writeFileSync(at(p), `image ${p}`);
			let recreated = false;
			const run: GuestRunner = async (argv) => {
				const result = await t.g.run(argv);
				// A file or link there took the directory's whiteouts with it too.
				const now = lstatSync(at(CONF), { throwIfNoEntry: false });
				if (!now?.isDirectory()) recreated = true;
				if (argv[2] !== GUEST_LIST_SCRIPT || result.exitCode !== 0) return result;
				const staged = join(
					t.stagingDir,
					(argv[5] as string).slice(GUEST_LAYER_STAGING_MOUNT.length + 1),
				);
				let list = readFileSync(join(staged, "list"), "utf8").split("\n");
				let opaque = readFileSync(join(staged, "opaque"), "utf8").split("\n");
				const gone = (p: string) => list.unshift(`2000 0 0 1 0 0 0 ./${p}`);
				if (!now) gone(CONF);
				else if (!recreated)
					for (const p of IMG) {
						if (!existsSync(at(p))) gone(p);
						else if (readFileSync(at(p), "utf8") === `image ${p}`) {
							list = list.filter((l) => !l.endsWith(` ./${p}`));
							opaque = opaque.filter((l) => l !== `./${CONF}`);
						}
					}
				writeFileSync(join(staged, "list"), list.join("\n"));
				writeFileSync(join(staged, "opaque"), opaque.join("\n"));
				return result;
			};
			return { ...t.vm, run };
		};
		/**
		 * This guest shares its change in CONF; a layer that `change`s it is cut short, then removed.
		 * With `half` the cut falls inside `rm -rf CONF`, after that many image files.
		 */
		async function cutDir(
			change: (e: LayerEntry[], store: GuestLayerStore) => LayerEntry[],
			deleted?: string,
			half = 0,
		) {
			const store = new GuestLayerStore(join(tmp(), "store"));
			const box: { current: GuestLayerRow | null } = { current: null };
			const t = target(store, () => box.current);
			const vm = overlay(t);
			writeFileSync(join(t.g.root, CONF, "mine"), "mine\n");
			if (deleted) rmSync(join(t.g.root, deleted));
			await t.make().onStop(vm);
			const first = t.published.pop() as GuestLayerRow;
			const m = parseManifest(store.readText(first.manifest));
			expect(m.entries.find((e) => e.path === CONF)).not.toHaveProperty("opaque");
			const bigHash = store.putBytes(randomBytes(1000));
			const big = { ...fileAt(store, BIG), size: 1000, hash: bigHash } as LayerEntry;
			const rowOf = (entries: LayerEntry[], generation: number): GuestLayerRow => ({
				...first,
				origin: "peer",
				generation,
				manifest: store.putBytes(serializeManifest({ ...m, entries })),
			});
			box.current = rowOf([...change(m.entries, store), big], 2);
			const inRemoval: GuestRunner = async (argv) => {
				if (!argv[2]?.includes("apply.tar")) return vm.run(argv);
				for (const p of [`${CONF}/mine`, ...IMG.slice(0, half)])
					rmSync(join(t.g.root, p), { force: true });
				return { exitCode: 137, stdout: "", stderr: "guest stopped mid-extract" };
			};
			if (half === 0) t.g.dies(1);
			const dying = half === 0 ? vm : { ...vm, run: inRemoval };
			expect(await t.make().beforeCommand(dying)).toContain("guest stopped mid-extract");
			const intent = () => readGuestLayerState(store, "alpine").applying;
			const end = intent()?.endedAt;
			expect(end).toBeNumber();
			let stops = 0;
			/** Stop after a change of this guest's own and return what it then shares. */
			const stop = async () => {
				mkdirSync(join(t.g.root, "opt"), { recursive: true });
				writeFileSync(join(t.g.root, "opt/own"), `own ${stops}\n`);
				writeFileSync(t.vm.dataDiskPath, "d".repeat(++stops + 1));
				await t.make().onStop(vm);
				const row = t.published.pop();
				if (row) box.current = row;
				return row && parseManifest(store.readText(row.manifest)).entries;
			};
			const clear = () => writeFileSync(join(store.root, "clear-apply-alpine"), "");
			const row = box.current;
			box.current = null;
			return { store, t, vm, box, m, big, row, rowOf, intent, end, stop, clear };
		}
		const deletesConf = (entries: LayerEntry[]): LayerEntry[] => [
			...entries.filter((e) => !e.path.startsWith(CONF)),
			{ path: CONF, type: "whiteout" },
		];
		const recreatesConf = (entries: LayerEntry[], store: GuestLayerStore): LayerEntry[] => [
			...entries.filter((e) => e.path !== CONF && e.type !== "whiteout"),
			dirAt(CONF, true),
			fileAt(store, `${CONF}/new`),
		];
		const replacesConf = (entries: LayerEntry[], store: GuestLayerStore): LayerEntry[] => [
			...entries.filter((e) => !e.path.startsWith(CONF)),
			fileAt(store, CONF),
		];

		for (const [what, change] of [
			["deleted", deletesConf],
			["replaced by a file", replacesConf],
		] as const) {
			for (const half of [1, 2]) {
				const lost = IMG.slice(0, half);
				const name = `a directory to be ${what}, cut after ${half} of 2 image files,`;
				it(`${name} shares no image deletion once the row is gone`, async () => {
					const c = await cutDir(change, undefined, half);
					const open = half === 2 ? [CONF, ...lost] : lost;
					for (let i = 0; i < 2; i++) {
						const warning = await c.t.make().beforeCommand(c.vm);
						expect(c.intent()).toMatchObject({ paths: open, endedAt: c.end });
						expect(warning).toContain("could not undo");
						for (const p of lost) expect(warning).toContain(`/${p}`);
						// Only a directory that shows no image file would be shared as emptied. Here
						// that goes for its parent too, which holds nothing else.
						if (half === 2)
							expect(warning).toMatch(/on every other host[^:]*: \/etc, \/etc\/conf$/);
						else expect(warning).not.toContain("on every other host");
						expect(readFileSync(join(c.t.g.root, CONF, "mine"), "utf8")).toBe("mine\n");
						expect(await c.stop()).toBeUndefined();
					}
				});

				it(`${name} shares no image deletion under a newer row`, async () => {
					const c = await cutDir(change, undefined, half);
					c.box.current = c.rowOf([...c.m.entries, fileAt(c.store, "opt/peer")], 3);
					const warning = await c.t.make().beforeCommand(c.vm);
					expect(warning).toContain("could not undo");
					const shared = await c.stop();
					expect(shared?.map((e) => e.path)).toContain("opt/own");
					expect(shared?.filter((e) => e.type === "whiteout")).toEqual([]);
					expect(shared?.find((e) => e.path === CONF)).toMatchObject({ type: "dir" });
					expect(shared?.find((e) => e.path === CONF)).not.toHaveProperty("opaque");
				});

				it(`${name} is finished by the same row`, async () => {
					const c = await cutDir(change, undefined, half);
					c.box.current = c.row;
					// A stop before the retry works and shares nothing of the cut.
					const sync = c.t.make();
					writeFileSync(c.t.vm.dataDiskPath, "stop");
					await sync.onStop(c.vm);
					for (const row of c.t.published.splice(0)) {
						const paths = parseManifest(c.store.readText(row.manifest)).entries.map((e) => e.path);
						expect(paths.filter((p) => p.startsWith(`${CONF}/`))).toEqual([]);
					}
					expect(await sync.beforeCommand(c.vm)).toBeNull();
					expect(c.intent()).toBeNull();
					const conf = join(c.t.g.root, CONF);
					if (change === deletesConf) expect(existsSync(conf)).toBe(false);
					else expect(readFileSync(conf, "utf8")).toBe(`shared ${CONF}\n`);
				});
			}

			it(`merges a file edited since in a half removed directory to be ${what} like any other edit`, async () => {
				const c = await cutDir(change, IMG[1], 1);
				const edited = join(c.t.g.root, CONF, "mine");
				writeFileSync(edited, "edited\n");
				const when = (c.end as number) + 60;
				utimesSync(edited, when, when);
				// An edit in place leaves the directory's own time alone.
				utimesSync(join(c.t.g.root, CONF), 5, 5);
				c.box.current = c.row;
				const warning = await c.t.make().beforeCommand(c.vm);
				expect(warning).not.toContain("failed");
				if (change === deletesConf) expect(readFileSync(edited, "utf8")).toBe("edited\n");
				// As in any merge, a file that wins over a directory drops what lies beneath it.
				else expect(warning).toMatch(/conflicted at .*\/etc\/conf\/mine/);
			});
		}

		describe("intent records", () => {
			const manifestOf = (entries: LayerEntry[]) =>
				parseManifest(
					serializeManifest({ v: 1, distro: "alpine", arch: "x86_64", image: "1", entries }),
				);
			const gone = (path: string): LayerEntry => ({ path, type: "whiteout" });

			it("an image directory this guest never changed is not taken for its own once half removed", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const paths = [CONF];
				const intent = {
					paths,
					startedAt: 10,
					endedAt: 20,
					...recordIntent(store, null, manifestOf([]), [], new Set(paths), paths),
				};
				const local = manifestOf([dirAt(CONF), dirAt(`${CONF}/d`, true), gone(`${CONF}/d/x`)]);
				const { manifest, unsure } = resolveApplyIntent(store, local, intent, null, null);
				expect(unsure).toEqual([]);
				expect(manifest.entries).toEqual([dirAt(CONF), dirAt(`${CONF}/d`)]);
				expect(undoLeftovers(intent, local, manifest)).toEqual({
					paths: [`${CONF}/d`, `${CONF}/d/x`],
					emptied: [`${CONF}/d`],
				});
			});

			const bad: [string, unknown][] = [
				["not a list", "etc"],
				["null", null],
				["holding a number", [CONF, 1]],
				["holding an unsafe path", [CONF, "../x"]],
				["holding an excluded path", ["root/.ssh"]],
				["too long", Array.from({ length: 100_001 }, (_, i) => `d${i}`)],
			];
			for (const [what, pruned] of bad)
				it(`holds back every new image deletion when the list of emptied directories is ${what}`, async () => {
					const c = await cutDir(recreatesConf);
					const path = join(c.store.root, "state-alpine.json");
					const raw = JSON.parse(readFileSync(path, "utf8"));
					raw.applying.pruned = pruned;
					writeFileSync(path, JSON.stringify(raw));
					const warning = await c.t.make().beforeCommand(c.vm);
					expect(warning).toContain("cannot be read");
					// Without the list, directories that show no image file are held back as well.
					expect(c.intent()?.paths).toEqual(["etc", CONF, ...IMG, "opt"]);
					for (const p of IMG) expect(warning).toContain(`/${p}`);
					expect(await c.stop()).toBeUndefined();
				});

			it("keeps that across a further apply and never doubts a deletion base already has", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const earlier = {
					paths: ["opt/x"],
					startedAt: 10,
					endedAt: 20,
					...recordIntent(store, null, manifestOf([]), [], new Set(["opt/x"])),
					prunedLost: true as const,
				};
				const local = manifestOf([gone("etc/new"), gone("etc/old")]);
				const next = recordIntent(store, earlier, local, [], new Set(["opt/x"]), ["etc"]);
				expect(next).toMatchObject({ prunedLost: true });
				const base = manifestOf([gone("etc/old")]);
				const { manifest } = resolveApplyIntent(store, local, { ...earlier, ...next }, null, base);
				expect(manifest.entries).toEqual([gone("etc/old")]);
			});

			it("looks each emptied directory up in the paths once", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const paths = ["opt/x"];
				let scans = 0;
				paths.includes = () => {
					scans++;
					return false;
				};
				const intent = { paths, startedAt: 1, endedAt: 2, pruned: ["a", "b", "c"] };
				resolveApplyIntent(store, manifestOf([]), intent, null, null);
				expect(scans).toBe(0);
			});
		});

		it("does not share an image directory it put back as emptied of image files", async () => {
			const c = await cutDir(deletesConf);
			expect(existsSync(join(c.t.g.root, CONF))).toBe(false);
			for (let i = 0; i < 2; i++) {
				const warning = await c.t.make().beforeCommand(c.vm);
				expect(readFileSync(join(c.t.g.root, CONF, "mine"), "utf8")).toBe("mine\n");
				expect(warning).toContain("could not undo");
				expect(warning).toMatch(new RegExp(`/${CONF}(,|\\n|$)`));
				expect(c.intent()).toMatchObject({ endedAt: c.end });
				expect(await c.stop()).toBeUndefined();
			}
			// A later layer does not release it either.
			c.box.current = c.rowOf(c.m.entries, 3);
			await c.t.make().beforeCommand(c.vm);
			const shared = await c.stop();
			expect(shared?.map((e) => e.path)).toContain("opt/own");
			expect(shared?.find((e) => e.path === CONF)).toMatchObject({ type: "dir" });
			expect(shared?.find((e) => e.path === CONF)).not.toHaveProperty("opaque");
			// The way out shares what the directory now holds.
			c.clear();
			expect(await c.t.make().beforeCommand(c.vm)).toContain("count as local files again");
			expect((await c.stop())?.find((e) => e.path === CONF)).toMatchObject({ opaque: true });
		});

		describe("an image directory this guest never changed, put back over its deletion", () => {
			const [P, S] = ["etc/p", "etc/p/s"];
			const FILES = [`${P}/a`, `${S}/b`];
			/**
			 * A row deletes P and is cut after the removal; a newer one lists it again,
			 * with S beneath it when `nested`. The guest is an overlay over an image
			 * holding FILES: P is not in the upper layer until removed, then a whiteout,
			 * and once made again it and all beneath it show no image file.
			 */
			async function putBack(nested: boolean, known = true) {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const bare = await originRow(store, randomBytes(1000), 1);
				const m = parseManifest(store.readText(bare.manifest));
				const box: { current: GuestLayerRow | null } = { current: null };
				const t = target(store, () => box.current);
				const at = (p: string) => join(t.g.root, p);
				mkdirSync(at(S), { recursive: true });
				for (const p of FILES) writeFileSync(at(p), "image\n");
				let removed = false;
				const run: GuestRunner = async (argv) => {
					const result = await t.g.run(argv);
					const held = !!lstatSync(at(P), { throwIfNoEntry: false });
					removed ||= !held;
					if (argv[2] !== GUEST_LIST_SCRIPT || result.exitCode !== 0) return result;
					const staged = join(
						t.stagingDir,
						(argv[5] as string).slice(GUEST_LAYER_STAGING_MOUNT.length + 1),
					);
					const edit = (name: string, keep: (path: string) => boolean, extra: string[] = []) => {
						const lines = readFileSync(join(staged, name), "utf8").split("\n");
						const kept = lines.filter((l) => keep(l.slice(l.indexOf("./") + 2)));
						writeFileSync(join(staged, name), [...extra, ...kept].join("\n"));
					};
					const inUpper = (p: string) => removed || (p !== P && !p.startsWith(`${P}/`));
					edit("list", inUpper, held ? [] : [`2000 0 0 1 0 0 0 ./${P}`]);
					edit("opaque", (p) => p !== "etc" && inUpper(p));
					return result;
				};
				const vm = { ...t.vm, run };
				const rowOf = (generation: number, entries: LayerEntry[]): GuestLayerRow => ({
					...bare,
					generation,
					manifest: store.putBytes(serializeManifest({ ...m, entries })),
				});
				box.current = rowOf(2, [...m.entries, dirAt("etc"), { path: P, type: "whiteout" }]);
				t.g.dies(1, { vmGone: !known });
				expect(await t.make().beforeCommand(vm)).toContain("guest stopped mid-extract");
				const intent = () => readGuestLayerState(store, "alpine").applying;
				expect(intent()?.paths).toContain(P);
				t.g.reboot();
				if (known) expect(intent()?.endedAt).toBeNumber();
				else expect(intent()?.endedAt).toBeNull();
				const end = intent()?.endedAt ?? Math.floor(Date.now() / 1000);
				const dirsHeld = nested ? [P, S] : [P];
				const listed = [
					...m.entries,
					dirAt("etc"),
					...dirsHeld.map((d) => dirAt(d)),
					fileAt(store, `${P}/listed`),
				];
				const newer = rowOf(3, listed);
				box.current = newer;
				/** Add a file inside, date the directories, restart, stop, and return what is shared. */
				let stops = 0;
				const addAndStop = async (when: number) => {
					for (const d of dirsHeld) writeFileSync(at(`${d}/added${stops}`), "mine\n");
					for (const d of dirsHeld) utimesSync(at(d), when, when);
					writeFileSync(t.vm.dataDiskPath, "d".repeat(++stops + 1));
					await t.make().onStop(vm);
					const row = t.published.pop();
					if (row) box.current = row;
					return row && parseManifest(store.readText(row.manifest));
				};
				const peerHas = parseManifest(store.readText(newer.manifest));
				return { store, t, vm, at, box, rowOf, listed, intent, end, dirsHeld, addAndStop, peerHas };
			}

			for (const nested of [false, true])
				for (const offset of [-1, 60]) {
					const name = `${nested ? "with" : "without"} a listed subdirectory, dated ${offset < 0 ? "before" : "after"} the end`;
					it(`is named and never shared as emptied (${name})`, async () => {
						const c = await putBack(nested);
						const warning = (await c.t.make().beforeCommand(c.vm)) ?? "";
						for (let i = 0; i < 2; i++) {
							const shared = await c.addAndStop(c.end + offset);
							if (!shared) throw new Error("nothing was shared");
							expect(planApply(c.peerHas, shared).opaqueDirs).toEqual([]);
							for (const d of c.dirsHeld) {
								expect(shared.entries.map((e) => e.path)).toContain(`${d}/added${i}`);
								expect(shared.entries.find((e) => e.path === d)).toMatchObject({ type: "dir" });
							}
							// The next command takes the published row in; the directories stay held.
							await c.t.make().beforeCommand(c.vm);
							expect(c.intent()).toMatchObject({ paths: c.dirsHeld, endedAt: c.end });
						}
						expect(warning).toContain("They are not shared from this host");
						const named = c.dirsHeld.map((d) => `/${d}`).join(", ");
						expect(warning).toMatch(new RegExp(`on every other host[^:]*: ${named}$`, "m"));
						// The way out shares the directories as they are, as the warning says.
						writeFileSync(join(c.store.root, "clear-apply-alpine"), "");
						expect(await c.t.make().beforeCommand(c.vm)).toContain("count as local files again");
						expect(c.intent()).toBeNull();
						const cleared = await c.addAndStop(c.end + 120);
						for (const d of c.dirsHeld)
							expect(cleared?.entries.find((e) => e.path === d)).toMatchObject({ opaque: true });
					});

					for (const then of ["stops", "loses its row"] as const)
						it(`is not shared as emptied when the newer apply is cut too and the guest ${then} (${name})`, async () => {
							const c = await putBack(nested);
							const run: GuestRunner = async (argv) => {
								const r = await c.vm.run(argv);
								return argv[2]?.includes("apply.tar") ? { ...r, exitCode: 137, stderr: "cut" } : r;
							};
							await c.t.make().beforeCommand({ ...c.vm, run });
							const end = c.intent()?.endedAt as number;
							expect(end).toBeNumber();
							if (then === "loses its row") {
								const row = c.box.current;
								c.box.current = null;
								const warning = await c.t.make().beforeCommand(c.vm);
								for (const d of c.dirsHeld) expect(warning).toContain(`/${d}`);
								expect(await c.addAndStop(end + offset)).toBeUndefined();
								c.box.current = row;
								await c.t.make().beforeCommand(c.vm);
								for (const r of c.t.published.splice(0)) {
									const out = parseManifest(c.store.readText(r.manifest));
									expect(planApply(c.peerHas, out).opaqueDirs).toEqual([]);
									c.box.current = r;
								}
							}
							const shared = await c.addAndStop(end + offset);
							if (!shared) throw new Error("nothing was shared");
							expect(planApply(c.peerHas, shared).opaqueDirs).toEqual([]);
						});
				}

			it("stays unshared when a further layer adds a directory beneath it", async () => {
				const c = await putBack(false);
				await c.t.make().beforeCommand(c.vm);
				c.box.current = c.rowOf(4, [...c.listed, dirAt(S), fileAt(c.store, `${S}/more`)]);
				await c.t.make().beforeCommand(c.vm);
				expect(c.intent()?.paths).toEqual([P, S]);
				const shared = await c.addAndStop(c.end + 60);
				if (!shared) throw new Error("nothing was shared");
				expect(planApply(c.peerHas, shared).opaqueDirs).toEqual([]);
			});

			it("holds back and names a directory this guest makes there itself", async () => {
				const c = await putBack(false);
				await c.t.make().beforeCommand(c.vm);
				mkdirSync(c.at(S));
				writeFileSync(c.at(`${S}/own`), "mine\n");
				utimesSync(c.at(S), c.end + 60, c.end + 60);
				const shared = await c.addAndStop(c.end + 60);
				if (!shared) throw new Error("nothing was shared");
				expect(shared.entries.map((e) => e.path)).toContain(`${S}/own`);
				expect(planApply(c.peerHas, shared).opaqueDirs).toEqual([]);
				expect(await c.t.make().beforeCommand(c.vm)).toMatch(
					/on every other host[^:]*: \/etc\/p, \/etc\/p\/s$/m,
				);
				expect(c.intent()?.paths).toEqual([P, S]);
			});

			const changes = {
				"replaced by a file": (at: string) => {
					rmSync(at, { recursive: true });
					writeFileSync(at, "my own\n");
				},
				"replaced by a link": (at: string) => {
					rmSync(at, { recursive: true });
					symlinkSync("conf", at);
				},
				deleted: (at: string) => rmSync(at, { recursive: true }),
				chmodded: (at: string) => chmodSync(at, 0o700),
			};
			const holds = {
				"replaced by a file": { type: "file", size: 7 },
				"replaced by a link": { type: "symlink", target: "conf" },
				deleted: { type: "whiteout" },
				chmodded: { type: "dir", mode: 0o700 },
			};
			for (const what of Object.keys(changes) as (keyof typeof changes)[])
				for (const known of [true, false])
					// A deletion carries no time.
					for (const offset of what === "deleted" ? [-1000] : [-1000, 60]) {
						const name = `${known ? "a known" : "no"} end, dated ${offset < 0 ? "before" : "after"} it`;
						/** Held after a clean newer apply, then changed by the user. */
						const changed = async (nested = false) => {
							const c = await putBack(nested, known);
							await c.t.make().beforeCommand(c.vm);
							expect(c.intent()?.paths).toEqual(c.dirsHeld);
							const change = () => {
								changes[what](c.at(P));
								if (what !== "deleted") lutimesSync(c.at(P), c.end + offset, c.end + offset);
							};
							/** The guest and what it shares hold the change, and never the opaque flag. */
							const survives = (row: GuestLayerRow | undefined) => {
								if (!row) throw new Error("nothing was shared");
								const shared = parseManifest(c.store.readText(row.manifest));
								const e = shared.entries.find((x) => x.path === P);
								expect(e).toMatchObject(holds[what]);
								expect(e).not.toHaveProperty("opaque");
								const now = lstatSync(c.at(P), { throwIfNoEntry: false });
								expect(!!now).toBe(what !== "deleted");
								if (what === "chmodded") expect((now?.mode ?? 0) & 0o777).toBe(0o700);
								if (what === "replaced by a file")
									expect(readFileSync(c.at(P), "utf8")).toBe("my own\n");
								if (what === "replaced by a link") expect(readlinkSync(c.at(P))).toBe("conf");
							};
							const next = c.rowOf(4, [...c.listed, fileAt(c.store, "etc/other")]);
							return { ...c, change, survives, next };
						};

						for (const nested of known ? [false] : [false, true])
							it(`once held and then ${what}, is shared so at the next stop (nested: ${nested}, ${name})`, async () => {
								const c = await changed(nested);
								c.change();
								writeFileSync(c.t.vm.dataDiskPath, "dd");
								await c.t.make().onStop(c.vm);
								const row = c.t.published.pop();
								c.survives(row);
								c.box.current = row ?? null;
								await c.t.make().beforeCommand(c.vm);
								c.survives(row);
								if (what !== "chmodded") expect(c.intent()).toBeNull();
							});

						it(`once held and then ${what}, survives the next row (${name})`, async () => {
							const c = await changed();
							c.change();
							c.box.current = c.next;
							await c.t.make().beforeCommand(c.vm);
							expect(existsSync(c.at("etc/other"))).toBe(true);
							c.survives(c.t.published.at(-1));
						});

						if (offset > 0) continue;
						for (const when of ["before", "after"] as const)
							for (const ran of [false, true])
								it(`once held and then ${what} ${when} a later apply is cut ${ran ? "at the end" : "at once"}, survives (${name})`, async () => {
									const c = await changed();
									if (when === "before") c.change();
									c.box.current = c.next;
									let gone = false;
									const run: GuestRunner = async (argv) => {
										if (gone) throw new Error("the VM stopped");
										gone = !!argv[2]?.includes("apply.tar");
										if (!gone) return c.vm.run(argv);
										if (ran) await c.vm.run(argv);
										return { exitCode: 137, stdout: "", stderr: "cut" };
									};
									expect(await c.t.make().beforeCommand({ ...c.vm, run })).toContain("cut short");
									expect(c.intent()?.endedAt).toBeNull();
									if (when === "after") c.change();
									await c.t.make().beforeCommand(c.vm);
									c.survives(c.t.published.at(-1));
								});
					}

			it("keeps an edit made after a later apply was cut, although the first one had no end", async () => {
				const c = await putBack(false, false);
				await c.t.make().beforeCommand(c.vm);
				c.box.current = c.rowOf(4, [...c.listed, fileAt(c.store, "etc/other")]);
				const run: GuestRunner = async (argv) => {
					const r = await c.vm.run(argv);
					return argv[2]?.includes("apply.tar") ? { ...r, exitCode: 137, stderr: "cut" } : r;
				};
				await c.t.make().beforeCommand({ ...c.vm, run });
				const end = c.intent()?.endedAt as number;
				expect(end).toBeNumber();
				writeFileSync(c.at("etc/other"), "my own\n");
				utimesSync(c.at("etc/other"), end + 60, end + 60);
				await c.t.make().beforeCommand(c.vm);
				expect(readFileSync(c.at("etc/other"), "utf8")).toBe("my own\n");
			});

			for (const known of [true, false])
				it(`says once what is held and never that an apply is pending (known end: ${known})`, async () => {
					const c = await putBack(false, known);
					const sync = c.t.make();
					expect(await sync.beforeCommand(c.vm)).toContain("They are not shared from this host");
					expect(await sync.beforeCommand(c.vm)).toBeNull();
					const restarted = c.t.make();
					const text = await restarted.beforeCommand(c.vm);
					expect(text).toMatch(/on every other host[^:]*: \/etc\/p$/m);
					expect(text).toContain(join(c.store.root, "clear-apply-alpine"));
					expect(text).not.toContain("pending");
					expect(text).not.toContain("give way");
					expect(await restarted.beforeCommand(c.vm)).toBeNull();
				});

			for (const bad of ["x", 7, ["a"]])
				it(`ignores a malformed record of what is held (${JSON.stringify(bad)})`, async () => {
					const c = await putBack(false);
					await c.t.make().beforeCommand(c.vm);
					const path = join(c.store.root, "state-alpine.json");
					const raw = JSON.parse(readFileSync(path, "utf8"));
					expect(raw.applying.left).toBeString();
					raw.applying.left = bad;
					writeFileSync(path, JSON.stringify(raw));
					expect(c.intent()).toMatchObject({ paths: [P] });
					expect(c.intent()).not.toHaveProperty("left");
					expect(() => collectGuestLayerGarbage(c.store, [])).toThrow("cannot be read");
					const shared = await c.addAndStop(c.end + 60);
					if (!shared) throw new Error("nothing was shared");
					expect(planApply(c.peerHas, shared).opaqueDirs).toEqual([]);
				});
			describe("a held deletion that becomes a directory (#961)", () => {
				/** P's deletion is held: the apply that made it was cut, and a newer row without P completed. */
				async function heldDeletion() {
					const c = await putBack(false);
					const bare = c.listed.filter((e) => e.path !== P && !e.path.startsWith(`${P}/`));
					const sync = c.t.make();
					c.box.current = c.rowOf(3, bare);
					expect(await sync.beforeCommand(c.vm)).toContain("could not undo 1 path(s)");
					expect(c.intent()?.paths).toEqual([P]);
					let stops = 0;
					const stop = async (conflicts: boolean | "any" = false) => {
						// Another size each time: a capture reuses a file of the same size and second.
						writeFileSync(c.at("etc/own"), `own ${"x".repeat(stops)}\n`);
						writeFileSync(c.t.vm.dataDiskPath, "d".repeat(++stops + 1));
						const warnings: string[] = [];
						await c.t.make({ onWarning: (w) => warnings.push(w) }).onStop(c.vm);
						if (conflicts === true) expect(warnings.join()).toContain("merge conflicts at");
						else if (!conflicts) expect(warnings).toEqual([]);
						const row = c.t.published.pop();
						if (row) c.box.current = row;
						return row && parseManifest(c.store.readText(row.manifest));
					};
					/** The next apply is cut once `ran`, or at its end; without `known` the guest is gone then. */
					const cut = async (known: boolean, ran?: () => void) => {
						let gone = false;
						const run: GuestRunner = async (argv) => {
							if (gone) throw new Error("the VM stopped");
							if (!argv[2]?.includes("apply.tar")) return c.vm.run(argv);
							if (ran) ran();
							else await c.vm.run(argv);
							gone = !known;
							return { exitCode: 137, stdout: "", stderr: "cut" };
						};
						return (await sync.beforeCommand({ ...c.vm, run })) ?? "";
					};
					const neverOpaque = (shared: ReturnType<typeof parseManifest> | undefined) => {
						if (!shared) throw new Error("nothing was shared");
						const peer = parseManifest(serializeManifest({ ...shared, entries: bare }));
						expect(planApply(peer, shared).opaqueDirs).toEqual([]);
						expect(planApply(peer, shared).removals).toEqual([]);
					};
					/** A row that lists P; collection has dropped its file since. */
					const listing = (generation: number, more: LayerEntry[] = []) => {
						fileAt(c.store, `${P}/listed`);
						return c.rowOf(generation, [...c.listed, ...more]);
					};
					return { ...c, sync, bare, stop, cut, neverOpaque, listing };
				}

				for (const then of ["the row is removed", "a newer row omits it"] as const)
					for (const lists of ["it", "it and one beneath", "only a file in it"] as const)
						for (const cutAt of ["its directories", "the end"] as const)
							for (const known of [true, false])
								for (const mine of [false, true]) {
									const name = `a row lists ${lists}, cut after ${cutAt}, known end: ${known}, own file: ${mine}`;
									it(`is named and never shared as emptied when ${then} (${name})`, async () => {
										const c = await heldDeletion();
										const made = lists === "it and one beneath" ? [P, S] : [P];
										c.box.current = c.rowOf(4, [
											...c.bare,
											...(lists === "only a file in it" ? [] : made.map((d) => dirAt(d))),
											fileAt(c.store, `${P}/listed`),
										]);
										const mkdirs = () => {
											for (const d of made) mkdirSync(c.at(d));
										};
										await c.cut(known, cutAt === "the end" ? undefined : mkdirs);
										const end = c.intent()?.endedAt ?? null;
										expect(end !== null).toBe(known);
										if (mine)
											for (const d of made) {
												writeFileSync(c.at(`${d}/mine`), "mine\n");
												const when = (end ?? c.end) + 60;
												for (const p of [`${d}/mine`, d]) utimesSync(c.at(p), when, when);
											}
										const newer = c.rowOf(5, [...c.bare, fileAt(c.store, "etc/other")]);
										c.box.current = then === "the row is removed" ? null : newer;
										if (c.box.current) c.neverOpaque(await c.stop());
										const warning = await c.t.make().beforeCommand(c.vm);
										expect(warning).toMatch(/could not undo[^\n]*: \/etc\/p(,|\.|\n|$)/);
										expect(c.intent()?.paths).toContain(P);
										if (mine) expect(warning).toMatch(/on every other host[^:]*: \/etc\/p(,|$)/m);
										if (!c.box.current) {
											expect(await c.stop()).toBeUndefined();
											c.box.current = newer;
											await c.t.make().beforeCommand(c.vm);
										}
										for (let i = 0; i < 2; i++) {
											// Adding a file moves the directory's own time.
											if (mine) utimesSync(c.at(P), c.end + 600, c.end + 600);
											const shared = await c.stop();
											c.neverOpaque(shared);
											const below = shared?.entries
												.map((e) => e.path)
												.filter((p) => p.startsWith(P));
											expect(below).not.toContain(`${P}/listed`);
											if (mine) for (const d of made) expect(below).toContain(`${d}/mine`);
											// At most the bare directory the cut apply made is left there.
											else for (const p of below ?? []) expect(made).toContain(p);
											await c.t.make().beforeCommand(c.vm);
											expect(c.intent()?.paths).toContain(P);
										}
										if (mine)
											for (const d of made) expect(existsSync(c.at(`${d}/mine`))).toBe(true);
									});
								}

				for (const cutLater of [false, true])
					it(`keeps a directory this guest makes there, but not its opaque flag (later apply cut: ${cutLater})`, async () => {
						const c = await heldDeletion();
						mkdirSync(c.at(P));
						writeFileSync(c.at(`${P}/mine`), "mine\n");
						if (cutLater) {
							c.box.current = c.rowOf(4, [...c.bare, fileAt(c.store, "etc/other")]);
							await c.cut(false);
						}
						for (let i = 0; i < 2; i++) {
							const shared = await c.stop();
							c.neverOpaque(shared);
							const below = shared?.entries.map((e) => e.path).filter((p) => p.startsWith(P));
							expect(below).toEqual([P, `${P}/mine`]);
							const row = c.box.current as GuestLayerRow;
							const { entries } = parseManifest(c.store.readText(row.manifest));
							c.box.current = c.rowOf(row.generation + 1, [
								...entries,
								fileAt(c.store, `etc/x${i}`),
							]);
							await c.t.make().beforeCommand(c.vm);
							expect(c.intent()?.paths).toEqual([P]);
						}
						expect(readFileSync(c.at(`${P}/mine`), "utf8")).toBe("mine\n");
					});

				/** The user makes P with nested files over the held deletion. */
				const makeOwn = (c: Awaited<ReturnType<typeof heldDeletion>>) => {
					mkdirSync(c.at(S), { recursive: true });
					for (const d of [P, S]) writeFileSync(c.at(`${d}/mine`), "mine\n");
				};
				const mode = (path: string) => lstatSync(path).mode & 0o777;
				const KEPT =
					/changes made there are kept, except at a pending path beneath them, and at or beneath a path the incoming layer lists, where its copy can win: \/etc\/p\./;

				for (const what of ["deleted", "chmodded"] as const)
					for (const known of [true, false]) {
						for (const published of [false, true])
							for (const then of ["the row is removed", "a newer row omits it"] as const)
								it(`keeps this guest's own directory there as ${what} after a cut apply when ${then} (known end: ${known}, shared before: ${published})`, async () => {
									const c = await heldDeletion();
									makeOwn(c);
									if (published)
										expect((await c.stop())?.entries.map((e) => e.path)).toContain(`${S}/mine`);
									c.box.current = c.rowOf(6, [...c.bare, fileAt(c.store, "etc/other")]);
									expect(await c.cut(known)).toMatch(KEPT);
									expect(typeof c.intent()?.endedAt).toBe(known ? "number" : "object");
									if (what === "deleted") rmSync(c.at(P), { recursive: true });
									else chmodSync(c.at(P), 0o700);
									const holds = () => {
										expect(existsSync(c.at(P))).toBe(what !== "deleted");
										if (what === "deleted") return;
										expect(mode(c.at(P))).toBe(0o700);
										expect(readFileSync(c.at(`${S}/mine`), "utf8")).toBe("mine\n");
									};
									const newer = c.rowOf(7, [...c.bare, fileAt(c.store, "etc/more")]);
									if (then === "the row is removed") {
										c.box.current = null;
										expect(await c.stop()).toBeUndefined();
										await c.t.make().beforeCommand(c.vm);
										holds();
									}
									c.box.current = newer;
									for (let i = 0; i < 2; i++) {
										const shared = await c.stop();
										c.neverOpaque(shared);
										const below = shared?.entries.filter((e) => `${e.path}/`.startsWith(`${P}/`));
										if (what === "deleted") expect(below).toEqual([]);
										else {
											expect(below?.map((e) => e.path)).toEqual([P, `${P}/mine`, S, `${S}/mine`]);
											expect(below?.[0]).toMatchObject({ mode: 0o700 });
										}
										await c.t.make().beforeCommand(c.vm);
										holds();
										expect(c.intent()?.paths).toContain(P);
									}
								});

						it(`says that its own shared directory, once ${what} there, can give way to a newer row listing it (known end: ${known})`, async () => {
							const c = await heldDeletion();
							makeOwn(c);
							const was = mode(c.at(P));
							const own = await c.stop();
							if (!own) throw new Error("nothing was shared");
							c.box.current = c.rowOf(6, [...own.entries, fileAt(c.store, "etc/other")]);
							expect(await c.cut(known)).toMatch(KEPT);
							if (what === "deleted") rmSync(c.at(P), { recursive: true });
							else chmodSync(c.at(P), 0o700);
							c.neverOpaque(await c.stop(true));
							await c.t.make().beforeCommand(c.vm);
							expect(mode(c.at(P))).toBe(was);
							for (const d of [P, S])
								expect(readFileSync(c.at(`${d}/mine`), "utf8")).toBe("mine\n");
						});
					}

				const X = `${P}/x`;
				/** The user's P with X over a held path; a row that changes or removes X is then cut. */
				async function cutBeneath(
					held: "deletion" | "emptied directory" | "row directory",
					touch: "changed" | "removed" | "dropped",
					type: "file" | "symlink",
					known: boolean,
				) {
					const c = await heldDeletion();
					if (held === "row directory") {
						c.box.current = c.listing(4);
						await c.sync.beforeCommand(c.vm);
					} else mkdirSync(c.at(P));
					const mine = () => {
						if (type === "file") writeFileSync(c.at(X), "my own x\n");
						else symlinkSync("mine", c.at(X));
					};
					mine();
					const shared = await c.stop();
					if (!shared) throw new Error("nothing was shared");
					// Applying the shared layer lists P, so what is held there is the emptied directory.
					if (held !== "deletion") await c.sync.beforeCommand(c.vm);
					// Another type is removed before it is written, and the cut can fall in between.
					const theirs: LayerEntry =
						(type === "file") === (touch === "changed")
							? fileAt(c.store, X, c.end + 1000)
							: { path: X, type: "symlink", ...own, mtime: c.end + 1000, target: "theirs" };
					const rest = shared.entries.filter((e) => e.path !== X);
					/** A row that took in what this guest shared, so what it lacks is deleted. */
					const dropping = (generation: number, entries: LayerEntry[]): GuestLayerRow => ({
						...c.rowOf(generation, entries),
						manifest: c.store.putBytes(serializeManifest({ ...shared, entries })),
					});
					const other = fileAt(c.store, "etc/other");
					c.box.current =
						touch === "dropped"
							? dropping(10, [...rest, other])
							: c.rowOf(10, [...rest, other, theirs]);
					const warning = await c.cut(
						known,
						touch === "removed" ? () => rmSync(c.at(X)) : undefined,
					);
					const intent = c.intent();
					// With a deletion held, the last shared layer is not the base yet, so dropping X is no deletion.
					const touched = touch !== "dropped" || held !== "deletion";
					expect(intent?.paths).toEqual(["etc/other", P, ...(touched ? [X] : [])]);
					expect(intent?.endedAt !== null).toBe(known);
					const left = parseManifest(c.store.readText(intent?.left ?? "")).entries;
					expect(left.find((e) => e.path === P)?.type).toBe(
						held === "deletion" ? "whiteout" : "dir",
					);
					const there = (p: string) => !!lstatSync(c.at(p), { throwIfNoEntry: false });
					expect(there(X)).toBe(touch === "changed" || !touched);
					const holdsMine = () =>
						type === "file"
							? lstatSync(c.at(X)).isFile() && readFileSync(c.at(X), "utf8") === "my own x\n"
							: lstatSync(c.at(X)).isSymbolicLink() && readlinkSync(c.at(X)) === "mine";
					return { ...c, warning, theirs, there, holdsMine, dropping, rest };
				}
				const UNDO_KEPT =
					/changes made there are kept, except at a pending path beneath them, which can become again what it was before that apply: \/etc\/p\./;
				const atP = (m: { entries: LayerEntry[] } | undefined) =>
					m?.entries.map((e) => e.path).filter((p) => `${p}/`.startsWith(`${P}/`));

				for (const held of ["deletion", "emptied directory"] as const)
					for (const touch of ["changed", "removed"] as const)
						for (const type of ["file", "symlink"] as const)
							for (const known of [true, false]) {
								const name = `held: ${held}, ${type} beneath ${touch}, known end: ${known}`;
								// One pair of opposite cases stands for the rest where all take the same path.
								const paired = (type === "file") === known && (touch === "changed") === known;
								if (held === "emptied directory" && !paired) continue;
								for (const then of ["the row is removed", "a newer row omits it"] as const)
									for (const again of [(type === "file") !== known])
										it(`puts nothing back beneath it once deleted when ${then} (${name}, cut again: ${again})`, async () => {
											const c = await cutBeneath(held, touch, type, known);
											expect(c.warning).toMatch(KEPT);
											rmSync(c.at(P), { recursive: true });
											const newer = c.rowOf(11, [...c.bare, fileAt(c.store, "etc/more")]);
											const gone = then === "the row is removed";
											c.box.current = gone ? null : newer;
											if (again) {
												const warning = await c.cut(known);
												if (!gone) expect(warning).toMatch(KEPT);
												// With X already gone the undo has nothing to write, so it is not cut.
												else if (touch === "changed") expect(warning).toMatch(UNDO_KEPT);
												expect(c.there(P)).toBe(false);
											}
											if (gone) {
												expect(await c.stop()).toBeUndefined();
												await c.t.make().beforeCommand(c.vm);
												expect(c.there(P)).toBe(false);
												expect(c.there("etc/other")).toBe(false);
												c.box.current = newer;
											}
											for (let i = 0; i < 2; i++) {
												// Deleting a held directory can conflict with the row's copy of its parent.
												const shared = await c.stop(held === "deletion" ? false : "any");
												if (!shared) throw new Error("nothing was shared");
												// A held deletion is not shared; deleting a held directory is this guest's own.
												if (held === "deletion") c.neverOpaque(shared);
												const below = shared.entries.filter((e) =>
													`${e.path}/`.startsWith(`${P}/`),
												);
												expect(below.filter((e) => e.type !== "whiteout" || e.path !== P)).toEqual(
													[],
												);
												if (held === "deletion") expect(below).toEqual([]);
												await c.t.make().beforeCommand(c.vm);
												expect(c.there(P)).toBe(false);
											}
										});
								if (!paired || held !== "deletion") continue;

								it(`forgets what was beneath it once deleted, also when the next cut apply writes there (${name})`, async () => {
									const c = await cutBeneath(held, touch, type, known);
									rmSync(c.at(P), { recursive: true });
									c.box.current = c.rowOf(11, [...c.bare, dirAt(P), c.theirs]);
									await c.cut(known);
									expect(c.intent()?.paths).toContain(X);
									c.box.current = null;
									await c.t.make().beforeCommand(c.vm);
									expect(c.there(X)).toBe(false);
									c.box.current = c.rowOf(12, [...c.bare, fileAt(c.store, "etc/more")]);
									expect(atP(await c.stop())).not.toContain(X);
								});

								for (const lists of ["it", "the path beneath"] as const)
									it(`gives way once deleted only to what a newer row lists: ${lists} (${name})`, async () => {
										const c = await cutBeneath(held, touch, type, known);
										rmSync(c.at(P), { recursive: true });
										c.box.current = c.rowOf(11, [
											...c.bare,
											dirAt(P),
											...(lists === "it" ? [] : [c.theirs]),
										]);
										await c.t.make().beforeCommand(c.vm);
										if (lists === "it") expect(c.there(X)).toBe(false);
										else expect(c.holdsMine()).toBe(false);
										expect(c.there(P)).toBe(true);
									});

								for (const then of ["the row is removed", "a newer row omits it"] as const) {
									it(`puts this guest's own path back beneath a directory it kept when ${then} (${name})`, async () => {
										const c = await cutBeneath(held, touch, type, known);
										const newer = c.rowOf(11, [...c.bare, fileAt(c.store, "etc/more")]);
										c.box.current = then === "the row is removed" ? null : newer;
										await c.t.make().beforeCommand(c.vm);
										expect(c.holdsMine()).toBe(true);
									});

									it(`keeps a file that replaced it, and its later deletion, when ${then} (${name})`, async () => {
										const c = await cutBeneath(held, touch, type, known);
										rmSync(c.at(P), { recursive: true });
										writeFileSync(c.at(P), "my file\n");
										const newer = c.rowOf(11, [...c.bare, fileAt(c.store, "etc/more")]);
										c.box.current = then === "the row is removed" ? null : newer;
										await c.cut(known);
										expect(readFileSync(c.at(P), "utf8")).toBe("my file\n");
										rmSync(c.at(P));
										await c.t.make().beforeCommand(c.vm);
										expect(c.there(P)).toBe(false);
									});
								}
							}

				type Now = "deleted" | "own directory" | "file" | "row directory";
				type Then = "the row is removed" | "a newer row omits it" | "a newer row lists it";
				/** After a cut apply that touched `touch`, make the held path `now`, then let `then` run its course. */
				async function cell(
					now: Now,
					touch: "the path itself" | "beneath" | "neither",
					then: Then,
					known: boolean,
					record: "whole" | "saved by an earlier version" | "missing a manifest" = "whole",
				) {
					const c =
						touch === "beneath"
							? await cutBeneath(
									now === "row directory" ? now : "deletion",
									"changed",
									"file",
									known,
								)
							: await heldDeletion();
					let warning = "warning" in c ? c.warning : "";
					if (touch !== "beneath") {
						const other = fileAt(c.store, "etc/other");
						c.box.current =
							touch === "neither" ? c.rowOf(10, [...c.bare, other]) : c.listing(10, [other]);
						warning = await c.cut(known);
						// Which apply wrote last cannot be told: the intent has no `lastWrote`, or one of `wrote` is gone.
						const state = readGuestLayerState(c.store, "alpine");
						if (record !== "whole" && state.applying) {
							const { lastWrote: _, ...rest } = state.applying;
							const wrote = [...(rest.wrote ?? []), "0".repeat(64)];
							const applying =
								record === "missing a manifest" ? { ...state.applying, wrote } : rest;
							writeGuestLayerState(c.store, { ...state, applying });
						}
					}
					// A path the cut apply replaced is pending like the rest; any other stays told apart.
					if (touch === "the path itself") {
						expect(warning).toContain("local edits or deletions of those paths can give way");
						expect(warning).not.toContain("an earlier apply left");
					} else expect(warning).toMatch(KEPT);
					const when = (c.intent()?.endedAt ?? c.end) + 60;
					if (now !== "row directory") rmSync(c.at(P), { recursive: true, force: true });
					if (now === "own directory") mkdirSync(c.at(P));
					if (now === "own directory") writeFileSync(c.at(`${P}/mine`), "mine\n");
					if (now === "file") writeFileSync(c.at(P), "my file\n");
					if (now === "own directory" || now === "file") utimesSync(c.at(P), when, when);
					const more = fileAt(c.store, "etc/more");
					const newer =
						then === "a newer row lists it"
							? c.listing(11, [more])
							: c.rowOf(11, [...c.bare, more]);
					c.box.current = then === "the row is removed" ? null : newer;
					const shows = () => {
						const found = lstatSync(c.at(P), { throwIfNoEntry: false });
						if (!found) return "nothing";
						if (!found.isDirectory()) return readFileSync(c.at(P), "utf8").trim();
						return ["mine", "listed", "x"].filter((n) => existsSync(c.at(`${P}/${n}`))).join("+");
					};
					const sync = c.t.make();
					const said = (await sync.beforeCommand(c.vm)) ?? "";
					// Only a directory can be named as showing no image file.
					const emptied = /on every other host[^:]*: \/etc\/p(,|$)/m.test(said);
					if (emptied) expect(lstatSync(c.at(P)).isDirectory()).toBe(true);
					return { ...c, newer, shows, said, emptied, sync };
				}
				/** Every later stop shares what the guest holds, never as emptied of image files. */
				async function settles(c: Awaited<ReturnType<typeof cell>>, expected: string) {
					c.box.current ??= c.newer;
					await c.t.make().beforeCommand(c.vm);
					const peer = parseManifest(c.store.readText(c.newer.manifest));
					for (let i = 0; i < 2; i++) {
						expect(c.shows()).toBe(expected);
						const shared = await c.stop("any");
						if (!shared) throw new Error("nothing was shared");
						expect(planApply(peer, shared).opaqueDirs).toEqual([]);
						const found = shared.entries.find((e) => e.path === P);
						if (expected === "my file") expect(found?.type).toBe("file");
						else if (expected === "nothing") expect(found).toBeUndefined();
						else expect(found).toMatchObject({ type: "dir" });
						await c.t.make().beforeCommand(c.vm);
					}
				}

				for (const known of [true, false]) {
					for (const touch of ["the path itself", "beneath", "neither"] as const)
						for (const then of [
							"the row is removed",
							"a newer row omits it",
							"a newer row lists it",
						] as const)
							it(`a user file there after a cut that touched ${touch}, when ${then} (known end: ${known})`, async () => {
								const c = await cell("file", touch, then, known);
								// The cut apply wrote only a directory at P, so the file is this guest's own (#977).
								expect(c.shows()).toBe("my file");
								expect(c.said).not.toMatch(/could not (tell|undo)/);
								expect(c.said.includes("conflicted at")).toBe(then === "a newer row lists it");
								await settles(c, "my file");
							});

					if (!known)
						for (const record of ["saved by an earlier version", "missing a manifest"] as const)
							for (const then of [
								"the row is removed",
								"a newer row omits it",
								"a newer row lists it",
							] as const)
								it(`a user file there it cannot tell from the cut apply's is kept, named and not shared, when ${then} (intent ${record})`, async () => {
									const c = await cell("file", "the path itself", then, known, record);
									if (then === "a newer row lists it") return settles(c, "listed");
									// It may be what the cut apply left, so it is kept, named and not shared.
									expect(c.shows()).toBe("my file");
									expect(c.said).toMatch(/could not tell whether 1 path\(s\)[^\n]*: \/etc\/p$/m);
									expect(c.said).not.toContain("changes made there are kept");
									const row = c.box.current;
									expect(await c.stop("any")).toBeUndefined();
									c.box.current = row;
									writeFileSync(join(c.store.root, "clear-apply-alpine"), "");
									await settles(c, "my file");
								});

					for (const earlier of [false, true])
						it(`keeps a user file where the cut apply only wrote a directory, when a newer row lists it (earlier apply wrote a file: ${earlier}, known end: ${known})`, async () => {
							const c = await heldDeletion();
							if (earlier) {
								c.box.current = c.rowOf(9, [...c.bare, fileAt(c.store, P)]);
								await c.cut(known);
								expect(lstatSync(c.at(P)).isFile()).toBe(true);
							}
							c.box.current = c.listing(10, [fileAt(c.store, "etc/other")]);
							await c.cut(known);
							expect(lstatSync(c.at(P)).isDirectory()).toBe(true);
							expect(c.intent()?.endedAt !== null).toBe(known);
							rmSync(c.at(P), { recursive: true });
							writeFileSync(c.at(P), "my file\n");
							const when = (c.intent()?.endedAt ?? c.end) + 60;
							utimesSync(c.at(P), when, when);
							c.box.current = c.listing(11, [fileAt(c.store, "etc/more")]);
							const said = (await c.t.make().beforeCommand(c.vm)) ?? "";
							expect(said).not.toMatch(/could not (tell|undo)/);
							expect(lstatSync(c.at(P)).isFile()).toBe(true);
							expect(readFileSync(c.at(P), "utf8")).toBe("my file\n");
						});

					for (const left of ["whole", "4 bytes", "empty"] as const)
						for (const gone of [false, true])
							it(`never keeps or shares an earlier apply's file where the latest cut apply wrote only a directory (written: ${left}, row removed: ${gone}, known end: ${known})`, async () => {
								const c = await heldDeletion();
								const written = fileAt(c.store, P);
								c.box.current = c.rowOf(9, [...c.bare, written]);
								const part = left === "4 bytes" ? "shar" : "";
								if (left === "whole") await c.cut(known);
								else await c.cut(known, () => writeFileSync(c.at(P), part));
								expect(readFileSync(c.at(P), "utf8")).toBe(
									left === "whole" ? `shared ${P}\n` : part,
								);
								// The next apply lists a directory at P and is cut before it writes anything.
								c.box.current = c.listing(10, [fileAt(c.store, "etc/other")]);
								await c.cut(known, () => {});
								expect(lstatSync(c.at(P)).isFile()).toBe(true);
								expect(c.intent()?.endedAt !== null).toBe(known);
								c.box.current = gone ? null : c.listing(11, [fileAt(c.store, "etc/more")]);
								for (let i = 0; i < 2; i++) {
									await c.t.make().beforeCommand(c.vm);
									const found = lstatSync(c.at(P), { throwIfNoEntry: false });
									expect(found?.isFile() ?? false).toBe(false);
									if (!gone) expect(existsSync(c.at(`${P}/listed`))).toBe(true);
									const shared = await c.stop("any");
									const e = shared?.entries.find((x) => x.path === P);
									expect(e?.type ?? "none").not.toBe("file");
									if (!gone) expect(e).toMatchObject({ type: "dir" });
								}
							});

					for (const [now, shows] of [
						["deleted", "listed"],
						["own directory", "mine+listed"],
						["row directory", "listed"],
					] as const)
						it(`gives way to a newer row listing it after a cut that touched the path itself (now: ${now}, known end: ${known})`, async () => {
							const c = await cell(now, "the path itself", "a newer row lists it", known);
							expect(c.said).toMatch(/They are not shared[^\n]*: \/etc\/p(\.|$)/m);
							expect(c.emptied).toBe(true);
							await settles(c, shows);
						});

					it(`a row directory with something beneath it follows a newer row listing it (known end: ${known})`, async () => {
						const c = await cell("row directory", "beneath", "a newer row lists it", known);
						// This guest took in the shared layer with x, so a newer one without it deletes it.
						expect(c.said).toMatch(/They are not shared[^\n]*: \/etc\/p(\.|$)/m);
						expect(c.emptied).toBe(true);
						await settles(c, "listed");
					});

					for (const held of ["deletion", "row directory"] as const)
						for (const deleted of [false, true])
							for (const then of [
								"the row is removed",
								"a newer row omits it",
								"a newer row lists it",
							] as const)
								it(`a row that drops the path beneath it is cut, then ${then} (held: ${held}, deleted: ${deleted}, known end: ${known})`, async () => {
									const c = await cutBeneath(held, "dropped", "file", known);
									expect(c.warning).toMatch(KEPT);
									if (deleted) rmSync(c.at(P), { recursive: true });
									const more = fileAt(c.store, "etc/more");
									c.box.current =
										then === "the row is removed"
											? null
											: then === "a newer row omits it"
												? c.rowOf(11, [...c.bare, more])
												: c.dropping(11, [...c.rest, more]);
									const said = (await c.t.make().beforeCommand(c.vm)) ?? "";
									expect(said).not.toMatch(/could not tell whether \d+ path\(s\) hold/);
									// Without a common layer the merge keeps x and says so, but only where x is.
									const merged = /deleted on one host or added on another[^\n]*\/etc\/p\/x/.test(
										said,
									);
									if (merged) expect(c.there(X)).toBe(true);
									// Without a common layer, a row that drops x keeps it and names it (#977).
									expect(merged).toBe(
										held === "deletion" && !deleted && then === "a newer row lists it",
									);
									// Once the shared layer with P and x is the base, a newer one without them deletes them.
									const kept = !deleted && (held === "deletion" || then === "the row is removed");
									expect(c.there(X)).toBe(kept);
									if (kept) expect(c.holdsMine()).toBe(true);
									if (kept) expect(c.there(P)).toBe(true);
									else if (then !== "a newer row lists it") expect(c.there(P)).toBe(false);
									if (/on every other host[^:]*: \/etc\/p(,|$)/m.test(said))
										expect(c.there(P)).toBe(true);
									if (!c.box.current) c.box.current = c.rowOf(11, [...c.bare, more]);
									await c.t.make().beforeCommand(c.vm);
									const shared = await c.stop("any");
									if (!shared) throw new Error("nothing was shared");
									const peer = parseManifest(serializeManifest({ ...shared, entries: c.bare }));
									expect(planApply(peer, shared).opaqueDirs).toEqual([]);
									expect((atP(shared) ?? []).includes(X)).toBe(c.there(X));
								});
				}

				it("names it again once it is an emptied directory, but not on every command", async () => {
					const c = await heldDeletion();
					expect(await c.sync.beforeCommand(c.vm)).toBeNull();
					c.box.current = c.listing(4);
					expect(await c.sync.beforeCommand(c.vm)).toMatch(
						/They are not shared[^\n]*on every other host[^:]*: \/etc\/p$/m,
					);
					expect(c.intent()?.paths).toEqual([P]);
					expect(await c.sync.beforeCommand(c.vm)).toBeNull();
					// A restart names it again, without promising more than a newer layer allows.
					expect(await c.t.make().beforeCommand(c.vm)).toMatch(
						/Nothing is left to apply, and changes made there are kept, except at or beneath a path a newer layer lists, where its copy can win\./,
					);
				});

				it("does not say pending paths can give way when none is pending (#977)", async () => {
					const c = await heldDeletion();
					const state = readGuestLayerState(c.store, "alpine");
					if (!state.applying) throw new Error("no intent");
					// Its pruned list keeps the intent open, though every path is held.
					writeGuestLayerState(c.store, { ...state, applying: { ...state.applying, pruned: [P] } });
					const warning = (await c.t.make().beforeCommand(c.vm)) ?? "";
					expect(warning).toContain("an interrupted apply of the replicated");
					expect(warning).not.toContain("is pending for");
					expect(warning).not.toContain("can give way to the incoming layer");
					expect(warning).toMatch(
						/1 path\(s\) still hold what an earlier apply left there[^\n]*: \/etc\/p\./,
					);
				});

				for (const undo of [false, true])
					it(`tells held paths from pending ones while a later apply is cut (row removed: ${undo})`, async () => {
						const c = await heldDeletion();
						c.box.current = c.listing(4);
						await c.sync.beforeCommand(c.vm);
						c.box.current = c.listing(5, [fileAt(c.store, "etc/other")]);
						let warning = await c.cut(true);
						if (undo) {
							c.box.current = null;
							warning = await c.cut(true);
						}
						expect(c.intent()?.paths).toEqual(["etc/other", P]);
						expect(warning).toContain("is pending for 1 path(s)");
						expect(warning).toMatch(
							/Another 1 path\(s\)[^\n]*changes made there are kept[^\n]*: \/etc\/p\./,
						);
						expect(warning).toMatch(
							/clear-apply-alpine\. [^\n]*deletions included[^\n]*on every other host: \/etc\/p$/m,
						);
					});
			});
		});

		for (const cutAt of ["during", "after"])
			it(`does not share image deletions of an apply cut short ${cutAt} its prune`, async () => {
				const c = await cutDir(recreatesConf);
				const [a, b] = IMG as [string, string];
				expect(existsSync(join(c.t.g.root, a))).toBe(false);
				if (cutAt === "during") writeFileSync(join(c.t.g.root, b), `image ${b}`);
				const lost = cutAt === "during" ? [a] : [a, b];
				for (let i = 0; i < 2; i++) {
					const warning = await c.t.make().beforeCommand(c.vm);
					expect(warning).toContain("could not undo");
					for (const p of lost) expect(warning).toContain(`/${p}`);
					expect(c.intent()).toMatchObject({ paths: lost, endedAt: c.end });
					expect(existsSync(join(c.t.g.root, CONF, "mine"))).toBe(true);
					expect(existsSync(join(c.t.g.root, CONF, "new"))).toBe(false);
					expect(await c.stop()).toBeUndefined();
				}
				c.box.current = c.rowOf(c.m.entries, 3);
				await c.t.make().beforeCommand(c.vm);
				const shared = await c.stop();
				expect(shared?.map((e) => e.path)).toContain("opt/own");
				expect(shared?.filter((e) => e.type === "whiteout")).toEqual([]);
				expect(shared?.find((e) => e.path === CONF)).not.toHaveProperty("opaque");
				c.clear();
				await c.t.make().beforeCommand(c.vm);
				const cleared = await c.stop();
				for (const path of lost) expect(cleared).toContainEqual({ path, type: "whiteout" });
			});

		it("finishes an apply cut short during its prune without changing the layer", async () => {
			const c = await cutDir(recreatesConf);
			const b = join(c.t.g.root, IMG[1] as string);
			writeFileSync(b, `image ${IMG[1]}`);
			const entries = [...recreatesConf(c.m.entries, c.store), c.big];
			c.box.current = c.rowOf(entries, 3);
			expect(await c.t.make().beforeCommand(c.vm)).toBeNull();
			expect(existsSync(b)).toBe(false);
			expect(c.intent()).toBeNull();
			// Only the unlisted parent directory of BIG is this guest's own to share.
			const row = c.t.published.at(-1) as GuestLayerRow;
			const shared = parseManifest(c.store.readText(row.manifest)).entries;
			const paths = (list: LayerEntry[]) => list.map((e) => e.path).sort();
			expect(paths(shared.filter((e) => e.path !== "opt"))).toEqual(paths(entries));
			expect(shared.find((e) => e.path === CONF)).toMatchObject({ opaque: true });
		});

		it("still shares an image file this guest deleted before the apply", async () => {
			const [a, b] = IMG as [string, string];
			const c = await cutDir(recreatesConf, a);
			const warning = await c.t.make().beforeCommand(c.vm);
			expect(warning).toContain(`/${b}`);
			expect(warning).not.toContain(`/${a}`);
			expect(c.intent()?.paths).toEqual([b]);
			c.box.current = c.rowOf(c.m.entries, 3);
			await c.t.make().beforeCommand(c.vm);
			const whiteouts = (await c.stop())?.filter((e) => e.type === "whiteout");
			expect(whiteouts).toEqual([{ path: a, type: "whiteout" }]);
		});

		for (const newer of ["symlink", "file"] as const)
			for (const known of [true, false])
				for (const mine of [false, true])
					for (const cutIn of ["before", "inside"] as const) {
						const name = `cut ${cutIn} its file, ${known ? "known end" : "no known end"}, ${mine ? "with" : "without"} a guest file`;
						it(`a newer layer with a ${newer} in place of a half made new tree applies (${name})`, async () => {
							const store = new GuestLayerStore(join(tmp(), "store"));
							const bare = await originRow(store, randomBytes(100), 1);
							const m = parseManifest(store.readText(bare.manifest));
							const rowOf = (generation: number, entries: LayerEntry[]): GuestLayerRow => ({
								...bare,
								generation,
								manifest: store.putBytes(serializeManifest({ ...m, entries })),
							});
							const tree = [dirAt("d", true), dirAt("d/s", true), fileAt(store, "d/s/x")];
							let row = rowOf(2, tree);
							const t = target(store, () => row);
							const at = (p: string) => join(t.g.root, p);
							let gone = false;
							const run: GuestRunner = async (argv) => {
								if (gone) throw new Error("the VM stopped");
								if (!argv[2]?.includes("apply.tar")) return t.g.run(argv);
								mkdirSync(at("d/s"), { recursive: true });
								if (cutIn === "inside") writeFileSync(at("d/s/x"), "sha");
								gone = !known;
								return { exitCode: 137, stdout: "", stderr: "guest stopped mid-extract" };
							};
							expect(await t.make().beforeCommand({ ...t.vm, run })).toContain(
								"stopped mid-extract",
							);
							const intent = () => readGuestLayerState(store, "alpine").applying;
							expect(intent()).toMatchObject({ paths: ["d/s/x"], pruned: ["d", "d/s"] });
							const end = intent()?.endedAt ?? null;
							expect(end === null).toBe(!known);
							if (mine) {
								writeFileSync(at("d/m"), "mine\n");
								if (end !== null)
									for (const p of ["d/m", "d"]) utimesSync(at(p), end + 60, end + 60);
							}
							row = rowOf(3, [
								newer === "file"
									? fileAt(store, "d")
									: { path: "d", type: "symlink", ...own, mtime: 5, target: "usr/lib" },
							]);
							// A stop before the retry shares this guest's file and nothing of the cut.
							const sync = t.make();
							writeFileSync(t.vm.dataDiskPath, "stop");
							await sync.onStop(t.vm);
							const shared = t.published.pop();
							if (mine) expect(shared).toBeDefined();
							if (shared) {
								row = shared;
								const entries = parseManifest(store.readText(shared.manifest)).entries;
								const below = entries.map((e) => e.path).filter((p) => p.startsWith("d/"));
								expect(below).not.toContain("d/s/x");
								if (mine) expect(below).toContain("d/m");
								else expect(below).toEqual([]);
								expect(entries.find((e) => e.path === "d")).not.toHaveProperty("opaque");
							}
							const warning = (await sync.beforeCommand(t.vm)) ?? "";
							expect(warning).not.toContain("failed");
							expect(warning).not.toContain("was not");
							// The guest's file keeps d, so the d/s of the cut stays too. It looks like an
							// image directory the prune removed and this layer put back, so it is held.
							if (mine) {
								expect(intent()?.paths).toEqual(["d/s"]);
								expect(warning).toMatch(/on every other host[^:]*: \/d, \/d\/s$/m);
							} else expect(intent()).toBeNull();
							expect(existsSync(at("d/s/x"))).toBe(false);
							if (mine) expect(readFileSync(at("d/m"), "utf8")).toBe("mine\n");
							else if (newer === "file") expect(readFileSync(at("d"), "utf8")).toBe("shared d\n");
							else expect(readlinkSync(at("d"))).toBe("usr/lib");
						});
					}

		describe("a path it could not tell apart is never removed or overwritten", () => {
			const [D, A] = ["opt/d", "opt/d/a"];
			type Parent = "file" | "symlink";
			/**
			 * This guest's own opt/d is a file or link; a layer makes it a directory
			 * holding opt/d/a. That apply is cut short and its row removed.
			 */
			async function cutBelow(parent: Parent, known: boolean) {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const bare = await originRow(store, randomBytes(1000), 1);
				const m = parseManifest(store.readText(bare.manifest));
				const entries = [...m.entries, dirAt(D), fileAt(store, A)];
				const manifest = store.putBytes(serializeManifest({ ...m, entries }));
				const box: { current: GuestLayerRow | null } = { current: { ...bare, manifest } };
				const t = target(store, () => box.current);
				const at = (p: string) => join(t.g.root, p);
				mkdirSync(at("opt/other"), { recursive: true });
				writeFileSync(at(BIG), "mine\n");
				if (parent === "file") writeFileSync(at(D), "own d\n");
				else symlinkSync("other", at(D));
				for (const p of [BIG, D]) lutimesSync(at(p), 1, 1);
				t.g.dies(1, { vmGone: !known });
				expect(await t.make().beforeCommand(t.vm)).toContain("guest stopped mid-extract");
				t.g.reboot();
				expect(readFileSync(at(A), "utf8")).toBe(`shared ${A}\n`);
				const intent = () => readGuestLayerState(store, "alpine").applying;
				const end = intent()?.endedAt ?? null;
				if (known) expect(end).toBeNumber();
				else expect(end).toBeNull();
				box.current = null;
				/** Edit opt/d/a in place, `offset` seconds from a known end. */
				const edit = (offset: number) => {
					writeFileSync(at(A), "edited\n");
					if (end !== null) utimesSync(at(A), end + offset, end + offset);
					utimesSync(at(D), 5, 5);
				};
				let stops = 1;
				const stop = async () => {
					writeFileSync(t.vm.dataDiskPath, "d".repeat(++stops));
					await t.make().onStop(t.vm);
					const row = t.published.pop();
					return row && parseManifest(store.readText(row.manifest)).entries;
				};
				const parentBack = () =>
					parent === "file"
						? expect(readFileSync(at(D), "utf8")).toBe("own d\n")
						: expect(readlinkSync(at(D))).toBe("other");
				return { store, t, at, intent, end, edit, stop, parentBack };
			}

			for (const parent of ["file", "symlink"] as const)
				for (const known of [false, true]) {
					const name = `own ${parent} above it, ${known ? "edited inside a known window" : "no known end"}`;
					it(`keeps and names the file, and the clear file releases the host (${name})`, async () => {
						const c = await cutBelow(parent, known);
						c.edit(-1);
						for (let i = 0; i < 2; i++) {
							const warning = await c.t.make().beforeCommand(c.t.vm);
							expect(existsSync(c.at(A))).toBe(true);
							expect(readFileSync(c.at(A), "utf8")).toBe("edited\n");
							expect(warning).toContain("could not tell");
							expect(warning).toMatch(/: \/opt\/d, \/opt\/d\/a\. 1 directory shows/);
							expect(warning).toContain(join(c.store.root, "clear-apply-alpine"));
							// The clear file then shares the directory as one that hides the image's.
							expect(warning).toMatch(/on every other host[^:]*: \/opt\/d$/m);
							expect(warning).not.toContain("failed");
							expect(c.intent()).toMatchObject({ paths: [D, A], endedAt: c.end });
							// The rest is undone all the same.
							expect(readFileSync(c.at(BIG), "utf8")).toBe("mine\n");
							expect(await c.stop()).toBeUndefined();
						}
						writeFileSync(join(c.store.root, "clear-apply-alpine"), "");
						expect(await c.t.make().beforeCommand(c.t.vm)).toContain("count as local files again");
						expect(c.intent()).toBeNull();
						const shared = await c.stop();
						expect(shared?.find((e) => e.path === A)).toMatchObject({ type: "file", size: 7 });
						expect(shared?.find((e) => e.path === D)).toMatchObject({ type: "dir", opaque: true });
						expect(readFileSync(c.at(A), "utf8")).toBe("edited\n");
					});

					for (const ran of [false, true])
						it(`survives an undo cut short ${ran ? "after" : "before"} its script ran (${name})`, async () => {
							const c = await cutBelow(parent, known);
							c.edit(-1);
							const run: GuestRunner = async (argv) => {
								if (!argv[2]?.includes("apply.tar")) return c.t.g.run(argv);
								if (ran) await c.t.g.run(argv);
								return { exitCode: 137, stdout: "", stderr: "cut again" };
							};
							expect(await c.t.make().beforeCommand({ ...c.t.vm, run })).toContain("cut again");
							expect(await c.stop()).toBeUndefined();
							const warning = await c.t.make().beforeCommand(c.t.vm);
							expect(readFileSync(c.at(A), "utf8")).toBe("edited\n");
							expect(readFileSync(c.at(BIG), "utf8")).toBe("mine\n");
							expect(warning).toContain("could not tell");
							expect(c.intent()?.paths).toEqual([D, A]);
							expect(await c.stop()).toBeUndefined();
						});
				}

			for (const parent of ["file", "symlink"] as const) {
				it(`puts the ${parent} back once the edited file is deleted`, async () => {
					const c = await cutBelow(parent, false);
					c.edit(0);
					await c.t.make().beforeCommand(c.t.vm);
					rmSync(c.at(A));
					await c.t.make().beforeCommand(c.t.vm);
					c.parentBack();
					expect(c.intent()).toBeNull();
				});

				it(`an undo cut short still restores the rest beside a later edit below an own ${parent}`, async () => {
					const c = await cutBelow(parent, true);
					c.edit(60);
					const run: GuestRunner = async (argv) =>
						argv[2]?.includes("apply.tar")
							? { exitCode: 137, stdout: "", stderr: "cut again" }
							: c.t.g.run(argv);
					expect(await c.t.make().beforeCommand({ ...c.t.vm, run })).toContain("cut again");
					await c.t.make().beforeCommand(c.t.vm);
					expect(readFileSync(c.at(BIG), "utf8")).toBe("mine\n");
					expect(readFileSync(c.at(A), "utf8")).toBe("edited\n");
				});
			}

			const linksConf = (entries: LayerEntry[]): LayerEntry[] => [
				...entries.filter((e) => !e.path.startsWith(CONF)),
				{ path: CONF, type: "symlink", ...own, mtime: 5, target: "../usr/lib" } as LayerEntry,
			];

			it("puts back a directory a layer replaced with a link", async () => {
				const c = await cutDir(linksConf);
				const conf = join(c.t.g.root, CONF);
				expect(readlinkSync(conf)).toBe("../usr/lib");
				for (let i = 0; i < 2; i++) {
					const warning = await c.t.make().beforeCommand(c.vm);
					expect(lstatSync(conf).isDirectory()).toBe(true);
					expect(readFileSync(join(conf, "mine"), "utf8")).toBe("mine\n");
					expect(warning).toContain("could not undo");
					expect(c.intent()?.paths).toEqual([CONF]);
					expect(await c.stop()).toBeUndefined();
				}
				expect(existsSync(join(c.t.g.root, "usr/lib/kw-distro"))).toBe(true);
			});

			it("names what it cannot put back beneath a link it cannot tell apart", async () => {
				const c = await cutDir(linksConf);
				const conf = join(c.t.g.root, CONF);
				rmSync(conf);
				symlinkSync("../usr", conf);
				lutimesSync(conf, (c.end as number) - 1, (c.end as number) - 1);
				for (let i = 0; i < 2; i++) {
					const warning = await c.t.make().beforeCommand(c.vm);
					expect(readlinkSync(conf)).toBe("../usr");
					expect(warning).toContain("could not undo");
					expect(warning).toContain(`/${CONF}/mine`);
					expect(c.intent()?.paths).toEqual([CONF, `${CONF}/mine`]);
					expect(await c.stop()).toBeUndefined();
				}
				// Without the link the directory and its file come back.
				rmSync(conf);
				await c.t.make().beforeCommand(c.vm);
				expect(readFileSync(join(conf, "mine"), "utf8")).toBe("mine\n");
			});

			it("keeps a link made after the end, also when the undo is cut short", async () => {
				const c = await cutDir(linksConf);
				const conf = join(c.t.g.root, CONF);
				rmSync(conf);
				symlinkSync("../usr", conf);
				lutimesSync(conf, (c.end as number) + 60, (c.end as number) + 60);
				const run: GuestRunner = async (argv) =>
					argv[2]?.includes("apply.tar")
						? { exitCode: 137, stdout: "", stderr: "cut again" }
						: c.vm.run(argv);
				expect(await c.t.make().beforeCommand({ ...c.vm, run })).toContain("cut again");
				await c.t.make().beforeCommand(c.vm);
				expect(readlinkSync(conf)).toBe("../usr");
				expect(existsSync(join(c.t.g.root, BIG))).toBe(false);
				expect(c.intent()).toBeNull();
			});

			/** `store` with its text kept in memory: the shapes read the same few records over and over. */
			function remembering(store: GuestLayerStore): GuestLayerStore {
				const texts = new Map<string, string>();
				const hashes = new Map<string, string>();
				const read = store.readText.bind(store);
				const put = store.putBytes.bind(store);
				store.readText = (hash) => {
					const text = texts.get(hash) ?? read(hash);
					texts.set(hash, text);
					return text;
				};
				store.putBytes = (data) => {
					if (typeof data !== "string") return put(data);
					const hash = hashes.get(data) ?? put(data);
					hashes.set(data, hash);
					return hash;
				};
				return store;
			}

			/** What can lie at opt/d; `who` made it, at `mtime`. */
			function shapesIn(store: GuestLayerStore) {
				const file = (path: string, who: string, mtime: number): LayerEntry => {
					const hash = store.putBytes(`${who}\n`);
					return { path, type: "file", mode: 0o644, ...own, mtime, size: who.length + 1, hash };
				};
				const link = (path: string, who: string, mtime: number) =>
					({ path, type: "symlink", ...own, mtime, target: who }) as LayerEntry;
				const dir = (path: string, mtime: number, opaque = false) =>
					({ ...dirAt(path, opaque), mtime }) as LayerEntry;
				const shapes: Record<string, (who: string, mtime: number) => LayerEntry[]> = {
					nothing: () => [],
					whiteout: () => [{ path: D, type: "whiteout" }],
					file: (w, t) => [file(D, w, t)],
					link: (w, t) => [link(D, w, t)],
					dir: () => [dir(D, 5)],
					"dir/file": (w, t) => [dir(D, 5), file(A, w, t)],
					"opaque/file": (w, t) => [dir(D, 5, true), file(A, w, t)],
					"dir/link": (w, t) => [dir(D, 5), link(A, w, t)],
					"dir/dir": (_w, t) => [dir(D, 5), dir(A, t)],
					"dir/dir/file": (w, t) => [dir(D, 5), dir(A, 5), file(`${A}/x`, w, t)],
					"opaque/opaque": (_w, t) => [dir(D, t, true), dir(A, t, true)],
					"opaque/opaque/file": (w, t) => [dir(D, 5, true), dir(A, 5, true), file(`${A}/x`, w, t)],
				};
				return shapes;
			}
			const manifestOf = (entries: LayerEntry[]) =>
				parseManifest(
					serializeManifest({ v: 1, distro: "alpine", arch: "x86_64", image: "1", entries }),
				);

			it("holds for every such shape under the same or a newer layer", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				remembering(store);
				const shapes = Object.entries(shapesIn(store));
				const newer = shapes.map(([name, s]) => [name, manifestOf(s("newer", 7))] as const);
				const times = [
					[15, null],
					[15, 20],
					[30, 20],
				] as const;
				const guests = shapes.flatMap(([name, s]) =>
					["layer", "user"].flatMap((who) =>
						times.map(([mtime, endedAt]) => ({
							name,
							who,
							mtime,
							endedAt,
							local: manifestOf(s(who, mtime)),
						})),
					),
				);
				const bad: string[] = [];
				let unsureSeen = 0;
				let done = 0;
				let narrowed = 0;
				for (const [bName, b] of shapes)
					for (const [wName, w] of shapes) {
						const before = manifestOf(b("before", 5));
						const layer = manifestOf(w("layer", 6));
						const steps = planApply(before, layer);
						const writes = steps.writes.filter((e) => e.type !== "dir").map((e) => e.path);
						const paths = new Set([...writes, ...steps.removals]);
						const held = new Map(before.entries.map((e) => [e.path, e.type]));
						const pruned = [
							...steps.opaqueDirs,
							...steps.removals.filter((p) => (held.get(p) ?? "dir") === "dir"),
						];
						const record = recordIntent(store, null, before, steps.writes, paths, pruned);
						for (const { name: lName, who, mtime, endedAt, local } of guests) {
							const intent = { paths: [...paths].sort(), startedAt: 10, endedAt, ...record };
							for (const [rName, row] of [["the same", layer] as const, ...newer]) {
								const out = resolveApplyIntent(store, local, intent, row, null);
								const name = `${bName} -> ${wName}, now ${lName} of ${who} at ${mtime}/${endedAt}, row ${rName}`;
								const error = manifestStructureError(out.manifest);
								if (error) {
									bad.push(`${name}: ${error}`);
									continue;
								}
								const step = planApply(local, out.manifest);
								for (const p of out.unsure) {
									unsureSeen++;
									if (step.writes.some((e) => e.path === p)) bad.push(`${name}: writes ${p}`);
									if (step.removals.some((r) => p === r || p.startsWith(`${r}/`)))
										bad.push(`${name}: removes ${p}`);
								}
								// What is certainly this guest's own reaches the merge.
								const now = new Map(out.manifest.entries.map((e) => [e.path, e]));
								for (const e of local.entries)
									if (e.type === "file" || e.type === "symlink")
										if (!paths.has(e.path) || (endedAt !== null && e.mtime > endedAt))
											if (now.get(e.path)?.type !== e.type) bad.push(`${name}: loses ${e.path}`);
								// The clear file, the way out for an unsure path, merges the capture itself.
								const mine = out.unsure.length > 0 ? local : out.manifest;
								const merged = mergeManifests(before, mine, row).manifest;
								const refused = manifestStructureError(merged, local);
								if (refused) bad.push(`${name}: retry refused, ${refused}`);
								// What the cut left never outlives a newer file or link.
								const top = row.entries[0];
								if (who === "layer" && lName === wName && mtime === 15 && bName === "nothing") {
									if (top?.type === "file" || top?.type === "symlink") {
										if (merged.entries.length !== 1 || merged.entries[0]?.type !== top.type)
											bad.push(`${name}: the cut wins over ${top.path}`);
										done++;
									}
								}
								// Once that layer is in, a directory it lists that shows no image file is
								// held, whatever its time. At worst that is each one the cut apply could remove.
								if (out.unsure.length > 0 || mtime !== 30 || who !== "user") continue;
								const gone = [...paths, ...pruned];
								const bare = merged.entries.map((e) =>
									e.type === "dir" &&
									(paths.has(e.path) || gone.some((d) => e.path.startsWith(`${d}/`)))
										? { ...e, mtime: 30, opaque: true }
										: e,
								);
								const after = manifestOf(bare);
								const rest = undoLeftovers(intent, after, merged);
								const next = narrowIntent(store, intent, rest, merged);
								const shown = new Map(merged.entries.map((e) => [e.path, e]));
								const again = next
									? resolveApplyIntent(store, after, next, merged, merged)
									: { manifest: after, unsure: [] };
								if (again.unsure.length > 0) bad.push(`${name}: narrowed intent is unsure`);
								for (const e of again.manifest.entries) {
									const was = shown.get(e.path);
									if (e.type !== "dir" || !e.opaque || was?.type !== "dir") continue;
									narrowed++;
									if (!was.opaque) bad.push(`${name}: narrowed intent shares ${e.path} as emptied`);
								}
							}
						}
					}
				expect(unsureSeen).toBeGreaterThan(100);
				expect(done).toBeGreaterThan(20);
				expect(narrowed).toBeGreaterThan(100);
				expect({ count: bad.length, first: bad.slice(0, 12) }).toEqual({ count: 0, first: [] });
			}, 60_000);

			it("names a directory it cannot tell apart that shows no image file", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				const C = "etc/c";
				const file = (path: string, mtime: number, text: string) => {
					const e = fileAt(store, path, mtime) as Extract<LayerEntry, { type: "file" }>;
					return { ...e, size: text.length, hash: store.putBytes(text) };
				};
				for (const before of [manifestOf([file(C, 5, "own")]), manifestOf([])]) {
					const layer = manifestOf([dirAt(C, true), file(`${C}/x`, 6, "layer")]);
					const steps = planApply(before, layer);
					const paths = new Set([`${C}/x`, ...steps.removals]);
					const record = recordIntent(store, null, before, steps.writes, paths, steps.opaqueDirs);
					const intent = { paths: [...paths], startedAt: 10, endedAt: null, ...record };
					const local = manifestOf([dirAt(C, true), file(`${C}/x`, 15, "edited")]);
					const out = resolveApplyIntent(store, local, intent, null, null);
					expect(out.unsure).toContain(`${C}/x`);
					const rest = undoLeftovers(intent, local, out.manifest, out.unsure, before);
					expect(rest.emptied).toEqual([C]);
				}
			});

			it("holds for every shape of a path before, during and after the apply", () => {
				const store = new GuestLayerStore(join(tmp(), "store"));
				remembering(store);
				const shapes = shapesIn(store);
				const bad: string[] = [];
				let unsureSeen = 0;
				for (const [bName, b] of Object.entries(shapes))
					for (const [wName, w] of Object.entries(shapes)) {
						const before = manifestOf(b("before", 5));
						const steps = planApply(before, manifestOf(w("layer", 6)));
						const writes = steps.writes.filter((e) => e.type !== "dir").map((e) => e.path);
						const paths = new Set([...writes, ...steps.removals]);
						const dirsGone = [...steps.opaqueDirs, ...steps.removals];
						const record = recordIntent(store, null, before, steps.writes, paths, dirsGone);
						for (const [lName, l] of Object.entries(shapes))
							for (const who of ["before", "layer", "user"])
								for (const [mtime, endedAt] of [
									[15, null],
									[15, 20],
									[30, 20],
								] as const) {
									const local = manifestOf(l(who, mtime));
									const intent = { paths: [...paths].sort(), startedAt: 10, endedAt, ...record };
									const out = resolveApplyIntent(store, local, intent, null, null);
									const name = `${bName} -> ${wName}, now ${lName} of ${who} at ${mtime}/${endedAt}`;
									const error = manifestStructureError(out.manifest, local);
									if (error) bad.push(`${name}: ${error}`);
									const undo = planApply(local, out.manifest);
									unsureSeen += out.unsure.length;
									for (const p of out.unsure) {
										if (undo.writes.some((e) => e.path === p)) bad.push(`${name}: writes ${p}`);
										if (undo.removals.some((r) => p === r || p.startsWith(`${r}/`)))
											bad.push(`${name}: removes ${p}`);
									}
									// Nor is anything lost that is not the apply's own, named or not.
									if (who !== "layer")
										for (const e of local.entries)
											if (e.type === "file" || e.type === "symlink")
												if (undo.removals.some((r) => e.path === r || e.path.startsWith(`${r}/`)))
													bad.push(`${name}: loses ${e.path}`);
									// What the guest held is back, or named, or replaced by a later edit there.
									const now = new Map(out.manifest.entries.map((e) => [e.path, e]));
									const named = new Set([...out.unsure, ...out.lost]);
									// An edit after the end, or a change where the apply did nothing.
									const edits = local.entries.filter((e) =>
										e.type !== "whiteout" && endedAt !== null && e.mtime > endedAt
											? true
											: e.type !== "dir" && !paths.has(e.path),
									);
									for (const e of before.entries) {
										if (e.type === "whiteout" || !paths.has(e.path) || named.has(e.path)) continue;
										if (now.has(e.path) || edits.some((x) => e.path.startsWith(`${x.path}/`)))
											continue;
										bad.push(`${name}: silently misses ${e.path}`);
									}
									// A further cut records what can be read back.
									const all = new Set([...paths, ...undo.removals]);
									const again = recordIntent(store, intent, local, undo.writes, all, undo.removals);
									if (!loadManifest(store, again.before as string))
										bad.push(`${name}: unreadable record`);
								}
					}
				expect(unsureSeen).toBeGreaterThan(100);
				expect({ count: bad.length, first: bad.slice(0, 12) }).toEqual({ count: 0, first: [] });
			}, 60_000);
		});

		for (const later of [false, true])
			it(`keeps the known end when the capture after ${later ? "a later layer" : "an undo"} fails`, async () => {
				const { store, t, vm, box, bare, bareText, intent, end } = await cut((s) => [
					fileAt(s, TOOL),
				]);
				const manifest = store.putBytes(bareText);
				if (later) box.current = { ...bare, generation: 2, manifest };
				let applied = false;
				const run: GuestRunner = async (argv) => {
					if (applied && argv[2] === GUEST_LIST_SCRIPT) throw new Error("listing broke");
					applied ||= !!argv[2]?.includes("apply.tar");
					return vm.run(argv);
				};
				expect(await t.make().beforeCommand({ ...vm, run })).toContain("listing broke");
				expect(applied).toBe(true);
				expect(intent()?.endedAt).toBe(end as number);
				// So an edit made since outlives the next try.
				const when = (end as number) + 60;
				writeFileSync(join(t.g.root, BIG), "edited\n");
				utimesSync(join(t.g.root, BIG), when, when);
				box.current = { ...bare, generation: 2, manifest: store.putBytes(bareText) };
				await t.make().beforeCommand(vm);
				expect(readFileSync(join(t.g.root, BIG), "utf8")).toBe("edited\n");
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

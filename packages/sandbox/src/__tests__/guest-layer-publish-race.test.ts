import { afterEach, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { GuestRunner } from "../unkernel/guest-layer/guest";
import { parseManifest, serializeManifest } from "../unkernel/guest-layer/manifest";
import { readGuestLayerState, writeGuestLayerState } from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";
import {
	GUEST_LAYER_STAGING_MOUNT,
	type GuestLayerRow,
	GuestLayerSync,
} from "../unkernel/guest-layer/sync";

// Two hosts with their own stores, state files and guests, whose rows meet
// under last-writer-wins only when a test says so (#924).

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-race-"));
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
/** Layer paths every host's guest starts with. */
const USR = ["usr", "usr/lib", "usr/lib/kw-distro", "usr/lib/kw-image"];

/** One host directory is both the upper layer and the merged root. */
function guestRunner(root: string, stagingDir: string): GuestRunner {
	const shim = tmp();
	if (gstat) symlinkSync(gstat, join(shim, "stat"));
	const uptime = join(shim, "uptime");
	writeFileSync(uptime, "1.00 0.00\n");
	const map = (a: string) =>
		a === UPPER || a === "/"
			? root
			: a.startsWith(`${GUEST_LAYER_STAGING_MOUNT}/`)
				? join(stagingDir, a.slice(GUEST_LAYER_STAGING_MOUNT.length + 1))
				: a;
	return async (argv) => {
		const args = argv.slice(0, 4).map((a) => a.replace("/proc/uptime", uptime));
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
		return { exitCode, stdout, stderr };
	};
}

class Host {
	readonly root = tmp();
	readonly store = new GuestLayerStore(join(tmp(), "store"));
	private readonly stagingDir = tmp();
	private readonly disk = join(tmp(), "disk");
	private readonly shell = guestRunner(this.root, this.stagingDir);
	/** Every apply fails before it writes, as one the VM's end cut short. */
	breakApply = false;
	/** State saves fail once the next publish is out. */
	loseSave = false;
	/** The next publish fails before the row goes out. */
	refusePublish = false;
	/** State saves fail from the end of the next apply script on. */
	private loseStamp = false;
	private saveFails = false;
	private readonly run: GuestRunner = async (argv) => {
		const applies = argv[2]?.includes("tar -x");
		if (this.breakApply && applies) return { exitCode: 1, stdout: "", stderr: "interrupted" };
		const result = await this.shell(argv);
		if (this.loseStamp && applies) this.saveFails = true;
		return result;
	};
	row: GuestLayerRow | null = null;
	publishes = 0;
	sync: GuestLayerSync;

	constructor(readonly name: string) {
		mkdirSync(join(this.root, "usr/lib"), { recursive: true });
		writeFileSync(join(this.root, "usr/lib/kw-distro"), "alpine\n");
		writeFileSync(join(this.root, "usr/lib/kw-image"), "1\n");
		writeFileSync(this.disk, "d");
		this.sync = this.make();
	}

	private make(): GuestLayerSync {
		return new GuestLayerSync({
			store: this.store,
			stagingDir: this.stagingDir,
			siteId: this.name,
			readRow: () => this.row,
			publishRow: (_d, row) => {
				if (this.refusePublish) throw new Error("database is locked");
				this.publishes++;
				this.saveFails = this.loseSave;
				this.row = row;
			},
			// No wait, whatever any clock does: every command retries (#956).
			retryMinMs: 0,
			monotonicNow: () => 0,
			stateFileOps: {
				platform: process.platform,
				openSync,
				writeSync,
				fsyncSync,
				closeSync,
				rmSync,
				renameSync: (from, to) => {
					if (this.saveFails) throw new Error("no space for the state");
					renameSync(from, to);
				},
			},
		});
	}

	private get vm() {
		return { distro: "alpine", dataDiskPath: this.disk, run: this.run };
	}

	/** Run `step`, whose publish goes out but whose state is not saved after it. */
	async unsaved(step: () => Promise<unknown>): Promise<void> {
		const before = this.publishes;
		this.loseSave = true;
		await step();
		this.loseSave = this.saveFails = false;
		expect(this.publishes).toBe(before + 1);
		expect(this.state.published).not.toBe(this.row?.manifest as string);
	}
	/** Run `step`, in which the save before the row goes out fails. */
	async unstamped(at: "stop" | "apply", step: () => Promise<unknown>): Promise<void> {
		const [before, row] = [this.publishes, this.row];
		if (at === "stop") this.saveFails = true;
		else this.loseStamp = true;
		await step();
		this.loseStamp = this.saveFails = false;
		expect(this.publishes).toBe(before);
		expect(this.row).toBe(row);
	}
	restart(): void {
		this.sync = this.make();
	}
	write(path: string, mtime = 1_700_000_000): void {
		const file = join(this.root, path);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${path}\n`);
		utimesSync(file, mtime, mtime);
	}
	remove(path: string): void {
		rmSync(join(this.root, path), { recursive: true });
	}
	has(...paths: string[]): boolean[] {
		return paths.map((p) => existsSync(join(this.root, p)));
	}
	stop(): Promise<void> {
		return this.sync.onStop(this.vm);
	}
	command(): Promise<string | null> {
		return this.sync.beforeCommand(this.vm);
	}
	get state() {
		return readGuestLayerState(this.store, "alpine");
	}
	entries(): string[] {
		return parseManifest(this.store.readText(this.row?.manifest as string)).entries.map(
			(e) => e.path,
		);
	}
	/** Fetch every object `from` holds. */
	fetch(from: Host): void {
		const walk = (dir: string) => {
			for (const e of readdirSync(dir, { withFileTypes: true })) {
				const path = join(dir, e.name);
				if (e.isDirectory()) walk(path);
				else this.store.putBytes(readFileSync(path));
			}
		};
		walk(join(from.store.root, "objects"));
	}
	receive(from: Host): void {
		this.fetch(from);
		this.row = from.row;
	}
}

/** Rewrite `host`'s row as a version without lineage would have published it. */
function stripLineage(host: Host): void {
	const text = serializeManifest(parseManifest(host.store.readText(host.row?.manifest as string)));
	const manifest = host.store.putBytes(text);
	host.row = { ...(host.row as GuestLayerRow), manifest };
	const { ancestors: _, ...state } = host.state as ReturnType<typeof readGuestLayerState> & {
		ancestors?: unknown;
	};
	writeGuestLayerState(host.store, {
		...state,
		base: manifest,
		published: manifest,
	} as never);
	host.restart();
}

/**
 * Each host in turn runs a command and stops, its row reaching the others, until nothing is
 * published. Returns every warning.
 */
async function settle(...hosts: Host[]): Promise<string> {
	const total = () => hosts.reduce((n, h) => n + h.publishes, 0);
	const warnings: string[] = [];
	for (let round = 0; round < 6; round++) {
		const before = total();
		for (const host of hosts) {
			warnings.push((await host.command()) ?? "");
			await host.stop();
			for (const other of hosts) if (other !== host) other.receive(host);
		}
		if (total() === before) return warnings.join("\n");
	}
	throw new Error("the hosts keep publishing");
}

/** Two hosts holding one shared layer: opt/shared and opt/gone. */
async function pair(): Promise<[Host, Host]> {
	const a = new Host("a");
	const b = new Host("b");
	a.write("opt/shared");
	a.write("opt/gone");
	await a.stop();
	b.receive(a);
	expect(await b.command()).toBeNull();
	return [a, b];
}

// Each case runs many real capture and apply scripts, which slow down under a full suite.
setDefaultTimeout(30_000);

describe.skipIf(!shellUsable)("simultaneous guest layer publishes (#924)", () => {
	for (const loser of [0, 1])
		for (const restart of [false, true])
			it(`the losing host keeps its additions (host ${loser} loses, restarts first: ${restart})`, async () => {
				const hosts = await pair();
				const [a, b] = hosts;
				a.write("opt/a");
				b.write("opt/b");
				b.remove("opt/gone");
				await a.stop();
				await b.stop();
				expect([a.publishes, b.publishes]).toEqual([2, 1]);
				const lost = hosts[loser] as Host;
				const won = hosts[1 - loser] as Host;
				if (restart) lost.restart();
				lost.receive(won);
				await settle(lost, won);
				for (const h of hosts) {
					expect(h.has("opt/a", "opt/b", "opt/shared", "opt/gone")).toEqual([
						true,
						true,
						true,
						false,
					]);
					expect(h.state.base).toBe(h.row?.manifest as string);
				}
				expect(a.row).toEqual(b.row);

				// Deletions, of the shared file and of the one that survived the race.
				b.remove("opt/a");
				b.remove("opt/shared");
				await b.stop();
				a.receive(b);
				await settle(a, b);
				for (const h of hosts)
					expect(h.has("opt/a", "opt/b", "opt/shared")).toEqual([false, true, false]);
			});

	it("keeps both sets when neither host had a layer", async () => {
		const [a, b] = [new Host("a"), new Host("b")];
		a.write("opt/a");
		b.write("opt/b");
		await a.stop();
		await b.stop();
		a.receive(b);
		await settle(a, b);
		for (const h of [a, b]) expect(h.has("opt/a", "opt/b")).toEqual([true, true]);
	});

	it("a winner that publishes again before the loser hears of it does not hide the loss", async () => {
		const [a, b] = await pair();
		a.write("opt/a");
		await a.stop();
		for (const name of ["opt/b1", "opt/b2", "opt/b3"]) {
			b.write(name);
			await b.stop();
		}
		// The row's generation is now past the lost publish's.
		expect(b.row?.generation).toBeGreaterThan(a.state.baseGeneration);
		a.receive(b);
		await settle(a, b);
		for (const h of [a, b]) expect(h.has("opt/a", "opt/b1", "opt/b3")).toEqual([true, true, true]);
	});

	it("keeps additions and deletions of a host that published many times unheard", async () => {
		const [a, b] = await pair();
		a.remove("opt/gone");
		for (let i = 0; i < 25; i++) {
			a.write(`opt/a${i}`);
			await a.stop();
		}
		b.write("opt/b");
		await b.stop();
		a.receive(b);
		await settle(a, b);
		for (const h of [a, b])
			expect(h.has("opt/a0", "opt/a24", "opt/b", "opt/gone")).toEqual([true, true, true, false]);
		expect(a.state.ancestors.filter((x) => !x.evicted).length).toBeLessThanOrEqual(8);
		expect(a.state.ancestors.length).toBeLessThan(16);
	}, 60_000);

	it("a row that arrives after the merge keeps what it was built without", async () => {
		const [a, b] = await pair();
		const c = new Host("c");
		c.receive(a);
		await c.command();
		c.write("opt/c");
		await c.stop();
		a.write("opt/a");
		b.write("opt/b");
		await a.stop();
		await b.stop();
		a.receive(b);
		await settle(a, b);
		// c's row, built before any of this, wins last.
		a.receive(c);
		b.receive(c);
		await settle(a, b, c);
		for (const h of [a, b, c]) {
			expect(h.has("opt/a", "opt/b", "opt/c", "opt/shared")).toEqual([true, true, true, true]);
			expect(h.row).toEqual(a.row);
		}
	});

	// b builds on R (it deleted opt/gone and added opt/y); a reinstalls opt/gone
	// and publishes unheard until R no longer fits among its ancestors.
	for (const unheard of [7, 8, 9, 30])
		it(`a reinstalled file survives ${unheard} unheard publishes past the shared layer`, async () => {
			const [a, b] = await pair();
			b.remove("opt/gone");
			b.write("opt/y");
			await b.stop();
			a.receive(b);
			await a.command();
			expect(a.has("opt/gone", "opt/y")).toEqual([false, true]);
			a.write("opt/gone");
			for (let i = 0; i < unheard; i++) {
				if (i > 0) a.write(`opt/a${i}`);
				await a.stop();
			}
			b.remove("opt/y");
			await b.stop();
			a.receive(b);
			const warnings = await settle(a, b);
			const yKept = a.has("opt/y")[0];
			for (const h of [a, b])
				expect(h.has("opt/gone", "opt/a1", "opt/shared", "opt/y")).toEqual([
					true,
					true,
					true,
					yKept as boolean,
				]);
			if (unheard === 7) expect(yKept).toBe(false);
			// A deletion that is undone is never silent.
			expect(warnings.includes("could not tell")).toBe(yKept as boolean);
			if (yKept) expect(warnings).toMatch(/\/opt\/y|and \d+ more/);
		}, 60_000);

	for (const lost of ["base", "ancestor"])
		it(`an unreadable ${lost} is never replaced by an older one`, async () => {
			const [a, b] = await pair();
			b.remove("opt/gone");
			await b.stop();
			a.receive(b);
			await a.command();
			const shared = a.state.base as string;
			a.write("opt/gone");
			if (lost === "ancestor") await a.stop();
			rmSync(a.store.objectPath(shared));
			b.write("opt/b");
			await b.stop();
			const object = b.store.readText(b.row?.manifest as string);
			a.store.putBytes(object);
			a.store.putBytes("opt/b\n");
			a.row = b.row;
			expect(await a.command()).toContain("could not tell");
			expect(a.has("opt/gone", "opt/b", "opt/shared")).toEqual([true, true, true]);
		});

	for (const repairWins of [false, true])
		it(`one host repairs an invalid row while the other publishes (repair wins: ${repairWins})`, async () => {
			const [a, b] = await pair();
			// What v0.0.348 published from a's own capture and b has not received.
			a.write("opt/a");
			await a.stop();
			const m = parseManifest(a.store.readText(a.row?.manifest as string));
			const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mtime: 5 };
			const invalid = a.store.putBytes(
				serializeManifest({
					...m,
					entries: [
						...m.entries,
						{ path: "opt/off", type: "symlink", target: "/dev/null", ...own },
					],
				}),
			);
			a.row = { ...(a.row as GuestLayerRow), manifest: invalid };
			writeGuestLayerState(a.store, { ...a.state, base: invalid, published: invalid });
			a.restart();
			a.write("opt/repaired");
			b.write("opt/b");
			await a.stop();
			await b.stop();
			expect(a.row?.manifest).not.toBe(invalid);
			const [won, lost] = repairWins ? [a, b] : [b, a];
			lost.receive(won);
			await settle(lost, won);
			for (const h of [a, b])
				expect(h.has("opt/a", "opt/b", "opt/repaired", "opt/shared")).toEqual([
					true,
					true,
					true,
					true,
				]);
		});

	it("loads the state and rows of a version without lineage", async () => {
		const [a, b] = await pair();
		stripLineage(a);
		b.receive(a);
		await b.command();
		// An upgraded host still takes in a deletion published by an old one.
		a.remove("opt/gone");
		await a.stop();
		stripLineage(a);
		b.receive(a);
		await b.command();
		expect(b.has("opt/gone", "opt/shared")).toEqual([false, true]);
		// Equal generations are a race, whoever published.
		a.write("opt/a");
		await a.stop();
		stripLineage(a);
		b.write("opt/b");
		await b.stop();
		stripLineage(b);
		a.receive(b);
		await settle(a, b);
		for (const h of [a, b]) expect(h.has("opt/a", "opt/b")).toEqual([true, true]);
	});

	it("a deletion still replicates when its publisher upgraded from an older base", async () => {
		const [a, b] = await pair();
		stripLineage(a);
		b.receive(a);
		await b.command();
		// Old publishes b never saw, then a new one that deletes.
		a.write("opt/x");
		await a.stop();
		stripLineage(a);
		a.remove("opt/gone");
		await a.stop();
		b.receive(a);
		await b.command();
		expect(b.has("opt/gone", "opt/x")).toEqual([false, true]);
	});

	// b publishes B1 on the shared layer, a merges it with a change of its own, and a row
	// built on B1 but not on that merge then wins. B1 is the common layer, which was never
	// a's base.
	for (const at of ["command", "stop"])
		for (const by of ["b", "c"])
			for (const restart of [false, true])
				it(`changes made after merging a row survive its successor (merged at ${at}, published by ${by}, restart: ${restart})`, async () => {
					const [a, b] = await pair();
					b.remove("opt/gone");
					b.write("opt/y");
					await b.stop();
					const c = new Host("c");
					c.receive(b);
					await c.command();

					a.write("opt/a");
					a.receive(b);
					if (at === "stop") await a.stop();
					expect((await a.command()) ?? "").not.toContain("could not tell");
					expect(a.has("opt/a", "opt/gone", "opt/y")).toEqual([true, false, true]);
					a.write("opt/gone");
					a.remove("opt/y");
					if (restart) a.restart();

					const won = by === "b" ? b : c;
					won.write("opt/b");
					await won.stop();
					a.receive(won);
					const warnings = await settle(a, b, c);
					for (const h of [a, b, c])
						expect(h.has("opt/a", "opt/b", "opt/gone", "opt/y")).toEqual([true, true, true, false]);
					expect(warnings).not.toContain("could not tell");
				});

	// a's own publish is not in its state: what it held at that moment is unknown (#924).
	/** a's apply of b's opt/r is cut short; a then deletes opt/gone, adds opt/x and stops. */
	async function pendingPublish(): Promise<[Host, Host]> {
		const [a, b] = await pair();
		b.write("opt/r");
		await b.stop();
		a.receive(b);
		a.breakApply = true;
		expect(await a.command()).toContain("interrupted apply");
		const undo = a.state.base;
		expect(a.state.applying?.paths).toEqual(["opt/r"]);
		a.remove("opt/gone");
		a.write("opt/x");
		await a.stop();
		expect(a.entries()).toEqual(["opt", "opt/r", "opt/shared", "opt/x", ...USR]);
		// An undo still goes back to what was applied, never to a capture with partial files.
		expect(a.state.base).toBe(undo);
		return [a, b];
	}
	/** b takes in a's publish, undoes both of its changes and publishes; a takes that in. */
	async function answered(a: Host, b: Host, at: string): Promise<void> {
		b.receive(a);
		await b.command();
		expect(b.has("opt/gone", "opt/x")).toEqual([false, true]);
		b.write("opt/gone");
		b.remove("opt/x");
		await b.stop();
		a.receive(b);
		a.breakApply = false;
		if (at === "stop") await a.stop();
		const warnings = await settle(a, b);
		// opt/gone is b's install; whether opt/x was deleted there cannot be told, so it is named.
		for (const h of [a, b])
			expect(h.has("opt/gone", "opt/x", "opt/shared")).toEqual([true, true, true]);
		expect(warnings).toContain("could not tell");
		expect(warnings).toContain("/opt/x");
		expect(a.state.applying).toBeNull();
		// The next deletion on either host is an ordinary one again.
		a.remove("opt/x");
		await a.stop();
		b.receive(a);
		b.remove("opt/gone");
		expect(await settle(b, a)).not.toContain("could not tell");
		for (const h of [a, b]) expect(h.has("opt/gone", "opt/x")).toEqual([false, false]);
	}

	for (const restart of [false, true])
		for (const at of ["command", "stop"]) {
			it(`changes answering a merge published with an apply pending survive (taken in at ${at}, restart: ${restart})`, async () => {
				const [a, b] = await pendingPublish();
				if (restart) a.restart();
				await answered(a, b, at);
				expect(a.has("opt/r")).toEqual([true]);
			});

			for (const path of ["stop", "apply"])
				it(`changes answering a publish whose state was not saved survive (published at ${path}, taken in at ${at}, restart: ${restart})`, async () => {
					const [a, b] = await pair();
					if (path === "apply") {
						b.write("opt/r");
						await b.stop();
						a.receive(b);
					}
					a.remove("opt/gone");
					a.write("opt/x");
					await a.unsaved(() => (path === "apply" ? a.command() : a.stop()));
					if (restart) a.restart();
					await answered(a, b, at);
				});
		}

	for (const at of ["command", "stop"])
		it(`a reinstall before an interrupted apply is retried survives (next ${at})`, async () => {
			const [a, b] = await pendingPublish();
			a.write("opt/gone");
			if (at === "stop") await a.stop();
			a.breakApply = false;
			b.receive(a);
			await settle(a, b);
			for (const h of [a, b])
				expect(h.has("opt/gone", "opt/r", "opt/x")).toEqual([true, true, true]);
		});

	for (const step of [0, -3600, 3600])
		it(`a host with no base yet reports what answered its pending publish (clock step: ${step} s)`, async () => {
			const b = new Host("b");
			b.write("opt/r");
			await b.stop();
			const a = new Host("a");
			a.write("opt/x");
			a.receive(b);
			a.breakApply = true;
			await a.command();
			if (step !== 0) setSystemTime(Date.now() + step * 1000);
			await a.stop();
			expect(a.state.base).toBeNull();
			b.receive(a);
			await b.command();
			b.remove("opt/x");
			await b.stop();
			a.receive(b);
			a.breakApply = false;
			const warning = await a.command();
			expect(warning).toContain("could not tell");
			expect(warning).toContain("/opt/x");
		});

	it("an empty directory kept because it may have been deleted is named", async () => {
		const [a, b] = await pair();
		mkdirSync(join(a.root, "opt/empty/inner"), { recursive: true });
		await a.unsaved(() => a.stop());
		b.receive(a);
		await b.command();
		b.remove("opt/empty");
		await b.stop();
		a.receive(b);
		const warning = await a.command();
		expect(a.has("opt/empty/inner")).toEqual([true]);
		// The deepest one stands for those above it.
		expect(warning).toContain("1 path(s)");
		expect(warning).toContain("/opt/empty/inner");
	});

	it("a host that holds only the merge keeps both sides and says so", async () => {
		const [a, b] = await pair();
		const c = new Host("c");
		c.receive(a);
		await c.command();
		b.remove("opt/gone");
		b.write("opt/y");
		await b.stop();
		a.write("opt/a");
		a.receive(b);
		await a.command();
		// c takes in b's publish only through a's merge, and never holds its manifest.
		c.receive(a);
		await c.command();
		c.write("opt/gone");
		c.remove("opt/y");
		b.write("opt/b");
		await b.stop();
		c.receive(b);
		const warning = await c.command();
		expect(warning).toContain("could not tell");
		expect(warning).toContain("/opt/gone");
		expect(warning).toContain("/opt/y");
		expect(c.has("opt/a", "opt/b", "opt/gone", "opt/y")).toEqual([true, true, true, true]);
	});

	it("a row built on both sides of a merge, but not on the merge, starts from both", async () => {
		const [a, b] = await pair();
		a.remove("opt/gone");
		a.write("opt/x");
		await a.stop();
		const lost = a.row;
		b.write("opt/b");
		await b.stop();
		// b hears a's first publish while a merges b's, so each has its own merge of the two.
		b.fetch(a);
		a.receive(b);
		await a.command();
		b.row = lost;
		await b.command();
		expect(b.has("opt/gone", "opt/x", "opt/b")).toEqual([false, true, true]);
		b.write("opt/gone");
		b.remove("opt/x");
		a.remove("opt/b");
		await b.stop();
		a.receive(b);
		const warnings = await settle(a, b);
		for (const h of [a, b])
			expect(h.has("opt/gone", "opt/x", "opt/b")).toEqual([true, false, false]);
		expect(warnings).not.toContain("could not tell");
	});

	/** Host a after the documented guest reset: no state file, an empty guest, its old row. */
	async function resetHost(): Promise<[Host, Host]> {
		const [a, b] = await pair();
		const fresh = new Host("a");
		fresh.receive(b);
		expect(fresh.row).toEqual(a.row);
		return [fresh, b];
	}

	for (const at of ["command", "stop"])
		it(`a reset host is not told to delete the shared files (${at}, #946)`, async () => {
			const [a, b] = await resetHost();
			if (at === "stop") await a.stop();
			expect(await a.command()).toBeNull();
			expect(a.has("opt/shared", "opt/gone")).toEqual([true, true]);
			expect(a.publishes).toBe(0);
			b.receive(a);
			expect(await settle(a, b)).not.toContain("could not tell");
		});

	it("a reset host names only the files the shared layer lacks (#946)", async () => {
		const [a] = await resetHost();
		a.write("opt/own");
		const warning = await a.command();
		expect(warning).toContain("1 path(s)");
		expect(warning).toContain("/opt/own");
		expect(warning).not.toContain("/opt/shared");
		expect(a.has("opt/own", "opt/shared", "opt/gone")).toEqual([true, true, true]);
	});

	it("a reset host whose first apply was cut short is not told to delete a newer shared file (#946)", async () => {
		const [a, b] = await resetHost();
		a.breakApply = true;
		expect(await a.command()).toContain("interrupted apply");
		b.write("opt/new");
		await b.stop();
		a.receive(b);
		a.breakApply = false;
		expect(await a.command()).toBeNull();
		expect(a.has("opt/new", "opt/shared")).toEqual([true, true]);
	});

	it("says whether the layer was shared when a stop fails (#946)", async () => {
		const [a] = await pair();
		a.write("opt/a");
		a.refusePublish = true;
		await a.stop();
		expect(await a.command()).toContain("nothing was published");
		a.refusePublish = false;
		await a.unsaved(() => a.stop());
		const warning = await a.command();
		expect(warning).toContain("was shared, but");
		expect(warning).toContain("no space for the state");
		expect(warning).not.toContain("nothing was published");
	});

	for (const restart of [false, true])
		it(`a publish that was never recorded does not lend its stamp to a later one (restart: ${restart}, #953)`, async () => {
			const [a, b] = await pair();
			const stamp = () =>
				parseManifest(a.store.readText(a.row?.manifest as string)).seen?.a as number;
			const now = Date.now();
			try {
				setSystemTime(now + 3_600_000);
				a.write("opt/a");
				await a.unsaved(() => a.stop());
				const lost = stamp();
				setSystemTime(now);
				if (restart) a.restart();
				// Another host's row replaces it, so only this host can know the stamp.
				b.write("opt/b");
				await b.stop();
				a.receive(b);
				await a.command();
				expect(a.row?.origin).toBe("a");
				expect(stamp()).toBeGreaterThan(lost);
				expect(a.has("opt/a", "opt/b")).toEqual([true, true]);
			} finally {
				setSystemTime();
			}
		});

	it("publishes nothing at a stop whose stamp cannot be saved, and publishes at the next (#953)", async () => {
		const [a] = await pair();
		a.write("opt/a");
		await a.unstamped("stop", () => a.stop());
		const warning = await a.command();
		expect(warning).toContain("nothing was published");
		expect(warning).toContain("no space for the state");
		await a.stop();
		expect(a.publishes).toBe(2);
		expect(a.entries()).toContain("opt/a");
	});

	it("publishes nothing after an apply whose stamp cannot be saved, and publishes on the retry (#953)", async () => {
		const [a, b] = await pair();
		b.write("opt/b");
		await b.stop();
		a.receive(b);
		a.write("opt/a");
		let warning: string | null = null;
		await a.unstamped("apply", async () => {
			warning = await a.command();
		});
		expect(warning).toContain("could not finish sharing");
		expect(warning).toContain("no space for the state");
		await a.command();
		expect(a.publishes).toBe(2);
		expect(a.row?.origin).toBe("a");
		expect(a.entries()).toEqual(expect.arrayContaining(["opt/a", "opt/b"]));
		expect(a.state.applying).toBeNull();
	});

	// Shape only: v0.0.350's row schema is strict, and its manifest parser ignores unknown
	// top-level fields. Its own code does not run here.
	it("the row gains no field, and the manifest only `seen`", async () => {
		const [a] = await pair();
		const row = a.row as GuestLayerRow;
		expect(Object.keys(row).sort()).toEqual(
			["arch", "bytes", "files", "generation", "image", "manifest", "origin", "v"].sort(),
		);
		expect(Object.keys(JSON.parse(a.store.readText(row.manifest))).sort()).toEqual(
			["arch", "distro", "entries", "image", "seen", "v"].sort(),
		);
		expect(a.entries()).toContain("opt/shared");
	});
});

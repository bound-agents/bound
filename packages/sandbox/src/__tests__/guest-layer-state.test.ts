import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdtempSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	GUEST_LAYER_FORMAT_VERSION,
	type LayerEntry,
	type LayerManifest,
	parseManifest,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import {
	advanceBase,
	collectGuestLayerGarbage,
	diskChanged,
	emptyGuestLayerState,
	type GuestLayerStateFileOps,
	noteMergedPublish,
	planPublish,
	readGuestLayerState,
	writeGuestLayerState,
} from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";

const dirs: string[] = [];
function store(): GuestLayerStore {
	const d = mkdtempSync(join(tmpdir(), "guest-layer-state-"));
	dirs.push(d);
	return new GuestLayerStore(d);
}
afterEach(() => {
	setSystemTime();
	for (const d of dirs.splice(0)) cleanupTmpDirSync(d);
});

function file(s: GuestLayerStore, path: string, data: string, mtime = 100): LayerEntry {
	const hash = s.putBytes(data);
	return { path, type: "file", mode: 0o644, uid: 0, gid: 0, mtime, size: data.length, hash };
}

function layer(entries: LayerEntry[]): LayerManifest {
	return { v: GUEST_LAYER_FORMAT_VERSION, distro: "alpine", arch: "aarch64", image: "1", entries };
}

function stored(s: GuestLayerStore, m: LayerManifest): string {
	return s.putBytes(serializeManifest(m));
}

describe("guest layer host state", () => {
	it("round-trips, replaces atomically, and treats a torn or foreign file as empty and held", () => {
		const s = store();
		expect(readGuestLayerState(s, "alpine")).toEqual(emptyGuestLayerState("alpine"));
		const state = {
			...emptyGuestLayerState("alpine"),
			base: "a".repeat(64),
			baseGeneration: 4,
			disk: { size: 10, mtimeMs: 20 },
			pending: ["b".repeat(64), "not-a-hash"],
		};
		writeGuestLayerState(s, state);
		expect(readGuestLayerState(s, "alpine")).toEqual({ ...state, pending: ["b".repeat(64)] });
		expect(readdirSync(s.root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		// A crash mid-write of a non-atomic writer would leave this; it reads as empty and held
		// (nothing is published from it until the row applies cleanly once).
		writeFileSync(join(s.root, "state-alpine.json"), '{"v":1,"distro":"alp');
		expect(readGuestLayerState(s, "alpine")).toEqual({
			...emptyGuestLayerState("alpine"),
			held: true,
		});
		expect(() => readGuestLayerState(s, "../x")).toThrow("invalid distro");
		expect(diskChanged(state, { size: 10, mtimeMs: 20 })).toBe(false);
		expect(diskChanged(state, { size: 10, mtimeMs: 21 })).toBe(true);
		expect(diskChanged(emptyGuestLayerState("alpine"), { size: 10, mtimeMs: 20 })).toBe(true);
	});

	describe("durable writes (#817 R2)", () => {
		function ops(
			log: string[],
			platform: NodeJS.Platform,
			fail: { fsyncDirCode?: string; rename?: boolean } = {},
		): GuestLayerStateFileOps {
			const names = new Map<number, string>();
			const short = (p: string) =>
				p.endsWith(".tmp") ? "tmp" : p.endsWith(".json") ? "state" : "dir";
			return {
				platform,
				openSync: (p, f, m) => {
					const fd = openSync(p, f, m);
					names.set(fd, short(p));
					log.push(`open ${short(p)}`);
					return fd;
				},
				writeSync: (fd, b, o, l) => {
					log.push(`write ${names.get(fd)}`);
					return writeSync(fd, b, o, l);
				},
				fsyncSync: (fd) => {
					log.push(`fsync ${names.get(fd)}`);
					if (names.get(fd) === "dir" && fail.fsyncDirCode) {
						throw Object.assign(new Error(fail.fsyncDirCode), { code: fail.fsyncDirCode });
					}
					// These fakes run the Linux order on any host; Windows opens a
					// directory but refuses to flush it (EPERM), so the real call is
					// left out there. The win32 branch has its own test below.
					if (names.get(fd) === "dir" && process.platform === "win32") return;
					fsyncSync(fd);
				},
				closeSync: (fd) => {
					log.push(`close ${names.get(fd)}`);
					closeSync(fd);
				},
				renameSync: (a, b) => {
					log.push(`rename ${short(a)} ${short(b)}`);
					if (fail.rename) throw Object.assign(new Error("EIO rename"), { code: "EIO" });
					renameSync(a, b);
				},
				rmSync: (p, o) => {
					log.push(`rm ${short(p)}`);
					rmSync(p, o);
				},
			};
		}
		const next = { ...emptyGuestLayerState("alpine"), base: "c".repeat(64) };

		it("fsyncs the temp file before the rename and the directory after it", () => {
			const s = store();
			const log: string[] = [];
			writeGuestLayerState(s, next, ops(log, "linux"));
			expect(log).toEqual([
				"open tmp",
				"write tmp",
				"fsync tmp",
				"close tmp",
				"rename tmp state",
				"open dir",
				"fsync dir",
				"close dir",
			]);
			expect(readGuestLayerState(s, "alpine").base).toBe(next.base);
		});

		it("skips the directory fsync on Windows and tolerates a filesystem that cannot do it", () => {
			const s = store();
			const win: string[] = [];
			writeGuestLayerState(s, next, ops(win, "win32"));
			expect(win.some((l) => l.endsWith(" dir"))).toBe(false);
			const einval: string[] = [];
			writeGuestLayerState(s, next, ops(einval, "linux", { fsyncDirCode: "EINVAL" }));
			expect(einval).toContain("close dir");
		});

		it("throws real errors and leaves the old state with no temp file", () => {
			const s = store();
			writeGuestLayerState(s, emptyGuestLayerState("alpine"));
			expect(() =>
				writeGuestLayerState(s, next, ops([], "linux", { fsyncDirCode: "EIO" })),
			).toThrow("EIO");
			const log: string[] = [];
			expect(() =>
				writeGuestLayerState(
					s,
					{ ...next, base: "d".repeat(64) },
					ops(log, "linux", { rename: true }),
				),
			).toThrow("EIO");
			expect(log).toContain("rm tmp");
			expect(readGuestLayerState(s, "alpine").base).toBe(next.base);
			expect(readdirSync(s.root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
		});
	});

	it("publishes a capture as is while the row still names base", () => {
		const s = store();
		const base = layer([file(s, "usr/bin/a", "a")]);
		const baseHash = stored(s, base);
		const state = { ...emptyGuestLayerState("alpine"), base: baseHash, baseGeneration: 3 };
		const local = layer([...base.entries, file(s, "usr/bin/b", "b")]);
		const plan = planPublish({
			siteId: "local",
			store: s,
			state,
			local,
			row: { manifest: baseHash, generation: 3 },
		});
		expect(plan).toMatchObject({ merged: false, generation: 4, conflicts: [] });
		expect(plan.manifest).toEqual({ ...local, seen: expect.any(Object) });
		// Nothing changed since base: nothing to publish.
		const none = planPublish({
			siteId: "local",
			store: s,
			state,
			local: base,
			row: { manifest: baseHash, generation: 3 },
		});
		expect(none.manifest).toBeNull();
		// No row yet: the first publish.
		const first = planPublish({
			siteId: "local",
			store: s,
			state: emptyGuestLayerState("alpine"),
			local,
			row: null,
		});
		expect(first).toMatchObject({ generation: 1, merged: false });
	});

	it("publishes nothing over a deleted row while the capture still equals base (#869)", () => {
		const s = store();
		const dir = { path: "opt", type: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 100 } as LayerEntry;
		const base = layer([dir, file(s, "opt/big", "big")]);
		const baseHash = stored(s, base);
		const state = { ...emptyGuestLayerState("alpine"), base: baseHash, baseGeneration: 3 };
		// Only the directory's mtime differs (an undo rewrote it): not a change.
		const touched = layer([{ ...dir, mtime: 900 } as LayerEntry, ...base.entries.slice(1)]);
		expect(
			planPublish({ siteId: "local", store: s, state, local: touched, row: null }).manifest,
		).toBeNull();
		// Equal to this host's last publish (base moved on to an unpublished merge): nothing either.
		const mine = layer([...base.entries, file(s, "opt/mine", "mine")]);
		const other = layer([file(s, "opt/other", "other")]);
		const both = { ...state, base: stored(s, other), published: stored(s, mine) };
		expect(
			planPublish({ siteId: "local", store: s, state: both, local: mine, row: null }).manifest,
		).toBeNull();
		// A genuine change publishes the whole local layer, above the retired generation.
		const plan = planPublish({ siteId: "local", store: s, state, local: mine, row: null });
		expect(plan.manifest).toEqual({ ...mine, seen: expect.any(Object) });
		expect(plan.generation).toBe(4);
	});

	it("bounds what a layer has seen without losing this host's own stamp (#924)", () => {
		const s = store();
		const max = 2 ** 52;
		const local = layer([file(s, "usr/bin/a", "a")]);
		const publish = (seen: Record<string, number>, rowSeen: Record<string, number>) => {
			const remote = { ...layer([file(s, "usr/bin/b", "b")]), seen: rowSeen };
			const state = { ...emptyGuestLayerState("alpine"), seen };
			const row = { manifest: stored(s, remote), generation: 1 };
			const plan = planPublish({ siteId: "me", store: s, state, local, row });
			return parseManifest(s.readText(plan.manifestHash as string)).seen;
		};
		// A stamp at or past the limit voids nothing, and later publishes stay distinct.
		const first = publish({}, { me: max - 1, other: 5 });
		expect(first).toEqual({ me: max, other: 5 });
		const second = publish(first ?? {}, { me: max + 8, other: 6 }) ?? {};
		const fresh = Object.keys(second).find((k) => k.startsWith("me+")) as string;
		expect(second).toEqual({ me: max, [fresh]: expect.any(Number), other: 6 });
		const third = publish(second, { other: 7 });
		expect(third?.[fresh]).toBeGreaterThan(second[fresh] as number);
		// Two full sets of hosts still make a readable one.
		const hosts = (p: string) =>
			Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`${p}${i}`, max - i]));
		const joined = publish({ ...hosts("x"), me: 3 }, hosts("y"));
		expect(Object.keys(joined ?? {})).toHaveLength(1000);
		expect(joined?.me).toBeGreaterThan(3);
		// A peer that used up every key this host could take next voids nothing either.
		const used = Object.fromEntries(
			Array.from({ length: 127 }, (_, i) => [`me${"+".repeat(i)}`, max]),
		);
		setSystemTime(Date.now());
		const after = publish({ other: 5 }, used);
		expect(after?.other).toBe(5);
		const next = publish(after ?? {}, used);
		expect(next?.other).toBe(5);
		expect(next).not.toEqual(after);
	});

	for (const clock of ["frozen", "stepping back"])
		it(`a later publish is never one an earlier layer or row took in, with a clock ${clock} (#953)`, () => {
			const s = store();
			const max = 2 ** 52;
			let now = Date.now();
			const own = (seen: Record<string, number>) =>
				Object.keys(seen).filter((k) => k === "me" || k.startsWith("me+"));
			const plus = (n: number, value: number) =>
				Object.fromEntries(Array.from({ length: n }, (_, i) => [`me${"+".repeat(i)}`, value]));
			const state = emptyGuestLayerState("alpine");
			const before: Record<string, number>[] = [];
			for (let i = 0; i < 60; i++) {
				setSystemTime(now);
				if (clock !== "frozen") now -= 3_600_000;
				// The peer uses up, forgets or lowers any key this host ever used.
				const every = [...new Set(before.flatMap(own))];
				const rows: Record<string, number>[] = [
					plus(127, max),
					{ ...plus(20, max), ...Object.fromEntries(every.slice(-90).map((k) => [k, max])) },
					Object.fromEntries(every.slice(-90).map((k, at) => [k, at % 2 ? 1 : max])),
					{ other: i },
					plus(127, 1),
				];
				const rowSeen = rows[i % rows.length] as Record<string, number>;
				const remote = { ...layer([file(s, "usr/bin/b", `b${i}`)]), seen: rowSeen };
				const local = layer([file(s, "usr/bin/a", `a${i}`)]);
				const row = { manifest: stored(s, remote), generation: i + 1 };
				const plan = planPublish({ siteId: "me", store: s, state, local, row });
				const seen = parseManifest(s.readText(plan.manifestHash as string)).seen ?? {};
				before.push(rowSeen);
				for (const [at, old] of before.entries()) {
					const newer = own(seen).some((k) => (seen[k] ?? 0) > (old[k] ?? -1));
					expect(newer, `publish ${i} against ${at}`).toBe(true);
				}
				before.push(seen);
				expect(own(seen).length).toBeLessThanOrEqual(16);
				state.seen = plan.seen;
				// Every other round the state remembers the publish only by its manifest.
				if (i % 2) state.published = plan.manifestHash;
			}
		});

	it("a full set of keys survives a restart, so this host's additions stay (#953)", () => {
		const s = store();
		const max = 2 ** 52;
		const many = (n: number, key: (i: number) => string, value: number) =>
			Object.fromEntries(Array.from({ length: n }, (_, i) => [key(i), value]));
		const hash = (i: number) => i.toString(16).padStart(64, "0");
		const full = { ...many(999, (i) => `x${i}`, 7), ...many(16, hash, 7), me: 7 };
		const state = emptyGuestLayerState("alpine");
		advanceBase(s, state, {
			manifest: stored(s, { ...layer([file(s, "usr/bin/old", "old")]), seen: full }),
			generation: 5,
			seen: full,
			taken: [],
		});
		const mine = file(s, "usr/bin/mine", "mine");
		const local = layer([file(s, "usr/bin/old", "old"), mine]);
		const first = {
			...layer([file(s, "usr/bin/old", "old"), file(s, "usr/bin/b", "b")]),
			seen: { ...many(20, (i) => `me+${i}`, max), me: 7, other: 8 },
		};
		const row = { manifest: stored(s, first), generation: 6 };
		const plan = planPublish({ siteId: "me", store: s, state, local, row });
		noteMergedPublish(s, state, plan);
		state.published = plan.manifestHash;
		writeGuestLayerState(s, state);

		const back = readGuestLayerState(s, "alpine");
		// A row of a higher generation that never took this host's publish in.
		const rival = { ...first, seen: { other: 9 } };
		const next = planPublish({
			siteId: "me",
			store: s,
			state: back,
			local,
			row: { manifest: stored(s, rival), generation: 9 },
		});
		expect((next.manifest ?? rival).entries.map((e) => e.path)).toContain("usr/bin/mine");
		expect(back.seen).toEqual(state.seen);
		expect(parseManifest(s.readText(back.base as string)).seen).toEqual(state.seen);
	});

	it("used-up keys leave room for the live one, so the next merge has a base (#953)", () => {
		const s = store();
		const state = emptyGuestLayerState("alpine");
		state.seen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`me+${i}`, 2 ** 52]));
		const [a, b] = [file(s, "usr/bin/a", "a"), file(s, "usr/bin/b", "b")];
		const plan = planPublish({ siteId: "me", store: s, state, local: layer([a, b]), row: null });
		advanceBase(s, state, {
			manifest: plan.manifestHash as string,
			generation: plan.generation,
			seen: plan.seen,
			taken: [],
		});
		state.published = plan.manifestHash;
		// Another host took that publish in and deleted b.
		const remote = { ...layer([a]), seen: { ...plan.seen, other: 1 } };
		const next = planPublish({
			siteId: "me",
			store: s,
			state,
			local: layer([a, b, file(s, "usr/bin/c", "c")]),
			row: { manifest: stored(s, remote), generation: 2 },
		});
		expect(next.unsure).toEqual([]);
		expect(next.manifest?.entries.map((e) => e.path)).toEqual(["usr/bin/a", "usr/bin/c"]);
	});

	it("merges concurrent changes from two hosts three ways and converges", () => {
		const s = store();
		const shared = file(s, "etc/app.conf", "v1", 100);
		const base = layer([shared, file(s, "usr/bin/old", "old")]);
		const baseHash = stored(s, base);
		const state = { ...emptyGuestLayerState("alpine"), base: baseHash, baseGeneration: 5 };
		// Host A (local): adds a tool, edits the conf later than B does.
		const local = layer([
			file(s, "etc/app.conf", "from-a", 300),
			file(s, "usr/bin/old", "old"),
			file(s, "usr/bin/a", "a"),
		]);
		// Host B (row): adds its tool, removes old, edits the conf earlier.
		const remote = layer([file(s, "etc/app.conf", "from-b", 200), file(s, "usr/bin/b", "b")]);
		const remoteHash = stored(s, remote);
		const plan = planPublish({
			siteId: "local",
			store: s,
			state,
			local,
			row: { manifest: remoteHash, generation: 6 },
		});
		expect(plan.merged).toBe(true);
		expect(plan.generation).toBe(7);
		expect(plan.conflicts).toEqual(["etc/app.conf"]);
		const paths = plan.manifest?.entries.map((e) => e.path);
		expect(paths).toEqual(["etc/app.conf", "usr/bin/a", "usr/bin/b"]);
		const conf = plan.manifest?.entries[0];
		expect(conf?.type === "file" && s.readText(conf.hash)).toBe("from-a");

		// Host B then sees A's merge as the row; its own changes are already in it.
		const merged = plan.manifest as LayerManifest;
		const mergedHash = stored(s, merged);
		const stateB = { ...emptyGuestLayerState("alpine"), base: remoteHash, baseGeneration: 6 };
		const again = planPublish({
			siteId: "local",
			store: s,
			state: stateB,
			local: remote,
			row: { manifest: mergedHash, generation: 7 },
		});
		expect(again.manifest).toBeNull();
		expect(again.merged).toBe(true);

		// The row's manifest must be fetched before a merge.
		expect(() =>
			planPublish({
				siteId: "local",
				store: s,
				state,
				local,
				row: { manifest: "c".repeat(64), generation: 9 },
			}),
		).toThrow("not in the store");
	});

	it("publishes an uninstall after a disk reset unless every distro's state file is removed (#901)", () => {
		const s = store();
		const rows = new Map(
			["alpine", "debian"].map((distro) => {
				const manifest = stored(s, { ...layer([file(s, "usr/bin/tool", distro)]), distro });
				writeGuestLayerState(s, {
					...emptyGuestLayerState(distro),
					base: manifest,
					baseGeneration: 3,
				});
				return [distro, { manifest, generation: 3 }] as const;
			}),
		);
		// The new disk has an empty upper layer for every distro.
		const afterReset = (distro: string) =>
			planPublish({
				siteId: "local",
				store: s,
				state: readGuestLayerState(s, distro),
				local: { ...layer([]), distro },
				row: rows.get(distro) ?? null,
			});

		rmSync(join(s.root, "state-alpine.json"));
		expect(afterReset("alpine").manifest).toBeNull();
		expect(afterReset("debian")).toMatchObject({ generation: 4, manifest: { entries: [] } });

		rmSync(join(s.root, "state-debian.json"));
		expect(afterReset("debian").manifest).toBeNull();
	});

	it("collects only objects no recorded manifest or transfer needs", () => {
		const s = store();
		const live = layer([file(s, "usr/bin/live", "live")]);
		const liveHash = stored(s, live);
		const published = layer([file(s, "usr/bin/pub", "pub")]);
		const publishedHash = stored(s, published);
		const incoming = layer([file(s, "usr/bin/in", "in-complete")]);
		const incomingHash = stored(s, incoming);
		const garbage = file(s, "usr/bin/dead", "dead");
		const capturing = file(s, "usr/bin/cap", "being captured");
		// A transfer of `incoming` is half done for one more object.
		const halfHash = "d".repeat(64);
		writeFileSync(join(s.objectsDir, `${halfHash}.part`), "half");
		const withHalf = layer([
			...incoming.entries,
			{
				path: "usr/bin/half",
				type: "file",
				mode: 0o644,
				uid: 0,
				gid: 0,
				mtime: 1,
				size: 8,
				hash: halfHash,
			},
		]);
		const withHalfHash = stored(s, withHalf);
		writeFileSync(join(s.objectsDir, `${"e".repeat(64)}.part`), "orphan");
		writeFileSync(join(s.objectsDir, ".tmp-crashed"), "torn");

		const state = {
			...emptyGuestLayerState("alpine"),
			base: liveHash,
			published: publishedHash,
			pending: [withHalfHash],
		};
		const capturingManifest = stored(s, layer([capturing]));
		const freed = collectGuestLayerGarbage(s, [state], [capturingManifest]);
		expect(freed).toBeGreaterThan(0);
		for (const e of [...live.entries, ...published.entries, ...incoming.entries, capturing]) {
			if (e.type === "file") expect(s.has(e.hash)).toBe(true);
		}
		for (const h of [liveHash, publishedHash, withHalfHash, capturingManifest])
			expect(s.has(h)).toBe(true);
		expect(existsSync(join(s.objectsDir, `${halfHash}.part`))).toBe(true);
		if (garbage.type === "file") expect(s.has(garbage.hash)).toBe(false);
		expect(s.has(incomingHash)).toBe(false);
		expect(existsSync(join(s.objectsDir, `${"e".repeat(64)}.part`))).toBe(false);
		expect(existsSync(join(s.objectsDir, ".tmp-crashed"))).toBe(false);

		// A pending manifest still being fetched itself keeps every partial download.
		writeFileSync(join(s.objectsDir, `${"f".repeat(64)}.part`), "unknown");
		collectGuestLayerGarbage(s, [{ ...state, pending: ["9".repeat(64)] }]);
		expect(existsSync(join(s.objectsDir, `${"f".repeat(64)}.part`))).toBe(true);
		expect(s.has(liveHash)).toBe(true);
	});

	describe("with several distros in one store (#945)", () => {
		/** A debian state on disk, and everything collection must keep for it. */
		function debian(s: GuestLayerStore) {
			const one = (name: string) => {
				const entry = file(s, `opt/${name}`, name);
				const manifest = stored(s, { ...layer([entry]), distro: "debian" });
				return { manifest, object: entry.type === "file" ? entry.hash : "" };
			};
			const [base, published, pending, ancestor] = ["base", "published", "pending", "ancestor"].map(
				one,
			) as [
				ReturnType<typeof one>,
				ReturnType<typeof one>,
				ReturnType<typeof one>,
				ReturnType<typeof one>,
			];
			const state = {
				...emptyGuestLayerState("debian"),
				base: base.manifest,
				published: published.manifest,
				pending: [pending.manifest],
				ancestors: [{ manifest: ancestor.manifest, generation: 1 }],
			};
			writeGuestLayerState(s, state);
			const keep = [base, published, pending].flatMap((x) => [x.manifest, x.object]);
			return { state, keep: [...keep, ancestor.manifest] };
		}

		it("keeps what the state file of a distro that did not run names", () => {
			const s = store();
			const { keep } = debian(s);
			const dead = s.putBytes("dead");
			collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")]);
			expect(keep.map((h) => s.has(h))).toEqual(keep.map(() => true));
			expect(s.has(dead)).toBe(false);
		});

		const hash = "a".repeat(64);
		for (const [why, change] of [
			["torn", () => '{"v":1,"distro":"deb'],
			["from a newer version", (x: object) => JSON.stringify({ ...x, v: 2 })],
			["naming a bad base", (x: object) => JSON.stringify({ ...x, base: "zz" })],
			["naming a bad published", (x: object) => JSON.stringify({ ...x, published: 7 })],
			["naming a bad pending", (x: object) => JSON.stringify({ ...x, pending: [hash, "zz"] })],
			["naming a bad ancestor", (x: object) => JSON.stringify({ ...x, ancestors: [{}] })],
			// What recording a transfer leaves of a torn file.
			["held", () => JSON.stringify({ ...emptyGuestLayerState("debian"), held: true })],
		] as const)
			it(`collects nothing when another distro's state file is ${why}`, () => {
				const s = store();
				const { state, keep } = debian(s);
				writeFileSync(join(s.root, "state-debian.json"), change(state));
				const dead = s.putBytes("dead");
				const collect = () => collectGuestLayerGarbage(s, [emptyGuestLayerState("alpine")]);
				expect(collect).toThrow("state-debian.json");
				expect([...keep, dead].every((h) => s.has(h))).toBe(true);
				// Once the file is readable again, collection catches up.
				writeGuestLayerState(s, state);
				collect();
				expect(s.has(dead)).toBe(false);
				expect(keep.every((h) => s.has(h))).toBe(true);
			});
	});
});

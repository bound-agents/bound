import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import {
	type LayerEntry,
	type LayerManifest,
	layerKeepPaths,
	normalizeManifest,
	parseManifest,
	planApply,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import {
	emptyGuestLayerState,
	type GuestLayerRowRef,
	planPublish,
} from "../unkernel/guest-layer/state";
import { GuestLayerStore } from "../unkernel/guest-layer/store";

// Repeated capture, merge and apply across hosts (#904). The guests are an
// in-memory model of overlayfs over one image; planPublish, planApply and the
// manifest code are the real ones. One host can run v0.0.347's merge and apply.
// Symlink rounds exercise manifest resolution, not filesystem link traversal.
// The model omits excluded files, interrupted applies, row deletion and image
// differences; the live/security tests cover those apply boundaries.

const roots: string[] = [];
afterEach(() => {
	for (const p of roots.splice(0)) cleanupTmpDirSync(p);
});
function newStore() {
	const p = mkdtempSync(join(tmpdir(), "layer-rounds-"));
	roots.push(p);
	return new GuestLayerStore(p);
}

const IMAGE = new Map<string, "dir" | "file">([
	["o", "dir"],
	["o/img", "file"],
	["o/other", "file"],
	["o/d", "dir"],
	["o/d/img", "file"],
	["o/d/e", "dir"],
	["o/d/e/img", "file"],
	["o/f", "dir"],
	["o/f/img", "file"],
]);

const above = (path: string) => {
	const parts = path.split("/");
	return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
};
const childOf = (dir: string, path: string) =>
	path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/");

/** An upper entry; `cut` marks a directory overlayfs made opaque (created over a deletion). */
interface Node {
	entry: LayerEntry;
	cut: boolean;
}

class Guest {
	upper = new Map<string, Node>();

	/** Whether the image's copy of `path` shows through the directories above it. */
	private reaches(path: string): boolean {
		return above(path).every((p) => {
			const n = this.upper.get(p);
			return !n || (n.entry.type === "dir" && !n.cut);
		});
	}

	typeAt(path: string): string | null {
		const n = this.upper.get(path);
		if (n) return n.entry.type === "whiteout" ? null : n.entry.type;
		return IMAGE.has(path) && this.reaches(path) ? (IMAGE.get(path) as string) : null;
	}

	list(): string[] {
		return [...new Set([...IMAGE.keys(), ...this.upper.keys()])]
			.filter((p) => this.typeAt(p) !== null)
			.sort();
	}

	remove(path: string): void {
		if (this.typeAt(path) === null) return;
		for (const p of [...this.upper.keys()])
			if (p === path || p.startsWith(`${path}/`)) this.upper.delete(p);
		if (IMAGE.has(path) && this.reaches(path))
			this.upper.set(path, { entry: { path, type: "whiteout" }, cut: false });
	}

	mkdir(path: string, entry?: LayerEntry): void {
		for (const p of above(path)) if (!this.upper.has(p) || this.typeAt(p) === null) this.mkdir(p);
		const old = this.upper.get(path);
		if (this.typeAt(path) !== "dir" && this.typeAt(path) !== null)
			throw new Error(`not a dir: ${path}`);
		const fresh = { path, type: "dir", mode: 0o755, uid: 0, gid: 0, mtime: 1 } as const;
		this.upper.set(path, {
			entry: entry ?? (old?.entry.type === "dir" ? old.entry : fresh),
			cut: old?.cut || old?.entry.type === "whiteout" || false,
		});
	}

	write(path: string, hash: string, mtime: number): void {
		if (this.typeAt(path) === "dir") return;
		if (above(path).some((p) => !["dir", null].includes(this.typeAt(p)))) return;
		this.put({ path, type: "file", mode: 0o644, uid: 0, gid: 0, mtime, size: 1, hash });
	}

	put(entry: LayerEntry): void {
		// As restoreLayerTree: a change of type replaces what is there.
		const now = this.typeAt(entry.path);
		if (now !== null && (now === "dir") !== (entry.type === "dir")) this.remove(entry.path);
		const parent = above(entry.path).at(-1);
		if (parent) this.mkdir(parent);
		if (entry.type === "dir") this.mkdir(entry.path, entry);
		else this.upper.set(entry.path, { entry, cut: false });
	}

	/** What GUEST_LIST_SCRIPT and the tar report, opacity probe included. */
	capture(): LayerManifest {
		const entries = [...this.upper.values()].map(({ entry }): LayerEntry => {
			if (entry.type !== "dir") return entry;
			const { opaque: _, ...rest } = entry;
			const shows = this.list().some((p) => childOf(entry.path, p) && !this.upper.has(p));
			return shows ? rest : { ...rest, opaque: true };
		});
		return normalizeManifest({ v: 1, distro: "alpine", arch: "aarch64", image: "1", entries });
	}

	apply(from: LayerManifest, to: LayerManifest, old: boolean): void {
		const plan = planApply(from, to);
		// v0.0.347 did not protect directories the layer leaves unlisted.
		const listed = new Set(to.entries.filter((e) => e.type !== "whiteout").map((e) => e.path));
		const keep = old ? listed : layerKeepPaths(to);
		const removals = old
			? [
					...plan.removals,
					...from.entries
						.filter((e) => e.type === "dir" && !to.entries.some((t) => t.path === e.path))
						.map((e) => e.path),
				]
			: plan.removals;
		for (const p of [...new Set(removals)].sort().reverse()) this.remove(p);
		for (const e of plan.writes) this.put(e);
		for (const d of plan.opaqueDirs)
			for (const p of this.list()) if (childOf(d, p) && !keep.has(p)) this.remove(p);
	}
}

const entryKey = (e: LayerEntry | undefined) => {
	if (!e) return "";
	const { mtime: _, ...rest } = { mtime: 0, ...e };
	return JSON.stringify(Object.entries(rest).sort());
};
const time = (e: LayerEntry | undefined) => (e && e.type !== "whiteout" ? e.mtime : 0);

/** mergeManifests of v0.0.347: no directory restored, ties to the row. */
function merge347(base: LayerManifest | null, local: LayerManifest, row: LayerManifest) {
	const [b, l, r] = [base, local, row].map(
		(m) => new Map((m?.entries ?? []).map((e) => [e.path, e])),
	) as [Map<string, LayerEntry>, Map<string, LayerEntry>, Map<string, LayerEntry>];
	const out = new Map<string, LayerEntry>();
	for (const path of new Set([...b.keys(), ...l.keys(), ...r.keys()])) {
		const [be, le, re] = [b.get(path), l.get(path), r.get(path)];
		let pick: LayerEntry | undefined;
		if (entryKey(le) === entryKey(re) || entryKey(be) === entryKey(le)) pick = re;
		else if (entryKey(be) === entryKey(re)) pick = le;
		else pick = time(le) > time(re) ? le : re;
		if (pick) out.set(path, pick);
	}
	const entries = [...out.values()].filter((e) =>
		above(e.path).every((p) => (out.get(p)?.type ?? "dir") === "dir"),
	);
	return normalizeManifest({ ...row, entries });
}
const same347 = (a: LayerManifest, b: LayerManifest) =>
	a.entries.length === b.entries.length &&
	a.entries.every((e, i) => entryKey(e) === entryKey(b.entries[i]));

class Cluster {
	row: GuestLayerRowRef | null = null;
	store = newStore();
	hosts: { guest: Guest; base: string | null; generation: number; old: boolean }[];
	publishes = 0;

	constructor(old: boolean[]) {
		this.hosts = old.map((o) => ({ guest: new Guest(), base: null, generation: 0, old: o }));
	}

	load(hash: string | null): LayerManifest | null {
		return hash ? parseManifest(this.store.readText(hash)) : null;
	}

	private plan(i: number) {
		const h = this.hosts[i] as Cluster["hosts"][number];
		const local = h.guest.capture();
		if (!h.old) {
			const state = {
				...emptyGuestLayerState("alpine"),
				base: h.base,
				baseGeneration: h.generation,
			};
			return { local, ...planPublish({ store: this.store, state, local, row: this.row }) };
		}
		const base = this.load(h.base);
		const merged = !!this.row && this.row.manifest !== h.base;
		const row = this.load(this.row?.manifest ?? null);
		const manifest = merged && row ? merge347(base, local, row) : local;
		const same = row ? same347(manifest, row) : false;
		return {
			local,
			merged,
			manifest: same ? null : manifest,
			manifestHash: same ? null : this.store.putBytes(serializeManifest(manifest)),
			generation: Math.max(this.row?.generation ?? 0, h.generation) + (same ? 0 : 1),
		};
	}

	private publish(plan: { manifestHash: string | null; generation: number }): void {
		if (!plan.manifestHash) return;
		this.row = { manifest: plan.manifestHash, generation: plan.generation };
		this.publishes++;
		// Every published manifest is one a peer accepts.
		this.load(plan.manifestHash);
	}

	/** GuestLayerSync.onStop. */
	stop(i: number): void {
		const h = this.hosts[i] as Cluster["hosts"][number];
		const plan = this.plan(i);
		this.publish(plan);
		if (plan.manifestHash && !plan.merged) {
			h.base = plan.manifestHash;
			h.generation = plan.generation;
		}
	}

	/** GuestLayerSync.beforeCommand. */
	start(i: number): void {
		const h = this.hosts[i] as Cluster["hosts"][number];
		if (!this.row || this.row.manifest === h.base) return;
		const row = this.row;
		const plan = this.plan(i);
		h.guest.apply(plan.local, plan.manifest ?? (this.load(row.manifest) as LayerManifest), h.old);
		h.base = plan.manifestHash ?? row.manifest;
		h.generation = plan.generation;
		this.publish(plan);
	}

	/** Rounds of start and stop on every host until one publishes nothing; the count, or null. */
	settle(max = 10): number | null {
		for (let round = 1; round <= max; round++) {
			const before = this.publishes;
			for (let i = 0; i < this.hosts.length; i++) {
				this.start(i);
				this.stop(i);
			}
			if (this.publishes === before) return round;
		}
		return null;
	}

	guest(i: number): Guest {
		return this.hosts[i]?.guest as Guest;
	}
}

/** The first local link a refused merge names, or null when `step` was not refused. */
function blocked(step: () => void): string | null {
	try {
		step();
		return null;
	} catch (error) {
		const links = (error as { localLinks?: string[] }).localLinks;
		if (!links?.[0]) throw error;
		return links[0];
	}
}

const N = "b".repeat(64);

for (const [name, old] of [
	["both current", [false, false]],
	["the deleting host on v0.0.347", [true, false]],
	["the adding host on v0.0.347", [false, true]],
] as [string, boolean[]][])
	describe(`repeated capture, merge and apply settle (${name})`, () => {
		it("after a recreated directory meets a file added beneath it", () => {
			for (const first of [0, 1]) {
				const c = new Cluster(old);
				c.guest(1).remove("o/other");
				c.guest(1).write("o/d/x", N, 5);
				c.stop(1);
				expect(c.settle()).not.toBeNull();
				expect(c.guest(0).typeAt("o/other")).toBeNull();
				c.guest(0).remove("o");
				c.guest(0).mkdir("o");
				c.guest(1).write("o/d/n", N, 9);
				c.stop(first);
				c.stop(1 - first);
				expect(c.settle()).not.toBeNull();
				const total = c.publishes;
				expect(c.settle()).toBe(1);
				expect(c.publishes).toBe(total);
				expect(c.guest(0).list()).toEqual(c.guest(1).list());
				expect(c.guest(0).typeAt("o/other")).toBeNull();
				// v0.0.347's own merge can still lose the new file (#904).
				if (!old.includes(true)) expect(c.guest(0).list()).toEqual(["o", "o/d", "o/d/n"]);
			}
		});

		it("after a deleted image directory meets a file added beneath it", () => {
			for (const first of [0, 1])
				for (const listed of [false, true]) {
					const c = new Cluster(old);
					if (listed) {
						c.guest(1).write("o/x", N, 5);
						c.stop(1);
						expect(c.settle()).not.toBeNull();
					}
					c.guest(0).remove("o");
					c.guest(1).write("o/n", N, 9);
					c.stop(first);
					c.stop(1 - first);
					expect(c.settle()).not.toBeNull();
					expect(c.guest(0).list()).toEqual(c.guest(1).list());
					if (!old.includes(true)) expect(c.guest(0).list()).toEqual(["o", "o/n"]);
				}
		});
	});

describe("repeated capture, merge and apply with generated changes", () => {
	it("settles on one view with nothing left to publish, on two or three current hosts", () => {
		const op = fc.record({
			host: fc.nat(2),
			kind: fc.constantFrom("write", "remove", "recreate", "stop", "start"),
			path: fc.constantFrom("o", "o/d", "o/d/e", "o/f", "o/other", "o/d/img", "o/d/n", "o/n"),
			hash: fc.constantFrom("c".repeat(64), "d".repeat(64)),
		});
		fc.assert(
			fc.property(fc.integer({ min: 2, max: 3 }), fc.array(op, { maxLength: 14 }), (n, ops) => {
				const c = new Cluster(Array(n).fill(false));
				let clock = 10;
				for (const { host, kind, path, hash } of ops) {
					const i = host % n;
					const g = c.guest(i);
					clock++;
					if (kind === "stop") c.stop(i);
					else if (kind === "start") c.start(i);
					else if (kind === "write")
						g.write(g.typeAt(path) === "dir" ? `${path}/w` : path, hash, clock);
					else if (g.typeAt(path) !== null) {
						g.remove(path);
						if (kind === "recreate") g.mkdir(path);
					}
				}
				for (let i = 0; i < n; i++) c.stop(i);
				expect(c.settle()).not.toBeNull();
				for (let i = 1; i < n; i++) expect(c.guest(i).list()).toEqual(c.guest(0).list());
			}),
			{ numRuns: 300, seed: 904, includeErrorInReport: true },
		);
	});
	it("generated symlink edits across three hosts settle without endless publication (#910)", () => {
		const edit = fc.record({
			host: fc.nat(2),
			path: fc.constantFrom("a", "b", "c", "d/link"),
			target: fc.constantFrom("a", "b", "c", "d/link", "b/.ssh", "/root", "../a", "safe"),
			sync: fc.boolean(),
		});
		fc.assert(
			fc.property(fc.array(edit, { maxLength: 12 }), (edits) => {
				const c = new Cluster([false, false, false]);
				for (const { host, path, target, sync } of edits) {
					const g = c.guest(host);
					const previous = new Map(g.upper);
					g.put({ path, target, type: "symlink", uid: 0, gid: 0, mtime: 10 });
					try {
						parseManifest(serializeManifest(g.capture()));
					} catch {
						g.upper = previous;
					}
					if (sync) {
						blocked(() => c.stop(host));
						blocked(() => c.start(host));
					}
				}
				// A refused merge publishes and applies nothing, so the cluster is quiet at
				// once; changing one link the refusal names, on that host, always ends it.
				const quiet = () => {
					let refused: { host: number; path: string } | null = null;
					for (let round = 0; round < 10; round++) {
						const before = c.publishes;
						refused = null;
						for (let i = 0; i < 3; i++) {
							const held = c.guest(i).capture();
							const path = blocked(() => c.start(i)) ?? blocked(() => c.stop(i));
							if (!path) continue;
							refused ??= { host: i, path };
							expect(c.guest(i).capture()).toEqual(held);
						}
						if (c.publishes === before) return refused;
					}
					throw new Error("endless publication");
				};
				for (let i = 0; i < 3; i++) blocked(() => c.stop(i));
				let fixes = 0;
				for (let at = quiet(); at; at = quiet()) {
					expect(++fixes).toBeLessThan(13);
					c.guest(at.host).remove(at.path);
				}
				const settled = c.publishes;
				expect(c.settle()).toBe(1);
				expect(c.publishes).toBe(settled);
				for (let i = 1; i < 3; i++) expect(c.guest(i).capture()).toEqual(c.guest(0).capture());
			}),
			{ numRuns: 300, seed: 910, includeErrorInReport: true },
		);
	});
});

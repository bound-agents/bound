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
import fc from "fast-check";
import { applyToGuest, type GuestRunner } from "../unkernel/guest-layer/guest";
import {
	type LayerEntry,
	type LayerManifest,
	manifestStructureError,
	mergeManifests,
	normalizeManifest,
	parseManifest,
	planApply,
	serializeManifest,
} from "../unkernel/guest-layer/manifest";
import { emptyGuestLayerState, planPublish } from "../unkernel/guest-layer/state";
import { GUEST_LAYER_MANIFEST_MAX_BYTES, GuestLayerStore } from "../unkernel/guest-layer/store";
import { restoreLayerTree } from "../unkernel/guest-layer/tree";

const own = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, mtime: 10 };
const dir = (path: string, opaque = true): LayerEntry => ({
	path,
	type: "dir",
	mode: 0o750,
	...own,
	...(opaque ? { opaque: true } : {}),
});
const file = (path: string, hash = "a".repeat(64), mtime = 20): LayerEntry => ({
	path,
	type: "file",
	mode: 0o640,
	...own,
	mtime,
	hash,
	size: 1,
});
const manifest = (entries: LayerEntry[]): LayerManifest => ({
	v: 1,
	distro: "alpine",
	arch: "aarch64",
	image: "1",
	entries,
});
const roots: string[] = [];
function tmp() {
	const p = mkdtempSync(join(tmpdir(), "layer-merge-"));
	roots.push(p);
	return p;
}
afterEach(() => {
	for (const p of roots.splice(0)) cleanupTmpDirSync(p);
});
const runner: GuestRunner = async (argv) => {
	const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(p.stdout).text(),
		new Response(p.stderr).text(),
		p.exited,
	]);
	return { stdout, stderr, exitCode };
};
const wh = (path: string): LayerEntry => ({ path, type: "whiteout" });
const bothOrders = (a: LayerManifest, b: LayerManifest): [LayerManifest, LayerManifest][] => [
	[a, b],
	[b, a],
];

function scenario(depth: number, opaque: boolean, hash?: string) {
	const dirs = Array.from({ length: depth + 1 }, (_, i) =>
		dir(["o", ...Array(i).fill("d")].join("/"), opaque),
	);
	const parent = dirs.at(-1)?.path as string;
	const base = manifest([...dirs, file(`${parent}/x`)]);
	const deleted = manifest([dirs[0] as LayerEntry]);
	const added = manifest([...base.entries, file(`${parent}/n`, hash)]);
	return { base, deleted, added, dirs, parent };
}

describe("symlink merge safety (#910)", () => {
	const link = (path: string, target: string): LayerEntry => ({
		path,
		target,
		type: "symlink",
		...own,
	});
	const at = (e: LayerEntry, mtime: number) => ({ ...e, mtime }) as LayerEntry;
	const refusal = (base: LayerManifest | null, l: LayerManifest, r: LayerManifest) => {
		try {
			mergeManifests(base, l, r);
		} catch (error) {
			return error as Error & { links: string[] };
		}
		return null;
	};
	/** What the host holding `local` does about the peer's row: the refusal, or null. */
	const planned = (base: LayerManifest, local: LayerManifest, remote: LayerManifest) => {
		const store = new GuestLayerStore(tmp());
		const state = {
			...emptyGuestLayerState("alpine"),
			base: store.putBytes(serializeManifest(base)),
		};
		const row = { manifest: store.putBytes(serializeManifest(remote)), generation: 2 };
		const before = readdirSync(store.objectsDir, { recursive: true }).length;
		try {
			return { plan: planPublish({ siteId: "local", store, state, local, row }), error: null };
		} catch (error) {
			expect(readdirSync(store.objectsDir, { recursive: true })).toHaveLength(before);
			return { plan: null, error: error as Error & { localLinks: string[] } };
		}
	};

	// Each side alone is safe. `mine` is the link the first host has to change.
	for (const [name, left, right, mine, theirs] of [
		["excluded chain", [link("a", "b/.ssh")], [link("b", "root")], "a", "b"],
		["cycle", [link("a", "b")], [link("b", "a")], "a", "b"],
		[
			"directory components",
			[link("a", "d/b/.ssh"), dir("d", false)],
			[dir("d", false), link("d/b", "/root")],
			"a",
			"d/b",
		],
		[
			"distro image shell",
			[link("bin/sh", "zsh")],
			[link("bin/zsh", "sh"), file("opt/x")],
			"bin/sh",
			"bin/zsh",
		],
		[
			"alternatives",
			[link("etc/alternatives/editor", "/usr/bin/vi")],
			[link("usr/bin/vi", "/etc/alternatives/editor")],
			"etc/alternatives/editor",
			"usr/bin/vi",
		],
		[
			"file replaced by a winning link",
			[file("opt/a"), link("opt/b", "a")],
			[at(link("opt/a", "b"), 30)],
			"opt/b",
			"opt/a",
		],
		[
			"protected holder, excluded",
			[link("root/.l", "/z/.ssh")],
			[link("z", "root")],
			"root/.l",
			"z",
		],
		[
			"protected holder, cycle",
			[link("root/.l", "/usr/x")],
			[link("usr/x", "/root/.l")],
			"root/.l",
			"usr/x",
		],
	] as [string, LayerEntry[], LayerEntry[], string, string][])
		it(`refuses an unsafe combination on both hosts and names the local link to change: ${name}`, () => {
			const base = manifest([]);
			const a = parseManifest(serializeManifest(manifest(left)));
			const b = parseManifest(serializeManifest(manifest(right)));
			const refused = refusal(base, a, b);
			expect(refused?.message).toContain("cannot be shared safely");
			expect(refused?.links).toEqual([mine, theirs].sort());
			expect(refusal(base, b, a)?.message).toBe(refused?.message as string);
			for (const [local, remote, path] of [
				[a, b, mine],
				[b, a, theirs],
			] as const) {
				const { error } = planned(base, local, remote);
				expect(error?.localLinks).toEqual([path]);
				expect(error?.message).toContain(`/${path}`);
				// The documented way out: change that one link, and both layers combine
				// without the host losing anything it holds.
				const fixed = manifest(
					local.entries.map((e) => (e.path === path ? at(link(path, "/usr/bin/safe"), 40) : e)),
				);
				const after = planned(base, fixed, remote);
				expect(after.error).toBeNull();
				const to = after.plan?.manifest as LayerManifest;
				expect(manifestStructureError(to, fixed)).toBeNull();
				expect(planApply(fixed, to).unrestorable).toEqual([]);
			}
		});

	it("names only a bounded number of links, and only local ones", () => {
		const many = manifest(Array.from({ length: 2000 }, (_, i) => link(`l/${i}`, "/b/.ssh")));
		const { error } = planned(manifest([]), many, manifest([link("b", "root")]));
		expect(error?.localLinks).toHaveLength(2000);
		expect(error?.message).toContain("and 1990 more");
		expect(error?.message.length).toBeLessThan(2500);
	});

	it("checks a large unsafe merge in one pass over the entries", () => {
		// Counted, not timed: the old removal loop re-read every entry per candidate.
		let reads = 0;
		const counted = (path: string, target: string) => {
			const e = link(path, target);
			Object.defineProperty(e, "target", {
				enumerable: true,
				get: () => {
					reads++;
					return target;
				},
			});
			return e;
		};
		const n = 60;
		const a = manifest(Array.from({ length: n }, (_, i) => counted(`a${i}`, `b${i}`)));
		const b = manifest(Array.from({ length: n }, (_, i) => counted(`b${i}`, `a${i}`)));
		refusal(null, a, b);
		expect(reads).toBeLessThan(2 * n * 20);
	});

	it("names a protected link the guest holds when the shared layer deleted it but needs it gone", () => {
		const held = manifest([link("root/.l", "/usr/x")]);
		const shared = manifest([link("usr/x", "/root/.l")]);
		const error = manifestStructureError(shared, held);
		expect(error).toContain("does not resolve");
		expect(error).toContain("delete /root/.l in this guest");
		expect(manifestStructureError(shared, manifest([]))).toBeNull();
	});
	// `base` is the row only when this guest held all of it; a merge published at
	// stop leaves `base` behind, and the guest may lack the other host's entries.
	for (const [name, own, applying] of [
		["received from another host", { base: false, published: false }, false],
		["merged and published here", { base: false, published: true }, false],
		["captured here, with an apply pending", { base: true, published: true }, true],
	] as const)
		it(`refuses an invalid legacy row ${name}`, () => {
			const store = new GuestLayerStore(tmp());
			const hash = store.putBytes(
				serializeManifest(manifest([link("a", "b/.ssh"), link("b", "root")])),
			);
			const state = {
				...emptyGuestLayerState("alpine"),
				base: own.base ? hash : store.putBytes(serializeManifest(manifest([]))),
				published: own.published ? hash : null,
				applying: applying ? { paths: ["a"], startedAt: 1, endedAt: null } : null,
			};
			expect(() =>
				planPublish({
					siteId: "local",
					store,
					state,
					local: manifest([]),
					row: { manifest: hash, generation: 1 },
				}),
			).toThrow("boundctl guest-layer remove alpine --yes");
		});

	it("lets the publisher of an invalid capture replace it once the link is fixed", () => {
		const store = new GuestLayerStore(tmp());
		const bad = manifest([link("etc/off", "/dev/null"), file("opt/x")]);
		const hash = store.putBytes(serializeManifest(bad));
		const state = {
			...emptyGuestLayerState("alpine"),
			base: hash,
			baseGeneration: 3,
			published: hash,
		};
		const row = { manifest: hash, generation: 4 };
		// Still unsafe: refused, naming the link to change.
		expect(() => planPublish({ siteId: "local", store, state, local: bad, row })).toThrow(
			"/etc/off",
		);
		const fixed = manifest([link("etc/off", "/opt/x"), file("opt/x")]);
		const plan = planPublish({ siteId: "local", store, state, local: fixed, row });
		const published = { ...fixed, seen: expect.any(Object) };
		expect(plan).toMatchObject({ generation: 5, merged: false, conflicts: [], unsure: [] });
		expect(plan.manifest).toEqual(published);
		expect(parseManifest(store.readText(plan.manifestHash as string))).toEqual(published);
	});

	it("validates even an unmerged capture before storing it for publication", () => {
		const store = new GuestLayerStore(tmp());
		expect(() =>
			planPublish({
				siteId: "local",
				store,
				state: emptyGuestLayerState("alpine"),
				local: manifest([link("a", "/root/.ssh")]),
				row: null,
			}),
		).toThrow("excluded");
	});
	it("refuses a parser-valid manifest too large for any peer to load before storing it", () => {
		const store = new GuestLayerStore(tmp());
		const oversized = { ...manifest([]), image: "x".repeat(GUEST_LAYER_MANIFEST_MAX_BYTES) };
		expect(() =>
			planPublish({
				siteId: "local",
				store,
				state: emptyGuestLayerState("alpine"),
				local: oversized,
				row: null,
			}),
		).toThrow("manifest byte limit");
		expect(readdirSync(store.objectsDir)).toEqual([]);
	});
	it("generated symlink graphs merge to a parseable fixed point or are refused, the same for both hosts", () => {
		const graph = fc.uniqueArray(
			fc.record({
				path: fc.constantFrom("a", "b", "c", "d/link"),
				target: fc.constantFrom("a", "b", "c", "d/link", "b/.ssh", "/root", "../a", "safe"),
			}),
			{ selector: (e) => e.path, maxLength: 4 },
		);
		fc.assert(
			fc.property(graph, graph, (x, y) => {
				const valid = (items: { path: string; target: string }[]) => {
					const entries = items.map((e) => link(e.path, e.target));
					try {
						return parseManifest(serializeManifest(manifest(entries)));
					} catch {
						return manifest([]);
					}
				};
				const a = valid(x),
					b = valid(y),
					base = manifest([]);
				const refused = refusal(base, a, b);
				if (refused) {
					expect(refused.message).toContain("cannot be shared safely");
					expect(refusal(base, b, a)?.message).toBe(refused.message);
					// Each host always has a link of its own to change.
					for (const [l, r] of bothOrders(a, b))
						expect(planned(base, l, r).error?.localLinks.length).toBeGreaterThan(0);
					return;
				}
				const result = mergeManifests(base, a, b);
				// Nothing either host holds is dropped.
				expect(result.manifest.entries.map((e) => e.path)).toEqual(
					[...new Set([...a.entries, ...b.entries].map((e) => e.path))].sort(),
				);
				expect(parseManifest(serializeManifest(result.manifest))).toEqual(result.manifest);
				expect(mergeManifests(base, b, a)).toEqual(result);
				// A publisher's own source is its base, not the empty pre-publish
				// state: receiving the resolved row acknowledges its deletions.
				for (const source of [a, b])
					expect(mergeManifests(source, source, result.manifest).manifest).toEqual(result.manifest);
			}),
			{ numRuns: 500, seed: 910 },
		);
	});
});

describe("a deleted shared layer with whiteouts beneath an opaque directory (#904)", () => {
	const bare = [dir("o"), dir("o/d"), file("o/d/n")];
	const hidden = [...bare, wh("o/img"), wh("o/d/img")];

	for (const record of ["base", "published"] as const)
		for (const [name, recorded, captured] of [
			["only the record has them", hidden, bare],
			["only the capture has them", bare, hidden],
		] as const)
			it(`publishes only a real change (${record}; ${name})`, () => {
				const store = new GuestLayerStore(tmp());
				const held = normalizeManifest(manifest([...recorded]));
				const state = {
					...emptyGuestLayerState("alpine"),
					[record]: store.putBytes(serializeManifest(held)),
					baseGeneration: 4,
				};
				const plan = (entries: LayerEntry[]) =>
					planPublish({
						siteId: "local",
						store,
						state,
						local: normalizeManifest(manifest(entries)),
						row: null,
					});

				expect(plan([...captured])).toMatchObject({ manifestHash: null, generation: 4 });

				const changed = plan([...captured, file("o/d/new")]);
				expect(changed.manifestHash).not.toBeNull();
				expect(changed.generation).toBe(5);
				expect(changed.manifest?.entries.map((e) => e.path)).toContain("o/d/new");
			});
});

describe("directory deletion versus a concurrent addition (#904)", () => {
	for (const opaque of [true, false])
		for (const depth of [1, 3]) {
			it(`restores ancestry, not deleted siblings (opaque=${opaque}, depth=${depth}), in either order`, () => {
				const { base, deleted, added, dirs, parent } = scenario(depth, opaque);
				const a = mergeManifests(base, deleted, added);
				const b = mergeManifests(base, added, deleted);
				expect(a.manifest.entries).toEqual(
					normalizeManifest(manifest([...dirs, file(`${parent}/n`)])).entries,
				);
				expect(a.conflicts).toEqual(
					dirs
						.slice(1)
						.map((e) => e.path)
						.sort(),
				);
				expect(serializeManifest(a.manifest)).toBe(serializeManifest(b.manifest));
				expect(a.conflicts).toEqual(b.conflicts);
				expect(mergeManifests(base, a.manifest, added).manifest).toEqual(a.manifest);
			});
		}

	for (const kind of ["file", "symlink"] as const) {
		it(`keeps a winning ${kind} replacement and reports the dropped addition in both orders`, () => {
			const { base, deleted, added } = scenario(1, true);
			const replacement: LayerEntry =
				kind === "file" ? file("o/d") : { path: "o/d", type: kind, ...own, target: "elsewhere" };
			const replaced = manifest([...deleted.entries, replacement]);
			for (const [l, r] of [
				[replaced, added],
				[added, replaced],
			]) {
				const merged = mergeManifests(base, l as LayerManifest, r as LayerManifest);
				expect(merged.manifest.entries).toEqual([dir("o"), replacement]);
				expect(merged.conflicts).toContain("o/d/n");
				expect(manifestStructureError(merged.manifest)).toBeNull();
			}
		});
	}

	for (const listed of [true, false])
		it(`keeps a file added beneath an image directory another host deletes (base lists it: ${listed})`, () => {
			const o = dir("o", false);
			const base = manifest(listed ? [o, file("o/x")] : []);
			const deleted = manifest([wh("o")]);
			const added = manifest([...(listed ? base.entries : [o]), file("o/n"), wh("o/gone")]);
			for (const [l, r] of bothOrders(deleted, added)) {
				const merged = mergeManifests(base, l, r);
				expect(merged.manifest.entries).toEqual([o, wh("o/gone"), file("o/n")]);
				expect(merged.conflicts).toContain("o");
				expect(mergeManifests(base, deleted, merged.manifest).manifest).toEqual(merged.manifest);
			}
		});

	it("keeps a changed file, but not unchanged ones, beneath a nested image directory another host deletes", () => {
		const dirs = [dir("o", false), dir("o/d", false)];
		const base = manifest([...dirs, file("o/d/x"), file("o/d/y")]);
		const changed = file("o/d/x", "b".repeat(64), 30);
		const edited = manifest([...dirs, changed, file("o/d/y")]);
		for (const [l, r] of bothOrders(manifest([wh("o")]), edited))
			expect(mergeManifests(base, l, r).manifest.entries).toEqual([...dirs, changed]);
	});

	it("lets the deletion of an image directory win when the other host added no file", () => {
		const base = manifest([dir("o", false), file("o/x")]);
		const nested = [dir("o", false), dir("o/d", false), wh("o/d/gone")];
		for (const [from, other] of [
			[base, manifest([...base.entries, wh("o/gone")])],
			[manifest([]), manifest(nested)],
		] as const)
			for (const [l, r] of bothOrders(manifest([wh("o")]), other))
				expect(mergeManifests(from, l, r).manifest.entries).toEqual([wh("o")]);
	});

	it("keeps recorded image deletions beneath every directory whose opacity it clears", () => {
		const dirs = [dir("o", false), dir("o/d", false)];
		for (const gone of ["o/other", "o/e/deep/other", "o/d/other"]) {
			const base = manifest([...dirs, wh(gone)]);
			const added = manifest([...base.entries, file("o/d/n")]);
			for (const [l, r] of bothOrders(manifest([dir("o")]), added)) {
				const merged = mergeManifests(base, l, r).manifest;
				expect(merged.entries).toContainEqual(wh(gone));
				expect(merged.entries).toContainEqual(dir("o", false));
				expect(merged.entries).toContainEqual(file("o/d/n"));
			}
		}
	});

	it("does not restore an image deletion above an entry that survives", () => {
		const base = manifest([dir("o", false), dir("o/d", false), wh("o/d/img")]);
		const row = manifest([dir("o"), file("o/d/img/x")]);
		for (const [l, r] of bothOrders(base, row)) {
			const merged = mergeManifests(base, l, r).manifest;
			expect(parseManifest(serializeManifest(merged))).toEqual(merged);
			expect(merged.entries).toContainEqual(file("o/d/img/x"));
			expect(merged.entries).not.toContainEqual(wh("o/d/img"));
		}
	});

	it("does not restore deleted directories for whiteouts alone or for an uncontested uninstall", () => {
		const { base, deleted } = scenario(1, true);
		const whiteout = manifest([dir("o"), dir("o/d"), { path: "o/d/x", type: "whiteout" }]);
		expect(mergeManifests(base, deleted, whiteout).manifest.entries).toEqual([dir("o")]);
		expect(mergeManifests(base, deleted, base).manifest).toEqual(deleted);
		expect(mergeManifests(base, base, deleted).manifest).toEqual(deleted);
		expect(planApply(base, manifest([])).removals).toContain("o/d");
	});

	it("uses source directory metadata and clears wrong opaque flags above a restored non-opaque directory", () => {
		const { base, deleted, added } = scenario(1, true);
		const changed = manifest(
			added.entries.map((e) =>
				e.path === "o/d" ? { ...dir("o/d", false), mode: 0o711, mtime: 30 } : e,
			),
		);
		const result = mergeManifests(base, deleted, changed).manifest;
		expect(result.entries.find((e) => e.path === "o/d")).toMatchObject({ mode: 0o711, mtime: 30 });
		expect(result.entries.find((e) => e.path === "o")).not.toHaveProperty("opaque");
	});

	it("restores the surviving side's directory time even when the base has a later time", () => {
		const { base, deleted, added } = scenario(1, true);
		const timedBase = manifest(
			base.entries.map((e) => (e.path === "o/d" ? { ...e, mtime: 100 } : e)),
		);
		const result = mergeManifests(timedBase, deleted, added).manifest;
		expect(result.entries.find((e) => e.path === "o/d")).toEqual(dir("o/d"));
	});

	it("leaves directories absent from all inputs to the image and orders differing image headers consistently", () => {
		const l = manifest([file("opt/image-dir/a")]);
		const r = { ...manifest([file("opt/image-dir/b")]), image: "2" };
		const result = mergeManifests(null, l, r).manifest;
		expect(result.entries.map((e) => e.path)).toEqual(["opt/image-dir/a", "opt/image-dir/b"]);
		expect(result.image).toBe("2");
		expect(serializeManifest(result)).toBe(serializeManifest(mergeManifests(null, r, l).manifest));
	});

	it("breaks equal-time content conflicts independently of local/remote order, including equal content at different times", () => {
		for (const pair of [
			[file("o/n", "a".repeat(64)), file("o/n", "b".repeat(64))],
			[file("o/n", undefined, 20), file("o/n", undefined, 30)],
		]) {
			const l = manifest([dir("o"), pair[0] as LayerEntry]);
			const r = manifest([dir("o"), pair[1] as LayerEntry]);
			expect(serializeManifest(mergeManifests(null, l, r).manifest)).toBe(
				serializeManifest(mergeManifests(null, r, l).manifest),
			);
		}
	});

	it("keeps surviving whiteouts below a restored directory after an opaque recreation", () => {
		const base = manifest([
			dir("o", false),
			dir("o/d", false),
			{ path: "o/d/img", type: "whiteout" },
		]);
		const deleted = manifest([dir("o")]);
		const added = manifest([...base.entries, file("o/d/n")]);
		for (const [l, r] of [
			[deleted, added],
			[added, deleted],
		]) {
			const merged = mergeManifests(base, l as LayerManifest, r as LayerManifest).manifest;
			expect(merged.entries).toContainEqual({ path: "o/d/img", type: "whiteout" });
			expect(merged.entries.find((e) => e.path === "o/d")).toEqual(dir("o/d", false));
		}
	});

	it("generated whiteouts, type changes, ties, mixed opacity, siblings and third-host merges converge", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 6 }),
				fc.boolean(),
				fc.constantFrom("missing", "file", "symlink", "whiteout"),
				fc.integer({ min: 0, max: 2 }),
				// Levels above the restored directory that hold a recorded image deletion.
				fc.uniqueArray(fc.integer({ min: 0, max: 5 }), { maxLength: 4 }),
				fc.boolean(),
				(depth, opaque, kind, time, levels, deepSibling) => {
					const parent = ["o", ...Array(depth).fill("d")].join("/");
					const dirs = Array.from({ length: depth + 1 }, (_, i) =>
						dir(["o", ...Array(i).fill("d")].join("/"), i % 2 === 0 && opaque),
					);
					const whiteout: LayerEntry = { path: `${parent}/img`, type: "whiteout" };
					const higher = levels
						.filter((i) => i < depth)
						.map((i) => wh(`${dirs[i]?.path}/${deepSibling ? "e/other" : "other"}`));
					const base = normalizeManifest(
						manifest([...dirs, whiteout, ...higher, file(`${parent}/x`)]),
					);
					const replacement: LayerEntry[] =
						kind === "missing"
							? []
							: [
									kind === "file"
										? file("o/d", undefined, time)
										: kind === "symlink"
											? { path: "o/d", type: "symlink", ...own, mtime: time, target: "elsewhere" }
											: { path: "o/d", type: "whiteout" },
								];
					const a = manifest([dir("o"), ...replacement, file("o/tie", "a".repeat(64), time)]);
					const b = normalizeManifest(
						manifest([
							...base.entries,
							file(`${parent}/n`, "b".repeat(64), time),
							file("o/sibling/b", undefined, time),
							file("o/tie", "b".repeat(64), time),
						]),
					);
					const c = normalizeManifest(
						manifest([...base.entries, file("o/third/c", undefined, time)]),
					);
					const merge = (l: LayerManifest, r: LayerManifest) => mergeManifests(base, l, r).manifest;
					const ab = merge(a, b);
					const result = merge(ab, c);
					expect(serializeManifest(ab)).toBe(serializeManifest(merge(b, a)));
					expect(serializeManifest(result)).toBe(serializeManifest(merge(merge(a, c), b)));
					expect(serializeManifest(result)).toBe(serializeManifest(merge(c, ab)));
					for (const m of [ab, merge(a, c), merge(b, c), result])
						expect(parseManifest(serializeManifest(m))).toEqual(m);
					// No recorded image deletion is lost unless the merged layer still hides it.
					const hides = new Set(
						result.entries.filter((e) => e.type !== "dir" || e.opaque).map((e) => e.path),
					);
					for (const e of [whiteout, ...higher]) {
						const parts = e.path.split("/");
						if (parts.some((_, i) => i > 0 && hides.has(parts.slice(0, i).join("/")))) continue;
						expect(result.entries).toContainEqual(e);
					}
					expect(result.entries.find((e) => e.path === "o/tie")).toEqual(
						file("o/tie", "b".repeat(64), time),
					);
					expect(result.entries.some((e) => e.path === `${parent}/x`)).toBe(false);
					if (kind === "missing" || kind === "whiteout") {
						expect(result.entries).toContainEqual(whiteout);
						expect(result.entries.some((e) => e.path === `${parent}/n`)).toBe(true);
					} else expect(result.entries.some((e) => e.path === `${parent}/n`)).toBe(false);
					const byPath = new Map(result.entries.map((e) => [e.path, e]));
					for (const e of result.entries) {
						if (e.type === "whiteout") continue;
						const parts = e.path.split("/");
						for (let i = 1; i < parts.length; i++) {
							const p = parts.slice(0, i).join("/");
							// Parents absent from all inputs are implicit image directories.
							if ([base, a, b, c].some((m) => m.entries.some((x) => x.path === p)))
								expect(byPath.get(p)?.type).toBe("dir");
						}
					}
					// Legacy v0.0.347 orphan manifests must replace non-directory implicit parents.
					const legacy = manifest([dir("o"), file(`${parent}/n`)]);
					const previous = manifest([dir("o", false), file("o/d")]);
					expect(planApply(previous, legacy).removals).toContain("o/d");
				},
			),
			{ numRuns: 300, seed: 904, includeErrorInReport: true },
		);
	});

	it("has directory closure and a canonical fixed point for generated nested delete/add merges", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 12 }),
				fc.boolean(),
				fc.integer({ min: 1, max: 500 }),
				(depth, opaque, mtime) => {
					const { base, deleted, added } = scenario(depth, opaque);
					const remote = manifest(
						added.entries.map((e) => (e.type === "whiteout" ? e : { ...e, mtime })),
					);
					const merged = mergeManifests(base, deleted, remote).manifest;
					const byPath = new Map(merged.entries.map((e) => [e.path, e]));
					for (const e of merged.entries) {
						const parts = e.path.split("/");
						for (let i = 1; i < parts.length; i++)
							expect(byPath.get(parts.slice(0, i).join("/"))?.type).toBe("dir");
					}
					expect(serializeManifest(merged)).toBe(
						serializeManifest(mergeManifests(base, remote, deleted).manifest),
					);
					expect(parseManifest(serializeManifest(merged))).toEqual(merged);
					expect(mergeManifests(base, merged, remote).manifest).toEqual(merged);
				},
			),
			{ numRuns: 100 },
		);
	});
});

for (const guest of [false, true])
	describe.skipIf(guest && process.platform === "win32")(
		`${guest ? "guest script" : "host restore"} apply (#904)`,
		() => {
			it("applies surviving image whiteouts but cannot enumerate deletions hidden only by opacity", async () => {
				const root = tmp();
				const dest = join(root, "dest");
				const staging = join(root, "staging");
				mkdirSync(join(dest, "o/d"), { recursive: true });
				mkdirSync(staging);
				writeFileSync(join(dest, "o/d/img"), "image");
				writeFileSync(join(dest, "o/other-image"), "unlisted image path");
				const store = new GuestLayerStore(join(root, "store"));
				const base = manifest([
					dir("o", false),
					dir("o/d", false),
					{ path: "o/d/img", type: "whiteout" },
				]);
				const deleted = manifest([dir("o")]);
				const added = manifest([...base.entries, file("o/d/n", store.putBytes("n"))]);
				const to = mergeManifests(base, deleted, added).manifest;
				if (guest)
					await applyToGuest({
						runner,
						store,
						manifest: to,
						paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
						expect: to,
					});
				else restoreLayerTree({ store, manifest: to, dest, expect: to });
				expect(existsSync(join(dest, "o/d/img"))).toBe(false);
				expect(readFileSync(join(dest, "o/d/n"), "utf8")).toBe("n");
				// Documented limit: the manifest has no inventory of image files hidden by o's opacity.
				expect(readFileSync(join(dest, "o/other-image"), "utf8")).toBe("unlisted image path");
			});

			it("replaces a file at an implicit legacy parent before applying its child", async () => {
				const root = tmp();
				const dest = join(root, "dest");
				const staging = join(root, "staging");
				mkdirSync(join(dest, "o"), { recursive: true });
				mkdirSync(staging);
				writeFileSync(join(dest, "o/d"), "f");
				const store = new GuestLayerStore(join(root, "store"));
				const from = manifest([dir("o", false), file("o/d", store.putBytes("f"))]);
				const to = manifest([dir("o"), file("o/d/n", store.putBytes("n"))]);
				if (guest)
					await applyToGuest({
						runner,
						store,
						manifest: to,
						from,
						paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
						expect: to,
					});
				else restoreLayerTree({ store, manifest: to, from, dest, expect: to });
				expect(readFileSync(join(dest, "o/d/n"), "utf8")).toBe("n");
			});

			it("refuses, before writing anything, an entry whose implicit parent is a symlink here", async () => {
				const root = tmp();
				const dest = join(root, "dest");
				const staging = join(root, "staging");
				mkdirSync(join(dest, "o"), { recursive: true });
				mkdirSync(join(dest, "elsewhere"));
				mkdirSync(staging);
				symlinkSync("../elsewhere", join(dest, "o/d"));
				const store = new GuestLayerStore(join(root, "store"));
				const from = manifest([
					dir("o", false),
					{ path: "o/d", type: "symlink", ...own, target: "../elsewhere" },
				]);
				const to = manifest([
					dir("o"),
					file("o/a", store.putBytes("a")),
					file("o/d/n", store.putBytes("n")),
				]);
				const apply = async () => {
					if (guest)
						await applyToGuest({
							runner,
							store,
							manifest: to,
							from,
							paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
							expect: to,
						});
					else restoreLayerTree({ store, manifest: to, from, dest, expect: to });
				};
				await expect(apply()).rejects.toThrow("o/d/n lies beneath symlink o/d on the target");
				expect(lstatSync(join(dest, "o/d")).isSymbolicLink()).toBe(true);
				expect(readdirSync(join(dest, "o"))).toEqual(["d"]);
				expect(readdirSync(join(dest, "elsewhere"))).toEqual([]);
			});

			it("keeps an unchanged file and its implicit image parent during a delta apply", async () => {
				const root = tmp();
				const dest = join(root, "dest");
				const staging = join(root, "staging");
				mkdirSync(join(dest, "o/d"), { recursive: true });
				mkdirSync(staging);
				writeFileSync(join(dest, "o/d/n"), "n");
				writeFileSync(join(dest, "o/d/image"), "base image");
				const store = new GuestLayerStore(join(root, "store"));
				const n = file("o/d/n", store.putBytes("n"));
				const from = manifest([dir("o", false), dir("o/d", false), n]);
				const to = manifest([dir("o"), n]);
				if (guest)
					await applyToGuest({
						runner,
						store,
						manifest: to,
						from,
						paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
						expect: to,
					});
				else restoreLayerTree({ store, manifest: to, from, dest, expect: to });
				expect(existsSync(join(dest, "o/d/n"))).toBe(true);
				expect(readFileSync(join(dest, "o/d/image"), "utf8")).toBe("base image");
			});

			for (const legacy of [false, true])
				it(`keeps the concurrent addition and its image siblings (${legacy ? "v0.0.347 orphan" : "merged"} manifest)`, async () => {
					const root = tmp();
					const dest = join(root, "dest");
					const staging = join(root, "staging");
					mkdirSync(join(dest, "o/d"), { recursive: true });
					mkdirSync(staging);
					writeFileSync(join(dest, "o/d/image"), "base image");
					const store = new GuestLayerStore(join(root, "store"));
					const { base, deleted, added, parent } = scenario(1, false, store.putBytes("n"));
					// Legacy orphan manifests occur beneath opaque directories even though d shows image files.
					const to = legacy
						? manifest([dir("o"), file(`${parent}/n`, store.putBytes("n"))])
						: mergeManifests(base, deleted, added).manifest;
					const from = manifest([dir("o"), dir("o/d", false)]);
					if (guest)
						await applyToGuest({
							runner,
							store,
							manifest: to,
							from,
							paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
							expect: to,
						});
					else restoreLayerTree({ store, manifest: to, from, dest, expect: to });
					expect(existsSync(join(dest, "o/d/n"))).toBe(true);
					expect(readFileSync(join(dest, "o/d/n"), "utf8")).toBe("n");
					expect(readFileSync(join(dest, "o/d/image"), "utf8")).toBe("base image");
				});

			it("applies the opaque merge to an empty target without pruning the new file", async () => {
				const root = tmp();
				const dest = join(root, "dest");
				const staging = join(root, "staging");
				mkdirSync(dest);
				mkdirSync(staging);
				const store = new GuestLayerStore(join(root, "store"));
				const { base, deleted, added } = scenario(3, true, store.putBytes("n"));
				const to = mergeManifests(base, deleted, added).manifest;
				if (guest)
					await applyToGuest({
						runner,
						store,
						manifest: to,
						paths: { merged: dest, upper: join(root, "upper"), staging, stagingHost: staging },
						expect: to,
					});
				else restoreLayerTree({ store, manifest: to, dest, expect: to });
				expect(existsSync(join(dest, "o/d/d/d/n"))).toBe(true);
			});
		},
	);

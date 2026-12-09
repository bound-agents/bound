import { expect, test } from "bun:test";
import { posix } from "node:path";
import fc from "fast-check";
import { type IFileSystem, InMemoryFs, MountableFs } from "../vfs";

type Entry = { kind: "dir" } | { kind: "file"; bytes: number[] };
const dir: Entry = { kind: "dir" };
const names = fc.constantFrom("0", "1", "-1", "", "__proto__", "a?b#c", "m", "m0");
const path = fc
	.tuple(names, fc.constantFrom("", "", "/./", "/0", "/1", "/../1", "/\0"), fc.boolean())
	.map(([name, tail, mounted]) => `${mounted ? "/m" : ""}/${name}${tail}`);
const actions = fc.array(
	fc.record({
		kind: fc.constantFrom("write", "append", "mkdir", "rm", "mv", "read"),
		path,
		dest: path,
		bytes: fc.array(fc.constantFrom(0, 1, 127, 128, 255), { maxLength: 5 }),
		recursive: fc.boolean(),
		force: fc.boolean(),
	}),
	{ minLength: 3, maxLength: 12 },
);
type Action = fc.ArbitraryValue<typeof actions>[number];

const canonical = (p: string) => posix.normalize(p).replace(/\/$/, "") || "/";
const below = (p: string, ancestor: string) =>
	p !== ancestor && (ancestor === "/" || p.startsWith(`${ancestor}/`));
// Alpha: enumerate the visible filesystem and project each entry to kind and raw bytes.
// The oracle derives children and subtrees by scanning one flat map, not a child index.
class Workspace {
	readonly entries = new Map<string, Entry>([["/", dir]]);
	constructor(private readonly mounted: boolean) {
		if (mounted) this.entries.set("/m", dir);
	}
	children(path: string) {
		return [...this.entries.keys()]
			.filter((p) => p !== path && posix.dirname(p) === path)
			.map((p) => posix.basename(p))
			.sort();
	}
	parents(path: string) {
		const parents: string[] = [];
		for (let p = posix.dirname(path); p !== "/"; p = posix.dirname(p)) parents.unshift(p);
		return parents;
	}
	apply(op: Action): string | number[] | undefined {
		if (op.path.includes("\0") || (op.kind === "mv" && op.dest.includes("\0"))) return "EINVAL";
		const p = canonical(op.path);
		const d = canonical(op.dest);
		const e = this.entries.get(p);
		const inUse = this.mounted && (p === "/" || p === "/m");
		if (inUse && (op.kind === "mv" || op.kind === "rm")) return "EBUSY";
		if (op.kind === "mv" && this.mounted && (d === "/m" || d === "/")) return "EBUSY";
		const parents = this.parents(op.kind === "mv" ? d : p);
		const blocked = parents.some((a) => this.entries.get(a)?.kind === "file");
		const ensureParents = () => {
			for (const parent of parents) if (!this.entries.has(parent)) this.entries.set(parent, dir);
		};
		switch (op.kind) {
			case "read":
				return e?.kind === "file" ? e.bytes : e ? "EISDIR" : "ENOENT";
			case "append":
			case "write":
				if (e?.kind === "dir") return "EISDIR";
				if (blocked) return "ENOTDIR";
				ensureParents();
				this.entries.set(p, {
					kind: "file",
					bytes: [...(op.kind === "append" && e ? e.bytes : []), ...op.bytes],
				});
				return;
			case "mkdir":
				if (e) return e.kind === "dir" && op.recursive ? undefined : "EEXIST";
				if (!op.recursive && !this.entries.has(posix.dirname(p))) return "ENOENT";
				if (blocked) return "ENOTDIR";
				ensureParents();
				this.entries.set(p, dir);
				return;
			case "rm":
				if (!e) return op.force ? undefined : "ENOENT";
				if (!op.recursive && this.children(p).length) return "ENOTEMPTY";
				for (const k of this.entries.keys())
					if (below(k, p) || (k === p && p !== "/")) this.entries.delete(k);
				return;
			case "mv": {
				if (!e) return "ENOENT";
				if (p === d) return;
				if (p === "/") return "EBUSY";
				if (e.kind === "dir" && below(d, p)) return "EINVAL";
				if (blocked) return "ENOTDIR";
				const dest = this.entries.get(d);
				if (dest?.kind === "dir" && e.kind === "file") return "EISDIR";
				if (dest?.kind === "file" && e.kind === "dir") return "ENOTDIR";
				if (dest?.kind === "dir" && this.children(d).length) return "ENOTEMPTY";
				const moving = [...this.entries].filter(([k]) => k === p || below(k, p));
				ensureParents();
				for (const [k] of moving) this.entries.delete(k);
				for (const [k, value] of moving) this.entries.set(d + k.slice(p.length), value);
				return;
			}
		}
	}
}

async function execute(fs: IFileSystem, op: Action) {
	try {
		switch (op.kind) {
			case "read":
				return [...(await fs.readFileBuffer(op.path))];
			case "write":
				return await fs.writeFile(op.path, Uint8Array.from(op.bytes));
			case "append":
				return await fs.appendFile(op.path, Uint8Array.from(op.bytes));
			case "mkdir":
				return await fs.mkdir(op.path, op);
			case "rm":
				return await fs.rm(op.path, op);
			case "mv":
				return await fs.mv(op.path, op.dest);
		}
	} catch (error) {
		if (error instanceof Error && "code" in error) return error.code;
		throw error;
	}
}

async function check(fs: IFileSystem, model: Workspace) {
	expect(fs.getAllPaths().sort()).toEqual([...model.entries.keys()].sort());
	for (const [path, entry] of model.entries) {
		expect((await fs.lstat(path)).isDirectory).toBe(entry.kind === "dir");
		if (entry.kind === "dir") {
			expect(await fs.readdir(path)).toEqual(model.children(path));
		} else {
			const bytes = await fs.readFileBuffer(path);
			expect([...bytes]).toEqual(entry.bytes);
			bytes.fill(17);
			expect(await fs.readFileBytes?.(path)).toBe(Buffer.from(entry.bytes).toString("latin1"));
		}
	}
}

for (const mounted of [false, true]) {
	for (const eager of [true, false]) {
		test(`${mounted ? "mounted" : "in-memory"} workspace refines a flat map (${eager ? "eager" : "delayed"} observation)`, async () => {
			await fc.assert(
				fc.asyncProperty(actions, async (ops) => {
					const model = new Workspace(mounted);
					const fs = mounted
						? new MountableFs({ mounts: [{ mountPoint: "/m", filesystem: new InMemoryFs() }] })
						: new InMemoryFs();
					for (const op of ops) {
						expect(await execute(fs, op)).toEqual(model.apply(op));
						if (eager) await check(fs, model);
					}
					if (!eager) await check(fs, model);
				}),
				{ numRuns: 150 },
			);
		});
	}
}

import { expect, it } from "bun:test";
import fc from "fast-check";
import { buildFileTree, type FileMetadata, type FileTreeNode, findNodeByPath } from "../file-tree";

const segment = fc.constantFrom("0", "1", "-1", "__proto__", "constructor", ":", "a.b", "[x]");
const folder = fc.array(fc.option(segment, { nil: "" }), { maxLength: 4 });
// Use a disjoint leaf alphabet: a path may repeat, but a file cannot also be
// an ancestor in a filesystem snapshot.
const leaf = segment.map((name) => `${name}.txt`);
const path = fc
	.tuple(folder, leaf, fc.boolean())
	.map(([parts, name, absolute]) => `${absolute ? "/" : ""}${[...parts, name].join("/")}`);

function metadata(path: string, i: number): FileMetadata {
	return {
		id: String(i),
		path,
		size_bytes: i,
		is_binary: 0,
		created_at: "2026-01-01T00:00:00Z",
		modified_at: "2026-01-01T00:00:00Z",
		deleted: 0,
		created_by: null,
		host_origin: null,
	};
}

it("projects file paths to exactly their normalized leaves and proper prefixes", () => {
	fc.assert(
		fc.property(
			fc.array(
				fc.oneof(
					path,
					fc
						.constantFrom("", "/", "//", "0", "1", "-1", "__proto__")
						.map((p) => (p && !p.startsWith("/") ? `root/${p}` : p)),
				),
				{ maxLength: 12 },
			),
			(paths) => {
				const files = paths.map(metadata);
				const tree = buildFileTree(files);
				const leaves = paths.map((p) => p.match(/[^/]+/g)?.join("/") ?? "");
				const expected = new Set(
					leaves
						.filter(Boolean)
						.flatMap((path) => [...path.matchAll(/\/|$/g)].map((m) => path.slice(0, m.index))),
				);
				const seen = new Set<string>();
				function visit(nodes: FileTreeNode[], parent: string) {
					const names = nodes.map((n) => n.name);
					expect(new Set(names).size).toBe(names.length);
					const dirs = nodes.filter((n) => n.type === "dir").map((n) => n.name);
					const leafNames = nodes.filter((n) => n.type === "file").map((n) => n.name);
					const order = (a: string, b: string) => a.localeCompare(b);
					expect(names).toEqual([...dirs.sort(order), ...leafNames.sort(order)]);
					for (const node of nodes) {
						expect(node.fullPath).toBe(parent + node.name);
						expect(seen.has(node.fullPath)).toBe(false);
						seen.add(node.fullPath);
						expect(findNodeByPath(tree, node.fullPath)).toBe(node);
						const i = leaves.indexOf(node.fullPath);
						if (i < 0) {
							expect(node.type).toBe("dir");
							expect(node.file).toBeUndefined();
						} else {
							expect(node.type).toBe("file");
							expect(node.file).toBe(files[i]);
							expect(node.children).toEqual([]);
						}
						visit(node.children, `${node.fullPath}/`);
					}
				}
				visit(tree, "");
				expect([...seen].sort()).toEqual([...expected].sort());
				expect(findNodeByPath(tree, "missing/path")).toBeNull();
				expect(buildFileTree([])).toEqual([]);
			},
		),
		{ numRuns: 160 },
	);
});

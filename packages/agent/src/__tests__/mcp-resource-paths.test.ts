import { describe, expect, it } from "bun:test";
import {
	buildResourcePathIndex,
	encodeResourcePathSegment,
	mcpResourcePath,
	resourceIndexKey,
	resourceUriToRelativePath,
	resourceUriToSegments,
} from "../mcp-resource-paths";

describe("resourceUriToSegments", () => {
	it("maps file:// URIs with an empty authority to `_`", () => {
		expect(resourceUriToSegments("file:///docs/readme.md")).toEqual([
			"file",
			"_",
			"docs",
			"readme.md",
		]);
	});

	it("keeps the authority of https:// URIs and decodes percent-escapes", () => {
		expect(resourceUriToSegments("https://example.com/a%20b/c.json")).toEqual([
			"https",
			"example.com",
			"a%20b",
			"c.json",
		]);
	});

	it("lowercases the scheme and handles mcp:// URIs", () => {
		expect(resourceUriToSegments("MCP://server/thing")).toEqual(["mcp", "server", "thing"]);
	});

	it("maps opaque URIs (no authority) with `_` in the authority slot", () => {
		expect(resourceUriToSegments("memo:notes")).toEqual(["memo", "_", "notes"]);
		expect(resourceUriToSegments("memo:a/b")).toEqual(["memo", "_", "a", "b"]);
	});

	it("renders an empty or trailing-slash path as a `_` leaf", () => {
		expect(resourceUriToSegments("https://example.com")).toEqual(["https", "example.com", "_"]);
		expect(resourceUriToSegments("https://example.com/docs/")).toEqual([
			"https",
			"example.com",
			"docs",
			"_",
		]);
	});

	it("encodes query and fragment before the extension", () => {
		const segs = resourceUriToSegments("https://h/img.png?size=2.5&x=1#top");
		const leaf = segs[segs.length - 1] as string;
		expect(leaf.endsWith(".png")).toBe(true);
		expect(leaf).toBe("img%3Fsize=2%2E5&x=1%23top.png");
	});

	it("never yields traversal, backslash, NUL, or slash inside a segment", () => {
		const segs = resourceUriToSegments("x://h/../a\\b/%2F/%00/.");
		for (const s of segs) {
			expect(s).not.toBe("..");
			expect(s).not.toBe(".");
			expect(s.includes("/")).toBe(false);
			expect(s.includes("\\")).toBe(false);
			expect(s.includes("\0")).toBe(false);
		}
	});

	it("treats scheme-less strings as an opaque `_` scheme", () => {
		expect(resourceUriToSegments("just-a-name.txt")).toEqual(["_", "_", "just-a-name.txt"]);
	});
});

describe("encodeResourcePathSegment", () => {
	it("encodes unsafe characters as UTF-8 percent bytes", () => {
		expect(encodeResourcePathSegment("a b/é")).toBe("a%20b%2F%C3%A9");
		expect(encodeResourcePathSegment("")).toBe("_");
		expect(encodeResourcePathSegment("..")).toBe("%2E%2E");
	});
});

describe("mcpResourcePath", () => {
	it("prefixes /mcp/<server>", () => {
		expect(mcpResourcePath("docs", "file:///a/b.md")).toBe("/mcp/docs/file/_/a/b.md");
		expect(resourceUriToRelativePath("my server", "memo:x")).toBe("/my%20server/memo/_/x");
	});
});

describe("buildResourcePathIndex", () => {
	it("resolves a file-vs-directory collision deterministically, keeping the extension", () => {
		const index = buildResourcePathIndex([
			{ serverName: "s", uri: "file:///a/b" },
			{ serverName: "s", uri: "file:///a" },
		]);
		expect(index.byUri.get(resourceIndexKey("s", "file:///a/b"))).toBe("/s/file/_/a/b");
		// `a` is a directory (prefix of a/b), so the file `a` takes a suffix.
		expect(index.byUri.get(resourceIndexKey("s", "file:///a"))).toBe("/s/file/_/a~1");
		expect(index.dirs.get("/s/file/_")).toEqual(["a", "a~1"]);
	});

	it("dedupes identical encodings with ~N before the extension", () => {
		const index = buildResourcePathIndex([
			{ serverName: "s", uri: "file:///x%20y.md" },
			{ serverName: "s", uri: "file:///x y.md" },
		]);
		const paths = [...index.byPath.keys()].sort();
		expect(paths).toEqual(["/s/file/_/x%20y.md", "/s/file/_/x%20y~1.md"]);
		// Reversible through the index.
		for (const [path, entry] of index.byPath) {
			expect(index.byUri.get(resourceIndexKey(entry.serverName, entry.uri))).toBe(path);
		}
	});

	it("does not let a suffixed path steal another resource's base path", () => {
		const index = buildResourcePathIndex([
			{ serverName: "s", uri: "memo:a" },
			{ serverName: "s", uri: "memo:a/b" },
			{ serverName: "s", uri: "memo:a~1" },
		]);
		expect(index.byUri.get(resourceIndexKey("s", "memo:a~1"))).toBe("/s/memo/_/a~1");
		expect(index.byUri.get(resourceIndexKey("s", "memo:a"))).toBe("/s/memo/_/a~2");
	});

	it("is order-independent and lists empty servers", () => {
		const a = buildResourcePathIndex(
			[
				{ serverName: "s", uri: "memo:a" },
				{ serverName: "s", uri: "memo:a/b" },
			],
			["empty"],
		);
		const b = buildResourcePathIndex(
			[
				{ serverName: "s", uri: "memo:a/b" },
				{ serverName: "s", uri: "memo:a" },
			],
			["empty"],
		);
		expect([...a.byPath]).toEqual([...b.byPath]);
		expect(a.dirs.get("/")).toEqual(["empty", "s"]);
		expect(a.dirs.get("/empty")).toEqual([]);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeSkeletonPackage, findSkeletonCacheEntries } from "../package-skeleton";

// #447: a zero-file patched bun cache entry links as an empty package dir.
describe("describeSkeletonPackage", () => {
	let root: string;
	let cache: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pkg-skeleton-"));
		cache = join(root, "cache");
		mkdirSync(cache);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("names the poisoned cache entry and the command that clears it", () => {
		const pkg = join(root, "node_modules", "@microsoft", "mxc-sdk");
		mkdirSync(join(pkg, "dist", "v1"), { recursive: true });
		const entry = join(cache, "@microsoft", "mxc-sdk@1.1.0@@@1_patch_hash=d20cd4f2bdf9bc24");
		mkdirSync(join(entry, "dist"), { recursive: true });

		const message = describeSkeletonPackage("@microsoft/mxc-sdk", [pkg], [cache]);

		expect(message).toContain(pkg);
		expect(message).toContain("no package.json, 0 file(s)");
		expect(message).toContain(`rm -rf "${entry}"`);
		expect(message).toContain("bun install");
		expect(message).not.toContain("Run `bun install` first");
	});

	it("falls back to naming the cache dirs when no skeleton entry is found", () => {
		const pkg = join(root, "node_modules", "tree-sitter-kotlin");
		mkdirSync(join(pkg, "src"), { recursive: true });
		const message = describeSkeletonPackage("tree-sitter-kotlin", [pkg], [cache]);
		expect(message).toContain("tree-sitter-kotlin@*_patch_hash=*");
		expect(message).toContain(cache);
	});

	it("returns undefined for a real install or a missing directory", () => {
		const pkg = join(root, "node_modules", "tree-sitter-kotlin");
		mkdirSync(pkg, { recursive: true });
		writeFileSync(join(pkg, "package.json"), "{}");
		expect(describeSkeletonPackage("tree-sitter-kotlin", [pkg], [cache])).toBeUndefined();
		expect(
			describeSkeletonPackage("tree-sitter-kotlin", [join(root, "absent")], [cache]),
		).toBeUndefined();
	});

	it("only reports zero-file patched cache entries for the named package", () => {
		const empty = join(cache, "tree-sitter-kotlin@0.3.8@@@1_patch_hash=61e3b9a7ac6e14ba");
		mkdirSync(join(empty, "src"), { recursive: true });
		const full = join(cache, "tree-sitter-kotlin@0.3.8@@@1_patch_hash=687d799ee25bff44");
		mkdirSync(full, { recursive: true });
		writeFileSync(join(full, "package.json"), "{}");
		mkdirSync(join(cache, "tree-sitter-swift@0.7.1@@@1_patch_hash=c9532b391eb09a9f"));
		expect(findSkeletonCacheEntries("tree-sitter-kotlin", [cache])).toEqual([empty]);
	});
});

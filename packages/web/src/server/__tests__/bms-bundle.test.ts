import { describe, expect, it } from "bun:test";
import { zipSync } from "fflate";
import {
	BmsBundleError,
	type BmsBundleLimits,
	DEFAULT_BMS_BUNDLE_LIMITS,
	loadBmsBundle,
	parseBmsBundleManifest,
	readBmsBundleArchive,
} from "../bms-bundle";

const enc = new TextEncoder();
const DIR = "/home/user/mcp-servers/files";

function zip(entries: Record<string, string | [string, Record<string, unknown>]>): Uint8Array {
	const input: Record<string, Uint8Array | [Uint8Array, Record<string, unknown>]> = {};
	for (const [path, value] of Object.entries(entries)) {
		input[path] = typeof value === "string" ? enc.encode(value) : [enc.encode(value[0]), value[1]];
	}
	return zipSync(input as Parameters<typeof zipSync>[0]);
}

function decode(data: Uint8Array): string {
	return new TextDecoder().decode(data);
}

function limits(over: Partial<BmsBundleLimits>): BmsBundleLimits {
	return { ...DEFAULT_BMS_BUNDLE_LIMITS, ...over };
}

describe("readBmsBundleArchive", () => {
	it("reads stored and deflated entries and drops directories", () => {
		const bytes = zipSync({
			"a.txt": [enc.encode("stored"), { level: 0 }],
			"lib/": new Uint8Array(),
			"lib/b.js": enc.encode("x".repeat(4096)),
		});
		const files = readBmsBundleArchive(bytes);
		expect(files.map((f) => f.path)).toEqual(["a.txt", "lib/b.js"]);
		expect(decode(files[0]?.data ?? new Uint8Array())).toBe("stored");
		expect(files[1]?.data.byteLength).toBe(4096);
	});

	it.each([
		["../evil.js", "dot segment"],
		["a/../../evil.js", "dot segment"],
		["/etc/passwd", "absolute path"],
		["a\\b.js", "backslash"],
		["C:/x.js", "drive letter"],
		["a//b.js", "empty segment"],
		["a/\0b.js", "NUL byte"],
	])("rejects unsafe path %j", (path, reason) => {
		expect(() => readBmsBundleArchive(zip({ [path]: "x" }))).toThrow(reason);
	});

	it("rejects symlinks and special files by unix mode", () => {
		const link = zip({ link: ["/etc/passwd", { os: 3, attrs: 0o120777 << 16 }] });
		expect(() => readBmsBundleArchive(link)).toThrow("Symlinks are not allowed");
		const fifo = zip({ fifo: ["", { os: 3, attrs: 0o010644 << 16 }] });
		expect(() => readBmsBundleArchive(fifo)).toThrow("Special files are not allowed");
		const regular = zip({ "run.sh": ["#!/bin/sh", { os: 3, attrs: 0o100755 << 16 }] });
		expect(readBmsBundleArchive(regular)).toHaveLength(1);
	});

	it("enforces archive, per-file, total, and entry-count caps", () => {
		const big = zip({ "a.txt": "a".repeat(2000), "b.txt": "b".repeat(2000) });
		expect(() => readBmsBundleArchive(big, limits({ maxArchiveBytes: 10 }))).toThrow(
			"Archive is larger than",
		);
		expect(() => readBmsBundleArchive(big, limits({ maxFileBytes: 1000 }))).toThrow(
			"per-file limit",
		);
		expect(() => readBmsBundleArchive(big, limits({ maxTotalBytes: 3000 }))).toThrow(
			"extracts to more than",
		);
		expect(() => readBmsBundleArchive(big, limits({ maxEntries: 1 }))).toThrow("2 entries");
	});

	it("never inflates past an entry's declared size", () => {
		const bytes = zip({ "bomb.txt": "z".repeat(100_000) });
		// Make both headers agree on a size smaller than the actual output.
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const cd = view.getUint32(bytes.byteLength - 22 + 16, true);
		view.setUint32(cd + 24, 10, true);
		view.setUint32(22, 10, true);
		expect(() => readBmsBundleArchive(bytes)).toThrow("inflates past its declared size");
	});

	it("rejects input that is not a zip archive", () => {
		expect(() => readBmsBundleArchive(enc.encode("not a zip at all, just text"))).toThrow(
			BmsBundleError,
		);
	});

	it("skips Finder metadata", () => {
		const files = readBmsBundleArchive(
			zip({ "srv/index.js": "x", "__MACOSX/srv/._index.js": "junk", "srv/.DS_Store": "junk" }),
		);
		expect(files.map((f) => f.path)).toEqual(["srv/index.js"]);
	});
});

describe("loadBmsBundle", () => {
	it("strips a single wrapper directory", () => {
		const bundle = loadBmsBundle(zip({ "srv/index.js": "x", "srv/lib/util.js": "y" }));
		expect(bundle.strippedPrefix).toBe("srv");
		expect(bundle.files.map((f) => f.path)).toEqual(["index.js", "lib/util.js"]);
		expect(bundle.totalBytes).toBe(2);
	});

	it("keeps paths when entries do not share one top-level directory", () => {
		const bundle = loadBmsBundle(zip({ "index.js": "x", "lib/util.js": "y" }));
		expect(bundle.strippedPrefix).toBeNull();
		expect(bundle.files.map((f) => f.path)).toEqual(["index.js", "lib/util.js"]);
		expect(bundle.manifestFor(DIR)).toEqual({ manifest: null, warnings: [] });
	});

	it("reads an MCPB manifest after stripping and substitutes ${__dirname}", () => {
		const manifest = {
			manifest_version: "0.2",
			name: "files",
			server: {
				type: "node",
				entry_point: "server/index.js",
				mcp_config: {
					command: "node",
					args: ["${__dirname}/server/index.js", "--root", "${user_config.root}"],
					env: { LOG_DIR: "${__dirname}/logs", "bad-name": "x" },
					runtimes: ["bun"],
				},
			},
		};
		const bundle = loadBmsBundle(
			zip({ "pkg/manifest.json": JSON.stringify(manifest), "pkg/server/index.js": "x" }),
		);
		const { manifest: defaults, warnings } = bundle.manifestFor(DIR);
		expect(defaults).toEqual({
			name: "files",
			command: "node",
			args: [`${DIR}/server/index.js`, "--root", "${user_config.root}"],
			env: { LOG_DIR: `${DIR}/logs` },
			runtimes: ["bun"],
		});
		expect(warnings.join("\n")).toContain("${user_config.root}");
		expect(warnings.join("\n")).toContain('"bad-name"');
	});

	it("rejects an archive with no files", () => {
		expect(() => loadBmsBundle(zipSync({ "empty/": new Uint8Array() }))).toThrow("no files");
	});
});

describe("parseBmsBundleManifest", () => {
	it("reads the minimal { command, args, env } form", () => {
		const warnings: string[] = [];
		expect(
			parseBmsBundleManifest(
				JSON.stringify({ command: "python3", args: ["server.py"], env: { A: "1" } }),
				DIR,
				warnings,
			),
		).toEqual({ command: "python3", args: ["server.py"], env: { A: "1" } });
		expect(warnings).toEqual([]);
	});

	it("derives a command from MCPB entry_point when mcp_config is absent", () => {
		const parse = (type: string) =>
			parseBmsBundleManifest(
				JSON.stringify({ server: { type, entry_point: "./main.py" } }),
				DIR,
				[],
			);
		expect(parse("python")).toEqual({ command: "python3", args: [`${DIR}/main.py`] });
		expect(parse("node")).toEqual({ command: "node", args: [`${DIR}/main.py`] });
		expect(parse("binary")).toEqual({ command: `${DIR}/main.py` });
	});

	it("never carries network policy from the manifest", () => {
		const parsed = parseBmsBundleManifest(
			JSON.stringify({ command: "node", network: "allow" }),
			DIR,
			[],
		);
		expect(parsed).toEqual({ command: "node" });
	});

	it("warns on invalid JSON and non-object manifests", () => {
		const warnings: string[] = [];
		expect(parseBmsBundleManifest("{", DIR, warnings)).toBeNull();
		expect(parseBmsBundleManifest("[]", DIR, warnings)).toBeNull();
		expect(warnings).toHaveLength(2);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectConfigWarnings, loadConfigWithPrecedence } from "@bound/core";
import { modelBackendsSchema, networkSchema, unifiedConfigSchema } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { buildConsolidatedConfig, runConfigConsolidate } from "../config-consolidate";

const allowlist = { default_web_user: "alice", users: { alice: { display_name: "Alice" } } };
const backend = {
	id: "local",
	provider: "openai-compatible",
	model: "x",
	context_window: 8192,
	base_url: "${CONSOLIDATE_TEST_URL:-http://localhost:11434/v1}",
};

describe("boundctl config consolidate", () => {
	let dir: string;
	let lines: string[];
	const log = (line: string) => lines.push(line);
	const write = (name: string, value: unknown) =>
		writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-consolidate-"));
		lines = [];
	});

	afterEach(async () => {
		await cleanupTmpDir(dir);
	});

	it("prints a config.json from JSON-only legacy files without touching disk", async () => {
		write("allowlist.json", allowlist);
		write("model_backends.json", { backends: [backend], default: "local" });
		write("psk.json", { peers: {} });
		const result = await runConfigConsolidate({ configDir: dir }, { log });
		expect(result.filename).toBe("config.json");
		const parsed = JSON.parse(lines.join("\n"));
		expect(Object.keys(parsed)).toEqual(["allowlist", "models", "psk"]);
		// Env refs are preserved verbatim, not expanded.
		expect(parsed.models.backends[0].base_url).toBe(backend.base_url);
		// The unexpanded env ref is not yet a URL; the expanded file validates.
		parsed.models.backends[0].base_url = "http://localhost:11434/v1";
		expect(unifiedConfigSchema.safeParse(parsed).success).toBe(true);
		expect(existsSync(join(dir, "config.json"))).toBe(false);
	});

	it("writes config.json, keeps legacy files shadowed, and removes them on request", async () => {
		write("allowlist.json", allowlist);
		write("sync.json", { hub: "http://hub" });
		await runConfigConsolidate({ configDir: dir, write: true }, { log });
		expect(existsSync(join(dir, "config.json"))).toBe(true);
		expect(existsSync(join(dir, "sync.json"))).toBe(true);
		expect((await collectConfigWarnings(dir)).join("\n")).toContain("ignoring legacy sync.json");

		// A second pass sees only the shadowed files, keeps config.json's sections, and removes the legacy files.
		await runConfigConsolidate({ configDir: dir, write: true, removeLegacy: true }, { log });
		expect(existsSync(join(dir, "sync.json"))).toBe(false);
		expect(existsSync(join(dir, "allowlist.json"))).toBe(false);
		expect(await collectConfigWarnings(dir)).toEqual([]);
	});

	it("merges legacy sections that an existing config.json omits", async () => {
		write("config.json", { allowlist });
		write("allowlist.json", { default_web_user: "bob", users: { bob: { display_name: "B" } } });
		write("sync.json", { hub: "http://hub" });
		const result = buildConsolidatedConfig(dir);
		expect(result.kept).toEqual(["allowlist"]);
		expect(result.consolidated).toEqual(["sync.json"]);
		expect(result.shadowed).toEqual(["allowlist.json"]);
		expect(JSON.parse(result.content).allowlist.default_web_user).toBe("alice");
	});

	it("emits config.js preserving JS bodies, comments, helpers, and price callbacks", async () => {
		write("allowlist.json", allowlist);
		write("model_backends.json", { backends: [], default: "" });
		write(
			"model_backends.js",
			`// operator notice: keep in sync with the billing sheet
const rate = 3;
export default { backends: [{ ...${JSON.stringify(backend)}, price(turn) { return turn.inputTokens * rate; } }], default: "local" };`,
		);
		await runConfigConsolidate({ configDir: dir, write: true, removeLegacy: true }, { log });
		const source = readFileSync(join(dir, "config.js"), "utf-8");
		expect(source).toContain("operator notice: keep in sync with the billing sheet");
		expect(source).toContain("// --- from model_backends.js ---");
		expect(source).toContain("// --- from allowlist.json ---");
		// The shadowed model_backends.json goes with its .js on --remove-legacy.
		expect(existsSync(join(dir, "model_backends.json"))).toBe(false);
		const models = await loadConfigWithPrecedence(dir, "model_backends", modelBackendsSchema);
		expect(models.ok && models.value.default).toBe("local");
	});

	it("refuses unsafe or empty inputs", async () => {
		await expect(runConfigConsolidate({ configDir: dir }, { log })).rejects.toThrow(
			"no legacy config files",
		);
		await expect(
			runConfigConsolidate({ configDir: dir, removeLegacy: true }, { log }),
		).rejects.toThrow("--remove-legacy requires --write");

		write("sync.json", "{ nope");
		expect(() => buildConsolidatedConfig(dir)).toThrow("sync.json: Invalid JSON");

		write("sync.json", { hub: 42 });
		await expect(runConfigConsolidate({ configDir: dir }, { log })).rejects.toThrow(
			"fix it before consolidating",
		);

		write("config.json", "[1]");
		expect(() => buildConsolidatedConfig(dir)).toThrow("config.json must contain an object");
		write("config.json", "{ bad");
		expect(() => buildConsolidatedConfig(dir)).toThrow("config.json: Invalid JSON");

		write("config.json", { allowlist });
		write("sync.json", { hub: "http://hub" });
		write("network.js", "export default { allowedUrlPrefixes: [] };");
		expect(() => buildConsolidatedConfig(dir)).toThrow("require config.js");

		write("config.js", "export default {};");
		expect(() => buildConsolidatedConfig(dir)).toThrow("config.js already exists");
	});
});

it("preserves line breaks inside a legacy JavaScript template literal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "consolidate-template-"));
	try {
		writeFileSync(join(dir, "network.js"), "export default { allowedUrlPrefixes: [`a\nb`] };");
		await runConfigConsolidate({ configDir: dir, write: true }, { log: () => {} });
		const network = await loadConfigWithPrecedence(dir, "network", networkSchema);
		expect(network.ok && network.value.allowedUrlPrefixes).toEqual(["a\nb"]);
	} finally {
		await cleanupTmpDir(dir);
	}
});

it("loads and consolidates JS with an export example in a comment and a trailing comment", async () => {
	const dir = mkdtempSync(join(tmpdir(), "consolidate-comment-"));
	try {
		writeFileSync(join(dir, "network.js"), "// export default {}\nexport default {}; // tail");
		await runConfigConsolidate({ configDir: dir, write: true }, { log: () => {} });
		const network = await loadConfigWithPrecedence(dir, "network", networkSchema);
		expect(network.ok && network.value.allowedUrlPrefixes).toEqual([]);
	} finally {
		await cleanupTmpDir(dir);
	}
});

it("refuses to erase an unknown section even when no recognized sections are kept", async () => {
	const dir = mkdtempSync(join(tmpdir(), "consolidate-unknown-"));
	try {
		const original = '{"typo":{}}';
		writeFileSync(join(dir, "config.json"), original);
		writeFileSync(join(dir, "network.json"), "{}");
		await expect(
			runConfigConsolidate({ configDir: dir, write: true, removeLegacy: true }, { log: () => {} }),
		).rejects.toThrow('"typo"');
		expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(original);
		expect(existsSync(join(dir, "network.json"))).toBe(true);
	} finally {
		await cleanupTmpDir(dir);
	}
});

it("does not drop an invalid own JSON key while embedding a section in JS", async () => {
	const dir = mkdtempSync(join(tmpdir(), "consolidate-json-key-"));
	try {
		writeFileSync(join(dir, "network.js"), "export default {};");
		writeFileSync(join(dir, "sync.json"), '{"__proto__":0}');
		await expect(
			runConfigConsolidate({ configDir: dir, write: true }, { log: () => {} }),
		).rejects.toThrow('"__proto__"');
		expect(existsSync(join(dir, "config.js"))).toBe(false);
	} finally {
		await cleanupTmpDir(dir);
	}
});

it("embeds a JSON section in JS as a readable multi-line object", async () => {
	const dir = mkdtempSync(join(tmpdir(), "consolidate-json-readable-"));
	try {
		writeFileSync(join(dir, "network.js"), "export default {};");
		writeFileSync(
			join(dir, "sync.json"),
			JSON.stringify({ hub: "https://hub.example", relay: { inference_timeout_ms: 1000 } }),
		);
		writeFileSync(
			join(dir, "platforms.json"),
			JSON.stringify({
				discord: { token: "tok", allowed_users: ["u1", "u2"] },
			}),
		);
		writeFileSync(join(dir, "mcp.json"), JSON.stringify({ servers: [] }));
		const { content } = buildConsolidatedConfig(dir);
		expect(content).not.toContain("JSON.parse");
		expect(content).toContain(
			'\tsync: {\n\t\t"hub": "https://hub.example",\n\t\t"relay": {\n\t\t\t"inference_timeout_ms": 1000\n\t\t}\n\t},',
		);
		expect(content).toContain('"allowed_users": [\n\t\t\t\t"u1",\n\t\t\t\t"u2"\n\t\t\t]');
		expect(content).toContain('"servers": []');
	} finally {
		await cleanupTmpDir(dir);
	}
});

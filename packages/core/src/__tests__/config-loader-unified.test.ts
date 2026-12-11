import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	allowlistSchema,
	modelBackendsSchema,
	pskSchema,
	syncSchema,
	UNIFIED_CONFIG_SECTIONS,
	unifiedConfigSchema,
} from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import {
	collectConfigWarnings,
	loadConfigSection,
	loadConfigWithPrecedence,
	loadOptionalConfigs,
	loadRequiredConfigs,
	resolveConfigSectionSource,
} from "../config-loader";

const allowlist = { default_web_user: "alice", users: { alice: { display_name: "Alice" } } };
const models = {
	backends: [
		{
			id: "local",
			provider: "openai-compatible",
			model: "x",
			context_window: 8192,
			base_url: "http://localhost:11434/v1",
		},
	],
	default: "local",
};
const PSK = Buffer.alloc(32, 7).toString("base64");

describe("unified config.{js,json}", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-unified-config-"));
	});

	afterEach(async () => {
		await cleanupTmpDir(dir);
	});

	const write = (name: string, value: unknown) =>
		writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));

	it("unifiedConfigSchema composes every section and rejects unknown top-level keys", () => {
		expect(Object.keys(UNIFIED_CONFIG_SECTIONS)).toEqual([
			"allowlist",
			"models",
			"network",
			"sandbox",
			"platforms",
			"sync",
			"keyring",
			"psk",
			"mcp",
			"memory",
			"service",
		]);
		expect(unifiedConfigSchema.safeParse({ allowlist, models, psk: { peers: {} } }).success).toBe(
			true,
		);
		expect(unifiedConfigSchema.safeParse({}).success).toBe(true);
		expect(unifiedConfigSchema.safeParse({ model_backends: models }).success).toBe(false);
	});

	it("loads required and optional sections from config.json, including psk", async () => {
		write("config.json", {
			allowlist,
			models,
			sync: { hub: "http://hub" },
			psk: { peers: { "site-a": PSK } },
			memory: { pinned_count_cap: 3 },
		});
		const required = await loadRequiredConfigs(dir, allowlistSchema, modelBackendsSchema);
		expect(required.ok).toBe(true);
		if (required.ok) {
			expect(required.value.allowlist.default_web_user).toBe("alice");
			expect(required.value.modelBackends.default).toBe("local");
		}
		const optional = await loadOptionalConfigs(dir);
		expect(optional.sync?.ok && optional.sync.value.hub).toBe("http://hub");
		expect(optional.psk?.ok && Object.keys(optional.psk.value.peers)).toEqual(["site-a"]);
		expect(optional.memory?.ok && optional.memory.value.pinned_count_cap).toBe(3);
		expect(optional.network).toBeUndefined();
		expect(await collectConfigWarnings(dir)).toEqual([]);
	});

	it("prefers config.js over config.json and keeps template literals and env refs", async () => {
		write("config.json", { sync: { hub: "http://from-json" } });
		write(
			"config.js",
			`const host = "hub"; export default { sync: { hub: \`http://\${host}\` }, models: { ...${JSON.stringify(models)}, default: "\${UNIFIED_TEST_DEFAULT:-local}" } };`,
		);
		const sync = await loadConfigWithPrecedence(dir, "sync", syncSchema);
		expect(sync.ok && sync.value.hub).toBe("http://hub");
		const loaded = await loadConfigWithPrecedence(dir, "model_backends", modelBackendsSchema);
		expect(loaded.ok && loaded.value.default).toBe("local");
	});

	it("accepts models.backends[].price callbacks in config.js", async () => {
		write(
			"config.js",
			`export default { models: { backends: [{ ...${JSON.stringify(models.backends[0])}, price(turn) { return turn.inputTokens; }, model_overrides: { m: { price: () => 1 } } }], default: "local" } };`,
		);
		const loaded = await loadConfigWithPrecedence(dir, "model_backends", modelBackendsSchema);
		expect(loaded.ok).toBe(true);
	});

	it("rejects function values outside models.backends price slots in config.js", async () => {
		write("config.js", `export default { sync: { hub: "http://hub", hook() {} } };`);
		const sync = await loadConfigWithPrecedence(dir, "sync", syncSchema);
		expect(sync.ok).toBe(false);
		if (!sync.ok) {
			expect(sync.error.filename).toBe("config.js");
			expect(sync.error.message).toContain("found at sync.hook");
		}
		write(
			"config.js",
			`export default { models: { backends: [{ ...${JSON.stringify(models.backends[0])}, base_url: () => "x" }], default: "local" } };`,
		);
		const bad = await loadConfigWithPrecedence(dir, "model_backends", modelBackendsSchema);
		expect(!bad.ok && bad.error.message).toContain("models.backends.0.base_url");
	});

	it("rejects unknown top-level sections for every section without falling back", async () => {
		write("config.json", { sync: { hub: "http://hub" }, bogus: {} });
		write("sync.json", { hub: "http://legacy" });
		const sync = await loadConfigWithPrecedence(dir, "sync", syncSchema);
		expect(sync.ok).toBe(false);
		if (!sync.ok) {
			expect(sync.error.filename).toBe("config.json");
			expect(sync.error.message).toContain('"bogus"');
			expect(sync.error.fieldErrors.bogus).toEqual(["Unrecognized config section"]);
		}
		expect((await loadOptionalConfigs(dir)).sync?.ok).toBe(false);
		expect(await resolveConfigSectionSource(dir, "sync")).toEqual({
			filename: "config.json",
			unified: true,
		});
	});

	it("does not fall back when config.js fails to evaluate, or config.json is not an object", async () => {
		write("config.js", "export default {");
		write("config.json", { sync: { hub: "http://json" } });
		const fromJs = await loadConfigWithPrecedence(dir, "sync", syncSchema);
		expect(!fromJs.ok && fromJs.error.filename).toBe("config.js");

		const other = mkdtempSync(join(tmpdir(), "bound-unified-config-"));
		try {
			writeFileSync(join(other, "config.json"), "[]");
			const arr = await loadConfigWithPrecedence(other, "sync", syncSchema);
			expect(!arr.ok && arr.error.message).toContain("must contain an object");
			writeFileSync(join(other, "config.json"), "{ not json");
			const bad = await loadConfigWithPrecedence(other, "sync", syncSchema);
			expect(!bad.ok && bad.error.message).toContain("Invalid JSON");
		} finally {
			await cleanupTmpDir(other);
		}
	});

	it("reports section validation errors against the unified file and section", async () => {
		write("config.json", { psk: { peers: { a: "short" } }, sync: { hub: "${UNIFIED_NOPE}" } });
		const psk = await loadConfigWithPrecedence(dir, "psk", pskSchema);
		expect(!psk.ok && psk.error.filename).toBe("config.json (psk)");
		const sync = await loadConfigWithPrecedence(dir, "sync", syncSchema);
		expect(!sync.ok && sync.error.message).toContain("UNIFIED_NOPE");
	});

	it("unified sections win over legacy files and name each shadowed file", async () => {
		write("config.json", { sync: { hub: "http://unified" }, allowlist });
		write("sync.json", { hub: "http://legacy" });
		write("sync.js", `export default { hub: "http://legacy-js" };`);
		const load = await loadConfigSection(dir, "sync", syncSchema);
		expect(load.result.ok && load.result.value.hub).toBe("http://unified");
		expect(load.source).toEqual({ filename: "config.json", unified: true });
		expect(load.warning).toContain(
			'config.json defines "sync"; ignoring legacy sync.js and sync.json',
		);
		const warnings = await collectConfigWarnings(dir);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("sync.js and sync.json");
	});

	it("falls back to legacy files for absent sections with a deprecation warning", async () => {
		write("config.json", { allowlist });
		write("model_backends.json", models);
		write("keyring.json", { hosts: {} });
		const required = await loadRequiredConfigs(dir, allowlistSchema, modelBackendsSchema);
		expect(required.ok).toBe(true);
		const load = await loadConfigSection(dir, "model_backends", modelBackendsSchema);
		expect(load.source).toEqual({ filename: "model_backends.json", unified: false });
		expect(load.warning).toContain('model_backends.json is deprecated; move it under "models"');
		expect((await loadOptionalConfigs(dir)).keyring?.ok).toBe(true);
		expect((await collectConfigWarnings(dir)).sort()).toEqual([
			expect.stringContaining("keyring.json is deprecated"),
			expect.stringContaining("model_backends.json is deprecated"),
		]);
	});

	it("warns about legacy files when no unified file exists, and not for absent sections", async () => {
		write("allowlist.json", allowlist);
		expect(await collectConfigWarnings(dir)).toEqual([
			expect.stringContaining("allowlist.json is deprecated"),
		]);
		expect(await resolveConfigSectionSource(dir, "network")).toBeNull();
		const missing = await loadRequiredConfigs(dir, allowlistSchema, modelBackendsSchema);
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.error[0]?.message).toContain(
				'no "models" section in config.js or config.json',
			);
		}
	});

	it("leaves non-section basenames on the legacy path without a warning", async () => {
		write("custom.json", { hub: "http://custom" });
		const load = await loadConfigSection(dir, "custom", syncSchema);
		expect(load.result.ok).toBe(true);
		expect(load.warning).toBeUndefined();
		expect(await resolveConfigSectionSource(dir, "custom")).toEqual({
			filename: "custom.json",
			unified: false,
			warning: undefined,
		});
	});
});

it("rejects an own __proto__ top-level key instead of falling back to legacy", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-config-own-key-"));
	try {
		writeFileSync(join(dir, "config.json"), '{"__proto__":null}');
		writeFileSync(join(dir, "sync.json"), "{}");
		const { result } = await loadConfigSection(dir, "sync", syncSchema);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(Object.keys(result.error.fieldErrors)).toEqual(["__proto__"]);
	} finally {
		await cleanupTmpDir(dir);
	}
});

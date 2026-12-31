import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { runInit } from "../commands/init.js";

function readUnified(dir: string): any {
	const src = readFileSync(join(dir, "config.js"), "utf-8");
	expect(src).toStartWith("export default ");
	return JSON.parse(src.replace(/^export default /, "").replace(/;\n?$/, ""));
}

const LEGACY_FILES = [
	"allowlist.json",
	"allowlist.js",
	"model_backends.json",
	"model_backends.js",
	"sync.json",
	"mcp.json",
	"config.json",
];

describe("bound init", () => {
	let tempDir: string;
	// runInit() prints a multi-line banner to stdout by design (human UX).
	// Capture it so test runs don't leak ~12 lines per case into the
	// verification output — the suite only asserts filesystem state.
	let logSpy: ReturnType<typeof spyOn<Console, "log">>;

	beforeEach(() => {
		// Use the OS temp dir so test directories don't litter the repo root.
		tempDir = mkdtempSync(join(tmpdir(), "bound-test-"));
		logSpy = spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		logSpy.mockRestore();
		await cleanupTmpDir(tempDir);
	});

	it("creates a single config.js with allowlist and models sections for the --ollama preset", async () => {
		await runInit({
			ollama: true,
			configDir: tempDir,
		});

		const config = readUnified(tempDir);
		for (const legacy of LEGACY_FILES) {
			expect(existsSync(join(tempDir, legacy))).toBe(false);
		}
		expect(Object.keys(config).sort()).toEqual(["allowlist", "models"]);

		const allowlist = config.allowlist;
		expect(allowlist).toHaveProperty("default_web_user");
		expect(allowlist).toHaveProperty("users");
		expect(Object.keys(allowlist.users).length).toBeGreaterThan(0);

		const modelBackends = config.models;
		expect(modelBackends).toHaveProperty("backends");
		expect(modelBackends).toHaveProperty("default");
		expect(modelBackends.backends.length).toBe(1);
		expect(modelBackends.backends[0].provider).toBe("openai-compatible");
		expect(modelBackends.backends[0].base_url).toBe("http://localhost:11434/v1");
		expect(modelBackends.backends[0].api_key).toBe("ollama");
	});

	it("writes a config.js the unified loader accepts without deprecation warnings", async () => {
		await runInit({ ollama: true, withSync: true, withMcp: true, configDir: tempDir });
		const { collectConfigWarnings, loadRequiredConfigs, loadOptionalConfigs } =
			await import("@bound/core");
		const { allowlistSchema, modelBackendsSchema } = await import("@bound/shared");
		const result = await loadRequiredConfigs(tempDir, allowlistSchema, modelBackendsSchema);
		expect(result.ok).toBe(true);
		const optional = await loadOptionalConfigs(tempDir);
		expect(optional.sync?.ok).toBe(true);
		expect(optional.mcp?.ok).toBe(true);
		expect(await collectConfigWarnings(tempDir)).toEqual([]);
	});

	it("does not overwrite a legacy allowlist.json without --force", async () => {
		writeFileSync(join(tempDir, "allowlist.json"), "{}\n");
		await runInit({ ollama: true, configDir: tempDir });
		expect(existsSync(join(tempDir, "config.js"))).toBe(false);
	});

	it("does not overwrite existing config without --force flag", async () => {
		// First init
		await runInit({
			ollama: true,
			configDir: tempDir,
		});

		const configPath = join(tempDir, "config.js");
		const originalContent = readFileSync(configPath, "utf-8");

		// Second init should not overwrite
		await runInit({
			ollama: true,
			configDir: tempDir,
		});

		const finalContent = readFileSync(configPath, "utf-8");
		expect(finalContent).toBe(originalContent);
	});

	it("overwrites existing config with --force flag", async () => {
		// First init
		await runInit({
			ollama: true,
			name: "user1",
			configDir: tempDir,
		});

		// Second init with force should overwrite
		await runInit({
			ollama: true,
			name: "user2",
			force: true,
			configDir: tempDir,
		});

		const allowlist = readUnified(tempDir).allowlist;

		// The operator name should be updated
		expect(allowlist.default_web_user).toBe("user2");
	});

	it("adds a sync section to config.js with --with-sync", async () => {
		await runInit({
			ollama: true,
			withSync: true,
			configDir: tempDir,
		});

		expect(existsSync(join(tempDir, "sync.json"))).toBe(false);
		const sync = readUnified(tempDir).sync;

		expect(sync).toHaveProperty("hub");
	});

	it("adds an mcp section to config.js with --with-mcp", async () => {
		await runInit({
			ollama: true,
			withMcp: true,
			configDir: tempDir,
		});

		expect(existsSync(join(tempDir, "mcp.json"))).toBe(false);
		const mcp = readUnified(tempDir).mcp;

		expect(mcp).toHaveProperty("servers");
		expect(Array.isArray(mcp.servers)).toBe(true);
	});

	it("uses custom name with --name flag", async () => {
		await runInit({
			ollama: true,
			name: "custom-operator",
			configDir: tempDir,
		});

		const allowlist = readUnified(tempDir).allowlist;

		expect(allowlist.default_web_user).toBe("custom-operator");
		expect(allowlist.users).toHaveProperty("custom-operator");
	});

	it("creates OpenCode Go preset with --opencode-go", async () => {
		process.env.OPENCODE_API_KEY = "test-key";

		await runInit({
			opencodeGo: true,
			configDir: tempDir,
		});

		const modelBackends = readUnified(tempDir).models;

		expect(modelBackends.backends[0].provider).toBe("opencode-go");
		expect(modelBackends.backends[0].model).toBe("glm-5.1");
		expect(modelBackends.backends[0].base_url).toBe("https://opencode.ai/zen/go/v1");
		expect(modelBackends.backends[0].api_key).toBe("test-key");
	});

	it("creates Anthropic direct preset with --anthropic", async () => {
		process.env.ANTHROPIC_API_KEY = "test-anthropic-key";

		await runInit({
			anthropic: true,
			configDir: tempDir,
		});

		const modelBackends = readUnified(tempDir).models;

		expect(modelBackends.backends[0].provider).toBe("anthropic");
		expect(modelBackends.backends[0].model).toBe("claude-sonnet-4-5");
		expect(modelBackends.backends[0].api_key).toBe("test-anthropic-key");
		// Direct Anthropic uses the SDK default endpoint — no base_url is written.
		expect(modelBackends.backends[0].base_url).toBeUndefined();
		expect(modelBackends.default).toBe("anthropic");
		process.env.ANTHROPIC_API_KEY = undefined;
	});

	it("creates a config-light umans preset with --umans (AC.15)", async () => {
		process.env.UMANS_API_KEY = "sk-umans-test";

		await runInit({
			umans: true,
			configDir: tempDir,
		});

		const modelBackends = readUnified(tempDir).models;

		const b = modelBackends.backends[0];
		expect(b.provider).toBe("umans");
		expect(b.id).toBe("umans");
		expect(b.api_key).toBe("sk-umans-test");
		expect(modelBackends.default).toBe("umans");
		// Config-light: NO model/tier/context_window/base_url/pricing.
		expect(b.model).toBeUndefined();
		expect(b.tier).toBeUndefined();
		expect(b.context_window).toBeUndefined();
		expect(b.base_url).toBeUndefined();
		expect(b.price_per_m_input).toBeUndefined();
		process.env.UMANS_API_KEY = undefined;
	});

	it("creates the Bedrock preset with --bedrock (region set, no base_url/api_key)", async () => {
		await runInit({ bedrock: true, region: "eu-west-1", configDir: tempDir });
		const mb = readUnified(tempDir).models;
		const b = mb.backends[0];
		expect(b.provider).toBe("bedrock");
		expect(b.region).toBe("eu-west-1");
		expect(b.model).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0");
		// Bedrock auths via SigV4 — no api_key, and base_url is suppressed for bedrock.
		expect(b.api_key).toBeUndefined();
		expect(b.base_url).toBeUndefined();
		expect(mb.default).toBe("bedrock");
	});

	it("defaults the Bedrock region to us-east-1 when --region is omitted", async () => {
		await runInit({ bedrock: true, configDir: tempDir });
		const mb = readUnified(tempDir).models;
		expect(mb.backends[0].region).toBe("us-east-1");
	});

	it("creates the Cerebras preset with --cerebras", async () => {
		process.env.CEREBRAS_API_KEY = "cb-key";
		try {
			await runInit({ cerebras: true, configDir: tempDir });
			const mb = readUnified(tempDir).models;
			const b = mb.backends[0];
			expect(b.provider).toBe("cerebras");
			expect(b.base_url).toBe("https://api.cerebras.ai/v1");
			expect(b.api_key).toBe("cb-key");
		} finally {
			process.env.CEREBRAS_API_KEY = undefined;
		}
	});

	it("creates the z.AI preset with --zai", async () => {
		process.env.ZAI_API_KEY = "zai-key";
		try {
			await runInit({ zai: true, configDir: tempDir });
			const mb = readUnified(tempDir).models;
			const b = mb.backends[0];
			expect(b.provider).toBe("zai");
			expect(b.base_url).toBe("https://api.z.ai/api/coding/paas/v4");
			expect(b.api_key).toBe("zai-key");
		} finally {
			process.env.ZAI_API_KEY = undefined;
		}
	});

	it("warns (but still writes config) when a preset's API key env var is absent", async () => {
		// An empty string is falsy under init's `if (!apiKey)` gate, so it drives the
		// same "not found" warning as an absent var without the noDelete lint hit.
		const prior = process.env.CEREBRAS_API_KEY;
		process.env.CEREBRAS_API_KEY = "";
		const warnLines: string[] = [];
		logSpy.mockImplementation((msg?: unknown) => {
			warnLines.push(String(msg ?? ""));
		});
		try {
			await runInit({ cerebras: true, configDir: tempDir });
		} finally {
			if (prior === undefined) {
				process.env.CEREBRAS_API_KEY = "";
			} else {
				process.env.CEREBRAS_API_KEY = prior;
			}
		}
		expect(warnLines.join("\n")).toContain("CEREBRAS_API_KEY not found");
		// Config is still written despite the missing key.
		expect(readUnified(tempDir).models.backends.length).toBe(1);
	});

	it("creates a hub-only config with --hub (empty backends, hub banner)", async () => {
		const banner: string[] = [];
		logSpy.mockImplementation((msg?: unknown) => {
			banner.push(String(msg ?? ""));
		});
		await runInit({ hub: true, configDir: tempDir });
		const mb = readUnified(tempDir).models;
		expect(mb.backends).toEqual([]);
		expect(mb.default).toBe("");
		expect(banner.join("\n")).toContain("Hub initialized successfully!");
	});

	it("configures no local inference when no preset is given", async () => {
		const banner: string[] = [];
		logSpy.mockImplementation((msg?: unknown) => {
			banner.push(String(msg ?? ""));
		});
		await runInit({ name: "solo", configDir: tempDir });
		const config = readUnified(tempDir);
		expect(config.models).toEqual({ backends: [], default: "" });
		expect(config.allowlist.default_web_user).toBe("solo");
		expect(config.sync).toBeUndefined();

		const out = banner.join("\n");
		expect(out).toContain("Local inference: none");
		expect(out).toContain("models section");
		expect(out).toContain("--force");
		expect(out).toContain("http://localhost:3001");
		// Nothing may claim a provider was configured, and this node is not a hub.
		expect(out).not.toContain("Provider:");
		expect(out).not.toContain("llama3");
		expect(out).not.toContain("Hub initialized");
	});

	it("configures a spoke without local inference for --with-sync and no preset", async () => {
		const banner: string[] = [];
		logSpy.mockImplementation((msg?: unknown) => {
			banner.push(String(msg ?? ""));
		});
		await runInit({ withSync: true, configDir: tempDir });
		const config = readUnified(tempDir);
		expect(config.models).toEqual({ backends: [], default: "" });
		expect(config.sync).toEqual({ hub: "primary-host" });

		const out = banner.join("\n");
		expect(out).toContain("Local inference: none");
		expect(out).toContain("sync.hub");
		expect(out).toContain("keyring");
		expect(out).not.toContain("Provider:");
		expect(out).not.toContain("Hub initialized");
	});

	it("writes a preset-free config the unified loader accepts", async () => {
		await runInit({ withSync: true, configDir: tempDir });
		const { collectConfigWarnings, loadRequiredConfigs } = await import("@bound/core");
		const { allowlistSchema, modelBackendsSchema } = await import("@bound/shared");
		const result = await loadRequiredConfigs(tempDir, allowlistSchema, modelBackendsSchema);
		expect(result.ok).toBe(true);
		expect(await collectConfigWarnings(tempDir)).toEqual([]);
	});

	it("leaves an existing config untouched when rerun without a preset", async () => {
		await runInit({ ollama: true, configDir: tempDir });
		const before = readFileSync(join(tempDir, "config.js"), "utf-8");
		await runInit({ configDir: tempDir });
		expect(readFileSync(join(tempDir, "config.js"), "utf-8")).toBe(before);
	});
});

describe("bound init sync PSK policy (#427)", () => {
	let root: string;
	let configDir: string;
	let lines: string[];
	let logSpy: ReturnType<typeof spyOn<Console, "log">>;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-init-psk-"));
		configDir = join(root, "config");
		lines = [];
		logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			lines.push(args.map(String).join(" "));
		});
	});

	afterEach(async () => {
		logSpy.mockRestore();
		await cleanupTmpDir(root);
	});

	it("states the suite and that PSK is disabled by default with --with-sync", async () => {
		await runInit({ ollama: true, withSync: true, configDir });
		const out = lines.join("\n");
		expect(out).toContain("Sync crypto suite: mlkem1024-mldsa87");
		expect(out).toContain("PSK policy: disabled (optional)");
		expect(out).toContain("boundctl keygen --psk");
		expect(existsSync(join(root, "data", "host.psk"))).toBe(false);
	});

	it("generates a 0600 host.psk with --with-psk and prints it exactly once", async () => {
		await runInit({ ollama: true, withSync: true, withPsk: true, configDir });
		const pskPath = join(root, "data", "host.psk");
		expect(existsSync(pskPath)).toBe(true);
		if (process.platform !== "win32") expect(statSync(pskPath).mode & 0o777).toBe(0o600);
		const value = readFileSync(pskPath, "utf-8").trim();
		expect(Buffer.from(value, "base64").length).toBe(32);
		const out = lines.join("\n");
		expect(out).toContain("PSK policy: enabled");
		expect(out).toContain("psk.peers.<this host's site_id> in the hub's config.{js,json}");
		expect(out).not.toContain("psk.json");
		expect(out.split(value).length - 1).toBe(1);
	});

	it("generates host.psk for a spoke without a backend preset", async () => {
		await runInit({ withSync: true, withPsk: true, configDir });
		expect(existsSync(join(root, "data", "host.psk"))).toBe(true);
		expect(lines.join("\n")).toContain("PSK policy: enabled");
		expect(readUnified(configDir).models).toEqual({ backends: [], default: "" });
	});

	it("rejects --with-psk without --with-sync or on a hub", async () => {
		await expect(runInit({ ollama: true, withPsk: true, configDir })).rejects.toThrow(
			"--with-psk requires --with-sync",
		);
		await expect(
			runInit({ hub: true, withSync: true, withPsk: true, configDir, force: true }),
		).rejects.toThrow("spoke-only");
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KeyringConfig, Logger, ModelBackendsConfig } from "@bound/shared";
import { keyringSchema } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import type { KeyManager } from "@bound/sync";

// Test type for AppContext used in unit tests
interface TestAppContext {
	logger: Logger;
	optionalConfig: Record<string, { ok: boolean; value?: unknown; error?: unknown }>;
	config?: {
		modelBackends?: ModelBackendsConfig;
		allowlist?: unknown;
	};
}

// Mock logger for testing
class TestLogger {
	logs: Array<{ level: string; message: string; details?: unknown }> = [];

	info(message: string, details?: unknown) {
		this.logs.push({ level: "info", message, details });
	}

	warn(message: string, details?: unknown) {
		this.logs.push({ level: "warn", message, details });
	}

	error(message: string, details?: unknown) {
		this.logs.push({ level: "error", message, details });
	}

	debug(message: string, details?: unknown) {
		this.logs.push({ level: "debug", message, details });
	}

	getMessages(level?: string): string[] {
		return this.logs.filter((l) => !level || l.level === level).map((l) => l.message);
	}
}

describe("SIGHUP handler", () => {
	let tempDir: string;
	let testLogger: TestLogger;

	beforeEach(() => {
		// Use the OS temp dir so test directories don't litter the repo root.
		tempDir = mkdtempSync(join(tmpdir(), "bound-sighup-test-"));
		testLogger = new TestLogger();
	});

	afterEach(async () => {
		await cleanupTmpDir(tempDir);
	});

	it("registerSighupHandler returns an unregister that removes exactly its listener", async () => {
		const { registerSighupHandler } = await import("../sighup.js");
		const before = process.listenerCount("SIGHUP");
		const unregister = registerSighupHandler({
			appContext: { logger: testLogger, optionalConfig: {} } as never,
			configDir: tempDir,
			logger: testLogger as unknown as Logger,
		} as never);
		expect(process.listenerCount("SIGHUP")).toBe(before + 1);
		unregister();
		expect(process.listenerCount("SIGHUP")).toBe(before);
		unregister();
		expect(process.listenerCount("SIGHUP")).toBe(before);
	});

	it("AC12.1: reloads optional configs and updates appContext", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		// Create config files with minimal valid JSON (will be caught by schema validation)
		writeFileSync(join(tempDir, "sync.json"), JSON.stringify({ hub: "http://hub" }));
		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify({ hosts: {} }));

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
		};

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
		});

		// Verify configs were loaded (only those created files will be in the result)
		expect(mockAppContext.optionalConfig.sync?.ok).toBe(true);
		expect(mockAppContext.optionalConfig.keyring?.ok).toBe(true);
	});

	it("reloads sections from config.json and warns about shadowed legacy files", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		writeFileSync(
			join(tempDir, "config.json"),
			JSON.stringify({ sync: { hub: "http://unified" }, memory: { pinned_count_cap: 4 } }),
		);
		writeFileSync(join(tempDir, "sync.json"), JSON.stringify({ hub: "http://legacy" }));
		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify({ hosts: {} }));
		const mockAppContext: TestAppContext = { logger: testLogger, optionalConfig: {} };

		await reloadConfigs({ appContext: mockAppContext, configDir: tempDir, logger: testLogger });

		expect(mockAppContext.optionalConfig.sync?.value).toMatchObject({ hub: "http://unified" });
		expect(mockAppContext.optionalConfig.memory?.value).toMatchObject({ pinned_count_cap: 4 });
		expect(mockAppContext.optionalConfig.keyring?.ok).toBe(true);
		const warnings = testLogger.getMessages("warn").join("\n");
		expect(warnings).toContain('config.json defines "sync"; ignoring legacy sync.json');
		expect(warnings).toContain("keyring.json is deprecated");

		writeFileSync(
			join(tempDir, "config.json"),
			JSON.stringify({ sync: { hub: "http://unified-2" } }),
		);
		await reloadConfigs({ appContext: mockAppContext, configDir: tempDir, logger: testLogger });
		expect(mockAppContext.optionalConfig.sync?.value).toMatchObject({ hub: "http://unified-2" });
	});

	it("warns and ignores a crypto_suite change on reload (suite is latched at boot)", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		writeFileSync(
			join(tempDir, "sync.json"),
			JSON.stringify({ hub: "http://hub", crypto_suite: "mlkem1024-mldsa87" }),
		);
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				sync: { ok: true, value: { hub: "http://hub", crypto_suite: "booted-suite" as never } },
			},
		};

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
		} as never);

		expect(
			(mockAppContext.optionalConfig.sync?.value as { crypto_suite: string }).crypto_suite,
		).toBe("booted-suite");
		expect(testLogger.getMessages("warn").some((m) => m.includes("crypto_suite changed"))).toBe(
			true,
		);
	});

	it("AC12.2: calls keyManager.reloadKeyring when keyring changed", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCalled = false;
		let receivedKeyring: KeyringConfig | null = null;
		const mockKeyManager: Partial<KeyManager> = {
			async reloadKeyring(newKeyring: KeyringConfig) {
				reloadCalled = true;
				receivedKeyring = newKeyring;
				return [];
			},
		};

		// Initial state has empty keyring
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				keyring: {
					ok: true,
					value: { hosts: {} },
				},
			},
		};

		// New keyring with a peer should trigger reloadKeyring
		writeFileSync(
			join(tempDir, "keyring.json"),
			JSON.stringify({
				hosts: { peer1: { public_keys: { "ml-dsa-87": "test" }, url: "http://peer1:8080" } },
			}),
		);

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			keyManager: mockKeyManager,
			logger: testLogger,
		});

		// Verify KeyManager.reloadKeyring was called with the new keyring
		expect(reloadCalled).toBe(true);
		expect(receivedKeyring?.hosts.peer1).toBeTruthy();
	});

	it("AC12.3: skips keyring reload when keyring unchanged", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCount = 0;
		const mockKeyManager: Partial<KeyManager> = {
			async reloadKeyring() {
				reloadCount++;
				return [];
			},
		};

		const keyringValue = {
			hosts: { peer1: { public_keys: { "ml-dsa-87": "test" }, url: "http://peer1:8080" } },
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				keyring: {
					ok: true,
					value: keyringSchema.parse(keyringValue),
				},
			},
		};

		// Same keyring as before (no changes)
		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify(keyringValue));

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			keyManager: mockKeyManager,
			logger: testLogger,
		});

		// keyManager.reloadKeyring should NOT have been called (config unchanged)
		expect(reloadCount).toBe(0);
	});

	it("AC12.4: removed peers evicted from keyManager", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCalled = false;
		let receivedKeyring: KeyringConfig | null = null;
		const mockKeyManager: Partial<KeyManager> = {
			async reloadKeyring(newKeyring: KeyringConfig) {
				reloadCalled = true;
				receivedKeyring = newKeyring;
				return ["peer_b"];
			},
		};

		// Initial state has peers A and B
		const keyringWithBoth = {
			hosts: {
				peer_a: { public_keys: { "ml-dsa-87": "dGVzdGE=" }, url: "http://peer_a:8080" },
				peer_b: { public_keys: { "ml-dsa-87": "dGVzdGI=" }, url: "http://peer_b:8080" },
			},
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				keyring: {
					ok: true,
					value: keyringSchema.parse(keyringWithBoth),
				},
			},
		};

		// Reload with only peer A (peer B removed)
		const keyringWithoutB = {
			hosts: {
				peer_a: { public_keys: { "ml-dsa-87": "dGVzdGE=" }, url: "http://peer_a:8080" },
			},
		};

		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify(keyringWithoutB));

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			keyManager: mockKeyManager,
			logger: testLogger,
		});

		// Verify KeyManager.reloadKeyring was called with reduced keyring
		expect(reloadCalled).toBe(true);
		expect(receivedKeyring?.hosts.peer_a).toBeTruthy();
		expect(receivedKeyring?.hosts.peer_b).toBeUndefined();
		// Verify appContext was updated to the reduced keyring
		expect(mockAppContext.optionalConfig.keyring.value.hosts.peer_b).toBeUndefined();
	});

	it("AC12.5: bad config file is non-fatal, keeps previous value", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				sync: {
					ok: true,
					value: { hub: "http://hub" },
				},
			},
		};

		// Write invalid JSON to sync.json
		writeFileSync(join(tempDir, "sync.json"), "{ invalid json");

		// Create a valid keyring file
		writeFileSync(
			join(tempDir, "keyring.json"),
			JSON.stringify({
				hosts: { peer1: { public_keys: { "ml-dsa-87": "test" }, url: "http://peer1:8080" } },
			}),
		);

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
		});

		// Verify sync config is unchanged (previous value kept due to error)
		expect(mockAppContext.optionalConfig.sync?.ok).toBe(true);
		expect(mockAppContext.optionalConfig.sync?.value.hub).toBe("http://hub");

		// Verify keyring was still updated
		expect(mockAppContext.optionalConfig.keyring?.ok).toBe(true);

		// Verify error was logged
		const errors = testLogger.getMessages("error");
		expect(errors.some((e) => e.includes("sync"))).toBe(true);
	});

	it("calls mcpReload callback when mcp config changes", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCalled = false;
		let receivedOldConfig: unknown = null;
		let receivedNewConfig: unknown = null;

		const mcpValue = {
			servers: [{ name: "old-server", command: "echo", transport: "stdio" }],
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				mcp: { ok: true, value: mcpValue },
			},
		};

		// Write new mcp.json with a different server
		const newMcpValue = {
			servers: [{ name: "new-server", command: "test", transport: "stdio" }],
		};
		writeFileSync(join(tempDir, "mcp.json"), JSON.stringify(newMcpValue));

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onMcpConfigChanged: async (oldConfig, newConfig) => {
				reloadCalled = true;
				receivedOldConfig = oldConfig;
				receivedNewConfig = newConfig;
			},
		});

		expect(reloadCalled).toBe(true);
		expect((receivedOldConfig as { servers: unknown[] }).servers).toHaveLength(1);
		expect((receivedNewConfig as { servers: unknown[] }).servers).toHaveLength(1);
	});

	it("does not call mcpReload when mcp config unchanged", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCalled = false;

		// Key order must match Zod parse output: discriminant (transport) comes
		// before extension fields (command) in discriminatedUnion parsing.
		const mcpValue = {
			servers: [{ name: "server", transport: "stdio", command: "echo" }],
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				mcp: { ok: true, value: mcpValue },
			},
		};

		// Write same mcp.json (Zod will parse to same key order)
		writeFileSync(join(tempDir, "mcp.json"), JSON.stringify(mcpValue));

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onMcpConfigChanged: async () => {
				reloadCalled = true;
			},
		});

		expect(reloadCalled).toBe(false);
	});

	it("reloads model_backends.js and updates appContext.config.modelBackends", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		const initialBackends: ModelBackendsConfig = {
			backends: [
				{
					id: "old",
					provider: "openai-compatible",
					model: "llama3",
					base_url: "http://localhost:11434",
					api_key: "test",
					context_window: 4096,
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
			],
			default: "old",
		};

		const newBackends = {
			backends: [
				{
					id: "new",
					provider: "openai-compatible",
					model: "llama4",
					base_url: "http://localhost:11434",
					api_key: "test",
					context_window: 8192,
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
			],
			default: "new",
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: initialBackends },
		};

		writeFileSync(
			join(tempDir, "model_backends.js"),
			`export default ${JSON.stringify(newBackends)};`,
		);

		let callbackInvoked = false;
		let receivedNew: ModelBackendsConfig | null = null;
		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onModelBackendsChanged: async (_old, next) => {
				callbackInvoked = true;
				receivedNew = next;
			},
		});

		expect(callbackInvoked).toBe(true);
		expect(receivedNew?.default).toBe("new");
		expect(mockAppContext.config?.modelBackends?.default).toBe("new");
		expect(mockAppContext.config?.modelBackends?.backends[0].id).toBe("new");
	});

	it("switches from JSON fallback to a newly-created JavaScript override on reload", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const jsonBackends = {
			backends: [
				{
					id: "json",
					provider: "openai-compatible",
					model: "llama3",
					base_url: "http://localhost:11434",
					context_window: 4096,
				},
			],
			default: "json",
		};
		writeFileSync(join(tempDir, "model_backends.json"), JSON.stringify(jsonBackends));
		const { loadModelBackendsConfig } = await import("@bound/agent");
		const currentBackends = await loadModelBackendsConfig(tempDir);
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: currentBackends },
		};

		writeFileSync(
			join(tempDir, "model_backends.js"),
			`export default { backends: [{ id: "js", provider: "openai-compatible", model: "llama4", base_url: "http://localhost:11434", context_window: 8192 }], default: "js" };`,
		);

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
		});

		expect(mockAppContext.config?.modelBackends?.default).toBe("js");
	});

	it("does not invoke onModelBackendsChanged when model_backends.js is unchanged", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		const backends: ModelBackendsConfig = {
			backends: [
				{
					id: "same",
					provider: "openai-compatible",
					model: "llama3",
					base_url: "http://localhost:11434",
					api_key: "test",
					context_window: 4096,
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
			],
			default: "same",
		};

		writeFileSync(
			join(tempDir, "model_backends.js"),
			`export default ${JSON.stringify(backends)};`,
		);
		const { loadModelBackendsConfig } = await import("@bound/agent");
		const currentBackends = await loadModelBackendsConfig(tempDir);
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: currentBackends },
		};

		// Rewriting the identical module must not publish a candidate.
		writeFileSync(
			join(tempDir, "model_backends.js"),
			`export default ${JSON.stringify(backends)};`,
		);

		let callbackInvoked = false;
		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onModelBackendsChanged: async () => {
				callbackInvoked = true;
			},
		});

		expect(callbackInvoked).toBe(false);
	});

	it("keeps previous model_backends and does not invoke the router callback when model_backends.js is malformed", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		const priorBackends: ModelBackendsConfig = {
			backends: [
				{
					id: "prior",
					provider: "openai-compatible",
					model: "llama3",
					base_url: "http://localhost:11434",
					api_key: "test",
					context_window: 4096,
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
			],
			default: "prior",
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: priorBackends },
		};

		writeFileSync(join(tempDir, "model_backends.js"), "export default { not valid javascript");

		let callbackInvoked = false;
		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onModelBackendsChanged: async () => {
				callbackInvoked = true;
			},
		});

		// Prior value retained, callback not invoked, error logged.
		expect(mockAppContext.config?.modelBackends?.default).toBe("prior");
		expect(callbackInvoked).toBe(false);
		const errors = testLogger.getMessages("error");
		expect(errors.some((e) => e.includes("model_backends"))).toBe(true);
	});

	it("keeps appContext.config unchanged when the router rejects a valid JS candidate", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const priorBackends: ModelBackendsConfig = {
			backends: [
				{
					id: "prior",
					provider: "openai-compatible",
					model: "llama3",
					base_url: "http://localhost:11434",
					context_window: 4096,
					price_per_m_input: 0,
					price_per_m_output: 0,
				},
			],
			default: "prior",
		};
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: priorBackends },
		};

		writeFileSync(
			join(tempDir, "model_backends.js"),
			`export default { default: "candidate", backends: [{ id: "candidate", provider: "openai-compatible", model: "llama4", base_url: "http://localhost:11434", context_window: 8192, price() { return 4; } }] };`,
		);

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onModelBackendsChanged: async () => {
				throw new Error("router rejected candidate");
			},
		});

		expect(mockAppContext.config?.modelBackends).toBe(priorBackends);
		expect(mockAppContext.config?.modelBackends?.default).toBe("prior");
		expect(
			testLogger.getMessages("error").some((message) => message.includes("model_backends")),
		).toBe(true);
	});

	it("AC12.6: concurrent reloads handled gracefully", async () => {
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
		};

		writeFileSync(join(tempDir, "sync.json"), JSON.stringify({ hub: "http://hub" }));

		const config = {
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			delayMs: 50, // Inject delay to force both calls to overlap during work
		};

		// Import the module
		const { reloadConfigs } = await import("../sighup.js");

		// Start two reloads concurrently via Promise.all
		// The delayMs will cause both to be running simultaneously during the work phase
		// The second call will check reloadInProgress while the first is still running
		const [result1, result2] = await Promise.all([reloadConfigs(config), reloadConfigs(config)]);

		// Both should complete successfully (one does work, one skips due to guard)
		expect(result1).toBeUndefined();
		expect(result2).toBeUndefined();

		// Verify the guard worked by checking message counts
		const infoLogs = testLogger.getMessages("info");
		const reloadingLogs = infoLogs.filter((m) => m.includes("Reloading optional configs"));

		const warnLogs = testLogger.getMessages("warn");
		const skipLogs = warnLogs.filter((m) => m.includes("reload already in progress"));

		// With the delay, second call should definitely see reloadInProgress as true
		// and log the skip message
		expect(skipLogs.length).toBe(1);
		// Only first call should log "Reloading"
		expect(reloadingLogs.length).toBe(1);
	});

	it("calls onKeyringChanged callback when keyring changes", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let reloadCalled = false;
		const mockKeyManager: Partial<KeyManager> = {
			async reloadKeyring() {
				return [];
			},
		};

		let callbackSiteIds: string[] = [];
		const onKeyringChanged = (newKeyring: KeyringConfig) => {
			reloadCalled = true;
			callbackSiteIds = Object.keys(newKeyring.hosts);
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				keyring: { ok: true, value: { hosts: {} } },
			},
		};

		writeFileSync(
			join(tempDir, "keyring.json"),
			JSON.stringify({
				hosts: {
					peer1: { public_keys: { "ml-dsa-87": "aaaa" }, url: "http://peer1:8080" },
					peer2: { public_keys: { "ml-dsa-87": "bbbb" }, url: "http://peer2:8080" },
				},
			}),
		);

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			keyManager: mockKeyManager,
			logger: testLogger,
			onKeyringChanged,
		});

		expect(reloadCalled).toBe(true);
		expect(callbackSiteIds).toContain("peer1");
		expect(callbackSiteIds).toContain("peer2");
	});

	it("does not call onKeyringChanged when keyring is unchanged", async () => {
		const { reloadConfigs } = await import("../sighup.js");

		let callCount = 0;
		const mockKeyManager: Partial<KeyManager> = {
			async reloadKeyring() {
				return [];
			},
		};

		const keyringValue = {
			hosts: { peer1: { public_keys: { "ml-dsa-87": "aaaa" }, url: "http://peer1:8080" } },
		};

		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {
				keyring: { ok: true, value: keyringSchema.parse(keyringValue) },
			},
		};

		// Same keyring as stored
		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify(keyringValue));

		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			keyManager: mockKeyManager,
			logger: testLogger,
			onKeyringChanged: (_newKeyring) => {
				callCount++;
			},
		});

		expect(callCount).toBe(0);
	});
});

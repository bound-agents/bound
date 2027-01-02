import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	listSyncRecoveryVerificationFailures,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import type { KeyringConfig, Logger, ModelBackendsConfig } from "@bound/shared";
import { keyringSchema } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair, KeyManager } from "@bound/sync";

async function captureSighup(
	config: Parameters<typeof import("../sighup.js").registerSighupHandler>[0],
	shutdownTimeoutMs?: number,
) {
	const { registerSighupHandler } = await import("../sighup.js");
	const before = new Set(process.listeners("SIGHUP"));
	const unregister = registerSighupHandler(config, shutdownTimeoutMs);
	const signal = process.listeners("SIGHUP").find((listener) => !before.has(listener)) as
		(() => Promise<void>) | undefined;
	if (!signal) {
		unregister();
		throw new Error("expected a SIGHUP listener");
	}
	return { signal, unregister };
}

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
		using db = new Database(join(tempDir, "bound.db"));
		applySchema(db);
		setSyncRecoveryVerificationFailure(db, "peer_a", "deadline-exceeded");
		setSyncRecoveryVerificationFailure(db, "peer_b", "deadline-exceeded");
		const gap = "2026-01-01T00:00:00.000Z_0000_hub";
		db.run("INSERT INTO sync_recovery_obligations VALUES ('peer_a', ?, ?), ('peer_b', ?, ?)", [
			gap,
			gap,
			gap,
			gap,
		]);
		db.run(
			"INSERT INTO sync_recovery_retry (peer_site_id, first_missed_hlc, pruned_through_hlc, reason, failure_count, failed_at_ms) VALUES ('peer_a', ?, ?, 'digest-mismatch', 1, 1000), ('peer_b', ?, ?, 'cancelled', 2, 1000)",
			[gap, gap, gap, gap],
		);
		db.run(
			"INSERT INTO sync_recovery_transfer (peer_site_id, first_missed_hlc, pruned_through_hlc, status) VALUES ('peer_a', ?, ?, 'complete'), ('peer_b', ?, ?, 'timeout')",
			[gap, gap, gap, gap],
		);

		// Initial state has peers A and B
		const keyringWithBoth = {
			hosts: {
				peer_a: { public_keys: { "ml-dsa-87": "dGVzdGE=" }, url: "http://peer_a:8080" },
				peer_b: { public_keys: { "ml-dsa-87": "dGVzdGI=" }, url: "http://peer_b:8080" },
			},
		};

		const mockAppContext = {
			db,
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
		expect(listSyncRecoveryVerificationFailures(db)).toEqual([
			{ peer_site_id: "peer_a", reason: "deadline-exceeded" },
		]);
		expect(db.query("SELECT peer_site_id FROM sync_recovery_retry").all()).toEqual([
			{ peer_site_id: "peer_a" },
		]);
		expect(db.query("SELECT peer_site_id, status FROM sync_recovery_transfer").all()).toEqual([
			{ peer_site_id: "peer_a", status: "complete" },
		]);
		expect(
			db.query("SELECT * FROM sync_recovery_timeout_epochs WHERE peer_site_id = 'peer_b'").get(),
		).toBeNull();
		expect(
			db
				.query(
					"SELECT pruned_through_hlc FROM sync_recovery_obligations WHERE peer_site_id = 'peer_b'",
				)
				.get(),
		).toEqual({
			pruned_through_hlc: gap,
		});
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

	it("retries a rejected MCP apply on unchanged input, then skips it after success", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const oldConfig = { servers: [] };
		const next = { servers: [{ name: "server", transport: "stdio", command: "echo" }] };
		writeFileSync(join(tempDir, "mcp.json"), JSON.stringify(next));
		const logger = testLogger as unknown as Logger;
		const config = {
			appContext: { optionalConfig: { mcp: { ok: true, value: oldConfig } }, logger } as never,
			configDir: tempDir,
			logger,
			onMcpConfigChanged: async (old: unknown, candidate: unknown) => {
				calls.push([old, candidate]);
				if (calls.length === 1) throw new Error("apply failed");
			},
		};
		const calls: unknown[][] = [];
		await reloadConfigs(config);
		await reloadConfigs(config);
		await reloadConfigs(config);
		expect(calls).toEqual([
			[oldConfig, next],
			[oldConfig, next],
		]);
	});

	it("stops signals immediately but waits for the active pass to reach and finish MCP apply", async () => {
		writeFileSync(join(tempDir, "config.json"), JSON.stringify({ mcp: { servers: [] } }));
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const order: string[] = [];
		const logger = testLogger as unknown as Logger;
		const handler = await captureSighup({
			appContext: { optionalConfig: {}, logger } as never,
			configDir: tempDir,
			logger,
			onReloadStart: () => started.resolve(),
			onMcpConfigChanged: async () => {
				await release.promise;
				order.push("apply");
			},
		});
		const pass = handler.signal();
		await started.promise;
		handler.signal();
		const stop = Promise.resolve(handler.unregister()).then(() => order.push("teardown"));
		release.resolve();
		await Promise.all([pass, stop]);
		expect(order).toEqual(["apply", "teardown"]);
		expect(
			testLogger.getMessages("info").filter((m) => m === "Reloading optional configs..."),
		).toHaveLength(1);
	});

	it("bounds shutdown and fences a stalled pass from later callbacks", async () => {
		writeFileSync(
			join(tempDir, "config.json"),
			JSON.stringify({ mcp: { servers: [] }, sync: { ws: {} } }),
		);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const logger = testLogger as unknown as Logger;
		let syncApplies = 0;
		const handler = await captureSighup(
			{
				appContext: { optionalConfig: {}, logger } as never,
				configDir: tempDir,
				logger,
				onMcpConfigChanged: async () => {
					entered.resolve();
					await release.promise;
				},
				onWsConfigChanged: async () => {
					syncApplies++;
				},
			},
			0,
		);
		const pass = handler.signal();
		try {
			await entered.promise;
			await handler.unregister();
			expect(testLogger.getMessages("warn")).toContain(
				"Timed out waiting for active SIGHUP config reload on shutdown",
			);
		} finally {
			release.resolve();
			await pass;
			await handler.unregister();
		}
		expect(syncApplies).toBe(0);
	});

	it.each(["before apply", "after keyring swap"] as const)(
		"keeps sync credentials and session closing consistent on shutdown abort %s",
		async (abortAt) => {
			const { reloadConfigs } = await import("../sighup.js");
			const local = await ensureKeypair(join(tempDir, "local"));
			const peer = await ensureKeypair(join(tempDir, "peer"));
			const id = peer.siteId;
			const oldKeyring = keyringSchema.parse({
				hosts: {
					[id]: {
						public_keys: { "ml-dsa-87": encodeKeyringPublicKey(peer) },
						url: "http://peer.invalid",
					},
				},
			});
			const oldPsk = new Uint8Array(32).fill(1);
			const oldPskConfig = { peers: { [id]: Buffer.from(oldPsk).toString("base64") } };
			const next = { keyring: { hosts: {} }, psk: { peers: {} } };
			writeFileSync(join(tempDir, "config.json"), JSON.stringify(next));

			const shutdown = new AbortController();
			const keyManager = new KeyManager(local, local.siteId);
			await keyManager.init(oldKeyring);
			keyManager.setPsks(new Map([[id, oldPsk]]));
			const oldFingerprint = keyManager.getFingerprint(id);
			expect(oldFingerprint).not.toBeNull();
			const reloadKeyring = keyManager.reloadKeyring.bind(keyManager);
			keyManager.reloadKeyring = async (keyring) => {
				const changed = await reloadKeyring(keyring);
				if (abortAt === "after keyring swap") shutdown.abort();
				return changed;
			};

			const logger = testLogger as unknown as Logger;
			const appContext: TestAppContext = {
				logger,
				optionalConfig: {
					keyring: { ok: true, value: oldKeyring },
					psk: { ok: true, value: oldPskConfig },
				},
			};
			const snapshot = () => ({
				fingerprint: keyManager.getFingerprint(id),
				psk: keyManager.getPsk(id),
				keyringConfig: appContext.optionalConfig.keyring?.value,
				pskConfig: appContext.optionalConfig.psk?.value,
			});
			const closed: unknown[] = [];
			await reloadConfigs(
				{
					appContext: appContext as never,
					configDir: tempDir,
					logger,
					keyManager,
					loadPsks: () => {
						if (abortAt === "before apply") shutdown.abort();
						return new Map();
					},
					onPeerCredentialsChanged: (affected, changedPsks) => {
						closed.push({ affected, changedPsks, ...snapshot() });
					},
				},
				shutdown.signal,
			);

			expect(shutdown.signal.aborted).toBe(true);
			if (abortAt === "before apply") {
				expect(snapshot()).toEqual({
					fingerprint: oldFingerprint,
					psk: oldPsk,
					keyringConfig: oldKeyring,
					pskConfig: oldPskConfig,
				});
				expect(closed).toEqual([]);
			} else {
				const applied = {
					fingerprint: null,
					psk: null,
					keyringConfig: next.keyring,
					pskConfig: next.psk,
				};
				expect(snapshot()).toEqual(applied);
				expect(closed).toEqual([{ affected: [id], changedPsks: [id], ...applied }]);
			}
		},
	);

	it.each(["added", "removed"] as const)(
		"applies a peer url being %s without closing its session",
		async (change) => {
			const { reloadConfigs } = await import("../sighup.js");
			const local = await ensureKeypair(join(tempDir, "local"));
			const peer = await ensureKeypair(join(tempDir, "peer"));
			const id = peer.siteId;
			const entry = { public_keys: { "ml-dsa-87": encodeKeyringPublicKey(peer) } };
			const inbound = keyringSchema.parse({ hosts: { [id]: entry } });
			const withUrl = keyringSchema.parse({
				hosts: { [id]: { ...entry, url: "http://peer.invalid" } },
			});
			const [before, after] = change === "added" ? [inbound, withUrl] : [withUrl, inbound];
			writeFileSync(join(tempDir, "config.json"), JSON.stringify({ keyring: after }));

			const keyManager = new KeyManager(local, local.siteId);
			await keyManager.init(before);
			const signingKey = keyManager.getPeerSigningKey(id);
			expect(signingKey).not.toBeNull();

			const logger = testLogger as unknown as Logger;
			const appContext: TestAppContext = {
				logger,
				optionalConfig: { keyring: { ok: true, value: before } },
			};
			const closed: string[][] = [];
			await reloadConfigs({
				appContext: appContext as never,
				configDir: tempDir,
				logger,
				keyManager,
				onPeerCredentialsChanged: (affected) => closed.push([...affected]),
			});

			expect(appContext.optionalConfig.keyring?.value).toStrictEqual(after);
			// The handshake compares this by identity, so the same object must survive.
			expect(keyManager.getPeerSigningKey(id)).toBe(signingKey);
			expect(closed).toEqual([]);
		},
	);

	it("publishes model_backends.js to appContext even if shutdown aborts during the router rebuild", async () => {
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

		const shutdown = new AbortController();
		let receivedNew: ModelBackendsConfig | null = null;
		await reloadConfigs(
			{
				appContext: mockAppContext,
				configDir: tempDir,
				logger: testLogger,
				onModelBackendsChanged: async (_old, next) => {
					receivedNew = next;
					shutdown.abort();
				},
			},
			shutdown.signal,
		);

		expect(shutdown.signal.aborted).toBe(true);
		expect(receivedNew?.default).toBe("new");
		expect(mockAppContext.config?.modelBackends?.default).toBe("new");
		expect(mockAppContext.config?.modelBackends?.backends[0].id).toBe("new");
	});

	it("warns once per reload that defaults.effort is ignored, and still reloads", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const backend = {
			id: "a",
			provider: "openai-compatible",
			model: "llama3",
			base_url: "http://localhost:11434",
			context_window: 4096,
		};
		writeFileSync(
			join(tempDir, "model_backends.json"),
			JSON.stringify({ backends: [backend], default: "a" }),
		);
		const { loadModelBackendsConfig } = await import("@bound/agent");
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: {},
			config: { modelBackends: await loadModelBackendsConfig(tempDir) },
		};
		writeFileSync(
			join(tempDir, "model_backends.json"),
			JSON.stringify({
				backends: [backend],
				default: "a",
				defaults: { effort: "medium", cache_ttl: "1h" },
			}),
		);
		await reloadConfigs({ appContext: mockAppContext, configDir: tempDir, logger: testLogger });
		const ignored = testLogger
			.getMessages("warn")
			.filter((m) => m.includes('"defaults.effort" is ignored'));
		expect(ignored).toHaveLength(1);
		expect(mockAppContext.config?.modelBackends?.defaults?.cache_ttl).toBe("1h");
		expect(testLogger.getMessages("error")).toEqual([]);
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

	it.each(["success", "failure", "shutdown"] as const)(
		"AC12.6: coalesces SIGHUPs after the active reload reads the keyring (%s)",
		async (outcome) => {
			const { registerSighupHandler } = await import("../sighup.js");
			const local = await ensureKeypair(join(tempDir, "local"));
			const peer = await ensureKeypair(join(tempDir, "peer"));
			const keyring = keyringSchema.parse({
				hosts: {
					[peer.siteId]: {
						public_keys: { "ml-dsa-87": encodeKeyringPublicKey(peer) },
						url: "http://peer.invalid",
					},
				},
			});
			const keyManager = new KeyManager(local, local.siteId);
			await keyManager.init(keyring);
			const appContext: TestAppContext = {
				logger: testLogger,
				optionalConfig: { keyring: { ok: true, value: keyring } },
			};
			const writeConfig = (nextKeyring: KeyringConfig, cap: number) => {
				writeFileSync(
					join(tempDir, "config.json"),
					JSON.stringify({
						keyring: nextKeyring,
						mcp: { servers: [] },
						memory: { pinned_count_cap: cap },
					}),
				);
			};
			writeConfig(keyring, 4);

			const readFinished = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const order: string[] = [];
			const disconnected: string[][] = [];
			const before = new Set(process.listeners("SIGHUP"));
			const unregister = registerSighupHandler({
				appContext: appContext as never,
				configDir: tempDir,
				logger: testLogger as unknown as Logger,
				keyManager,
				onReloadStart: () => order.push("start"),
				onMcpConfigChanged: async () => {
					readFinished.resolve();
					await release.promise;
					order.push("callback settled");
					if (outcome === "failure" && order.filter((step) => step === "start").length === 1) {
						throw new Error("MCP reload failed in test");
					}
				},
				onPeerCredentialsChanged: (ids) => disconnected.push(ids),
			});
			const signal = process.listeners("SIGHUP").find((listener) => !before.has(listener)) as
				(() => Promise<void>) | undefined;
			let active: Promise<void> | undefined;
			let overlapping: Promise<void>[] = [];
			try {
				if (!signal) throw new Error("expected a SIGHUP listener");
				active = signal();
				await readFinished.promise;
				writeConfig({ hosts: {} }, 5);
				overlapping = [signal(), signal(), signal()];
				expect(
					testLogger.getMessages("info").filter((message) => message.includes("queued")),
				).toEqual(["SIGHUP queued a config reload behind the active pass"]);
				expect(order).toEqual(["start"]);
				expect(keyManager.getFingerprint(peer.siteId)).not.toBeNull();
				expect(disconnected).toEqual([]);
				if (outcome === "shutdown") unregister();
				release.resolve();
				await Promise.all([active, ...overlapping]);

				if (outcome === "shutdown") {
					expect(testLogger.getMessages("info")).toContain(
						"Discarding pending SIGHUP config reload on shutdown",
					);
					expect(order).toEqual(["start", "callback settled"]);
					expect(keyManager.getFingerprint(peer.siteId)).not.toBeNull();
					expect(disconnected).toEqual([]);
				} else {
					expect(order).toEqual(
						outcome === "failure"
							? ["start", "callback settled", "start", "callback settled"]
							: ["start", "callback settled", "start"],
					);
					expect(keyManager.getFingerprint(peer.siteId)).toBeNull();
					expect(appContext.optionalConfig.keyring?.value).toEqual({ hosts: {} });
					expect(appContext.optionalConfig.memory?.value).toMatchObject({ pinned_count_cap: 5 });
					expect(disconnected).toEqual([[peer.siteId]]);
					if (outcome === "failure") {
						expect(testLogger.getMessages("error")).toContain("MCP reload failed");
					}
				}
			} finally {
				unregister();
				release.resolve();
				await Promise.all([active, ...overlapping]);
			}
		},
	);

	it("drains one more full pass for signals received during the follow-up", async () => {
		const first = {
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const followUp = {
			entered: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		};
		const writeConfig = (revision: number) => {
			writeFileSync(
				join(tempDir, "config.json"),
				JSON.stringify({
					mcp: { servers: [{ name: `server-${revision}`, transport: "stdio", command: "echo" }] },
					memory: { pinned_count_cap: revision },
				}),
			);
		};
		const context: TestAppContext = { logger: testLogger as unknown as Logger, optionalConfig: {} };
		const callbacks: string[] = [];
		let starts = 0;
		writeConfig(1);
		const handler = await captureSighup({
			appContext: context as never,
			configDir: tempDir,
			logger: context.logger,
			onReloadStart: () => starts++,
			onMcpConfigChanged: async (_old, next) => {
				callbacks.push(next.servers[0].name);
				const gate = [first, followUp][callbacks.length - 1];
				gate?.entered.resolve();
				await gate?.release.promise;
			},
		});
		const drain = handler.signal();
		try {
			await first.entered.promise;
			writeConfig(2);
			expect(handler.signal()).toBe(drain);
			first.release.resolve();
			await followUp.entered.promise;
			writeConfig(3);
			expect(handler.signal()).toBe(drain);
			expect(handler.signal()).toBe(drain);
			followUp.release.resolve();
			await drain;
			expect(starts).toBe(3);
			expect(callbacks).toEqual(["server-1", "server-2", "server-3"]);
			expect(context.optionalConfig.memory?.value).toMatchObject({ pinned_count_cap: 3 });
		} finally {
			handler.unregister();
			first.release.resolve();
			followUp.release.resolve();
			await drain;
		}
	});

	it("keeps active, pending, and stopped state separate for two handlers", async () => {
		writeFileSync(join(tempDir, "config.json"), JSON.stringify({ mcp: { servers: [] } }));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const logger = testLogger as unknown as Logger;
		let firstStarts = 0;
		let secondStarts = 0;
		const first = await captureSighup({
			appContext: { logger, optionalConfig: {} } as never,
			configDir: tempDir,
			logger,
			onReloadStart: () => firstStarts++,
			onMcpConfigChanged: async () => {
				entered.resolve();
				await release.promise;
			},
		});
		const second = await captureSighup({
			appContext: { logger, optionalConfig: {} } as never,
			configDir: tempDir,
			logger,
			onReloadStart: () => secondStarts++,
		});
		const firstDrain = first.signal();
		try {
			await entered.promise;
			expect(first.signal()).toBe(firstDrain);
			const secondDrain = second.signal();
			expect(secondDrain).not.toBe(firstDrain);
			await secondDrain;
			expect([firstStarts, secondStarts]).toEqual([1, 1]);
			first.unregister();
			await second.signal();
			release.resolve();
			await firstDrain;
			expect([firstStarts, secondStarts]).toEqual([1, 2]);
		} finally {
			first.unregister();
			second.unregister();
			release.resolve();
			await firstDrain;
		}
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

	it("#900: applies a valid platforms reload to live connectors and reports restart-only changes", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const booted = {
			connectors: [
				{
					platform: "discord",
					token: "t",
					allowed_users: ["1", "2"],
					leadership: "auto",
					failover_threshold_ms: 300_000,
				},
			],
		};
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: { platforms: { ok: true, value: booted } },
		};
		writeFileSync(
			join(tempDir, "platforms.json"),
			JSON.stringify({
				connectors: [{ platform: "discord", token: "rotated", allowed_users: ["2", "3"] }],
			}),
		);
		const received: unknown[] = [];
		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onPlatformsConfigChanged: (next) => {
				received.push(next);
				return { restartRequired: ["discord.token"] };
			},
		} as never);

		expect(received).toHaveLength(1);
		expect(
			(received[0] as { connectors: Array<{ allowed_users: string[] }> }).connectors[0]
				?.allowed_users,
		).toEqual(["2", "3"]);
		expect(testLogger.getMessages("warn")).toContain(
			"Some config changes were not applied and take effect after a restart",
		);
		const complete = testLogger.logs.find((l) => l.message === "Config reload complete");
		expect(complete?.details).toMatchObject({
			changed: ["platforms"],
			errors: [],
			restartRequired: ["platforms: discord.token"],
		});
	});

	it("#900: an invalid platforms reload keeps the old settings and skips the live apply", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const booted = {
			connectors: [
				{
					platform: "telegram",
					token: "1:t",
					allowed_users: ["111"],
					leadership: "auto",
					failover_threshold_ms: 300_000,
				},
			],
		};
		const previous = { ok: true, value: booted };
		const mockAppContext: TestAppContext = {
			logger: testLogger,
			optionalConfig: { platforms: previous },
		};
		// Telegram allowed_users must be numeric, so this section fails validation.
		writeFileSync(
			join(tempDir, "platforms.json"),
			JSON.stringify({
				connectors: [{ platform: "telegram", token: "1:t", allowed_users: ["@alice"] }],
			}),
		);
		let called = false;
		await reloadConfigs({
			appContext: mockAppContext,
			configDir: tempDir,
			logger: testLogger,
			onPlatformsConfigChanged: () => {
				called = true;
				return { restartRequired: [] };
			},
		} as never);

		expect(called).toBe(false);
		expect(mockAppContext.optionalConfig.platforms).toBe(previous);
		expect(testLogger.getMessages("error")).toContain("Failed to reload platforms config");
		const complete = testLogger.logs.find((l) => l.message === "Config reload complete");
		expect(complete?.details).toMatchObject({ errors: ["platforms"], restartRequired: [] });
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger, WsConfig } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";

/**
 * Branch coverage for sighup.ts error/callback arms the main sighup.test.ts
 * leaves cold: the `onReloadStart` hook throwing (non-fatal, logged), the
 * `onMcpConfigChanged` callback throwing (logged "MCP reload failed"), the
 * `onWsConfigChanged` callback firing when sync.ws changes (and throwing), and
 * the top-level catch when `loadOptionalConfigs` itself rejects.
 */

interface TestAppContext {
	logger: Logger;
	optionalConfig: Record<string, { ok: boolean; value?: unknown; error?: unknown }>;
	config?: { modelBackends?: unknown };
}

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

describe("sighup reloadConfigs — error and callback arms", () => {
	let tempDir: string;
	let logger: TestLogger;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "bound-sighup-branch-"));
		logger = new TestLogger();
	});

	afterEach(async () => {
		await cleanupTmpDir(tempDir);
	});

	it("logs and continues when onReloadStart throws", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		writeFileSync(join(tempDir, "sync.json"), JSON.stringify({ hub: "http://hub" }));
		const appContext: TestAppContext = { logger, optionalConfig: {} };

		let hookRan = false;
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onReloadStart: () => {
				hookRan = true;
				throw new Error("hook boom");
			},
		});

		expect(hookRan).toBe(true);
		// The throw is swallowed: a warn names the hook, and the reload still completes.
		expect(logger.getMessages("warn").some((m) => m.includes("onReloadStart hook threw"))).toBe(
			true,
		);
		expect(logger.getMessages("info")).toContain("Config reload complete");
	});

	it("starts onReloadComplete after the sections apply without waiting for it, and logs its rejection", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = { logger, optionalConfig: {} };
		const order: string[] = [];
		const hook = Promise.withResolvers<void>();
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onReloadStart: () => order.push("start"),
			onReloadComplete: () => {
				order.push("complete");
				return hook.promise;
			},
		});
		// The reload returned while the hook (a drain) is still pending.
		expect(order).toEqual(["start", "complete"]);
		expect(logger.getMessages("warn")).not.toContain("onReloadComplete hook failed");
		hook.reject(new Error("reconcile boom"));
		await Bun.sleep(1);
		expect(logger.getMessages("warn")).toContain("onReloadComplete hook failed");
		expect(logger.getMessages("error")).not.toContain("Unexpected error during config reload");
	});

	it("logs 'MCP reload failed' when onMcpConfigChanged throws", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = {
			logger,
			optionalConfig: {
				mcp: {
					ok: true,
					value: { servers: [{ name: "old", transport: "stdio", command: "echo" }] },
				},
			},
		};
		writeFileSync(
			join(tempDir, "mcp.json"),
			JSON.stringify({ servers: [{ name: "new", transport: "stdio", command: "test" }] }),
		);

		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onMcpConfigChanged: async () => {
				throw new Error("mcp callback boom");
			},
		});

		expect(logger.getMessages("error")).toContain("MCP reload failed");
	});

	it("invokes onWsConfigChanged when sync.ws changes", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = {
			logger,
			optionalConfig: {
				sync: { ok: true, value: { hub: "http://hub", ws: { idle_timeout: 1000 } } },
			},
		};
		// New sync.json with a different ws block.
		writeFileSync(
			join(tempDir, "sync.json"),
			JSON.stringify({ hub: "http://hub", ws: { idle_timeout: 5000 } }),
		);

		let received: WsConfig | undefined;
		let called = false;
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onWsConfigChanged: async (ws) => {
				called = true;
				received = ws;
			},
		});

		expect(called).toBe(true);
		expect(received?.idle_timeout).toBe(5000);
	});

	it("invokes onNetworkConfigChanged only when network.json changes, and logs a throw", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = {
			logger,
			optionalConfig: {
				network: { ok: true, value: { jail: false } },
			},
		};
		writeFileSync(join(tempDir, "network.json"), JSON.stringify({ jail: true }));

		const seen: unknown[] = [];
		const onNetworkConfigChanged = async () => {
			seen.push(appContext.optionalConfig.network?.value);
		};
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onNetworkConfigChanged,
		});
		expect(seen).toHaveLength(1);
		expect((seen[0] as { jail?: boolean }).jail).toBe(true);

		// Unchanged file: no callback.
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onNetworkConfigChanged,
		});
		expect(seen).toHaveLength(1);

		writeFileSync(join(tempDir, "network.json"), JSON.stringify({ jail: false }));
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onNetworkConfigChanged: async () => {
				throw new Error("boom");
			},
		});
		expect(logger.getMessages("error")).toContain("Network config reload failed");
	});

	it("stores a failed network reload over a valid one and fires onNetworkConfigChanged (#543)", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = {
			logger,
			optionalConfig: {
				network: { ok: true, value: { jail: false } },
			},
		};
		writeFileSync(join(tempDir, "network.json"), JSON.stringify({ allowedMethods: ["GET"] }));
		let calls = 0;
		const onNetworkConfigChanged = async () => {
			calls++;
		};
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onNetworkConfigChanged,
		});
		expect(appContext.optionalConfig.network?.ok).toBe(false);
		expect(calls).toBe(1);

		// Still invalid: already failed closed, no second callback.
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onNetworkConfigChanged,
		});
		expect(calls).toBe(1);
	});

	it("logs 'WS config reload failed' when onWsConfigChanged throws", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = {
			logger,
			optionalConfig: {
				sync: { ok: true, value: { hub: "http://hub", ws: { idle_timeout: 1000 } } },
			},
		};
		writeFileSync(
			join(tempDir, "sync.json"),
			JSON.stringify({ hub: "http://hub", ws: { idle_timeout: 9000 } }),
		);

		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			onWsConfigChanged: async () => {
				throw new Error("ws callback boom");
			},
		});

		expect(logger.getMessages("error")).toContain("WS config reload failed");
	});

	it("warns and reports deferred sync credentials when another section is rejected", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = { logger, optionalConfig: {} };
		writeFileSync(join(tempDir, "keyring.json"), JSON.stringify({ hosts: {} }));
		writeFileSync(join(tempDir, "psk.json"), JSON.stringify({ peers: {} }));
		writeFileSync(join(tempDir, "network.json"), JSON.stringify({ allowedMethods: ["GET"] }));

		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			keyManager: {} as never,
		});

		expect(logger.logs).toContainEqual({
			level: "warn",
			message: "Sync credentials were not applied because config reload failed",
			details: { errors: ["network"], deferred: ["keyring", "psk"] },
		});
		const summary = logger.logs.find((entry) => entry.message === "Config reload complete");
		expect(summary?.details).toMatchObject({ errors: ["network"], deferred: ["keyring", "psk"] });
		expect((summary?.details as { unchanged: string[] }).unchanged).not.toContain("keyring");
		expect((summary?.details as { unchanged: string[] }).unchanged).not.toContain("psk");
	});

	it("swaps pre-shared keys on reload and reports only the peers whose key changed", async () => {
		const { reloadConfigs } = await import("../sighup.js");
		const appContext: TestAppContext = { logger, optionalConfig: {} };
		let current = new Map<string, Uint8Array>([
			["spoke-a", new Uint8Array(32).fill(1)],
			["spoke-b", new Uint8Array(32).fill(2)],
		]);
		const installed: Array<ReadonlyMap<string, Uint8Array>> = [];
		const keyManager = {
			setPsks(psks: ReadonlyMap<string, Uint8Array>) {
				installed.push(psks);
				const prev = installed.length > 1 ? installed[installed.length - 2] : new Map();
				const changed = new Set<string>();
				for (const [id, key] of psks) {
					if (!prev.get(id) || !Buffer.from(prev.get(id) as Uint8Array).equals(Buffer.from(key)))
						changed.add(id);
				}
				for (const id of prev.keys()) if (!psks.has(id)) changed.add(id);
				return [...changed];
			},
		};
		keyManager.setPsks(current);
		const dropped: string[][] = [];
		const run = () =>
			reloadConfigs({
				appContext: appContext as never,
				configDir: tempDir,
				logger,
				keyManager: keyManager as never,
				loadPsks: () => current,
				onPeerCredentialsChanged: (ids) => dropped.push(ids),
			});

		await run();
		expect(dropped).toEqual([]);

		current = new Map([["spoke-a", new Uint8Array(32).fill(9)]]);
		await run();
		expect(dropped).toEqual([["spoke-a", "spoke-b"]]);
		// Key material never reaches the log.
		expect(JSON.stringify(logger.logs)).not.toContain("9,9,9");

		// A throwing loader keeps the previous set and reports a psk error.
		await reloadConfigs({
			appContext: appContext as never,
			configDir: tempDir,
			logger,
			keyManager: keyManager as never,
			loadPsks: () => {
				throw new Error("host.psk must hold 32 bytes");
			},
			onPeerCredentialsChanged: (ids) => dropped.push(ids),
		});
		expect(dropped).toHaveLength(1);
		expect(logger.getMessages("error")).toContain(
			"Failed to reload pre-shared keys; keeping previous set",
		);
	});
});

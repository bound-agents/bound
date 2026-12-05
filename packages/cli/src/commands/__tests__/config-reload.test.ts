import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { type ConfigReloadDeps, runConfigReload } from "../config-reload.js";

/**
 * runConfigReload validates the selected config(s) in configDir, then signals
 * the daemon whose pid sits in <root>/data/bound.pid. The fixture lays out
 * <root>/config and <root>/data; signals go through an injected kill.
 */

const MODEL_BACKENDS = {
	default: "m",
	backends: [
		{
			id: "m",
			provider: "openai-compatible",
			model: "llama3",
			base_url: "http://localhost:11434/v1",
			context_window: 8192,
		},
	],
};

describe("runConfigReload", () => {
	let root: string;
	let configDir: string;
	let dataDir: string;
	let signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }>;
	let logs: string[];
	let alive: Set<number>;

	function deps(overrides: Partial<ConfigReloadDeps> = {}): ConfigReloadDeps {
		return {
			platform: "linux",
			log: (line) => logs.push(line),
			kill: (pid, signal) => {
				if (!alive.has(pid)) {
					throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
				}
				signals.push({ pid, signal });
			},
			...overrides,
		};
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "bound-reload-"));
		configDir = join(root, "config");
		dataDir = join(root, "data");
		mkdirSync(configDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		signals = [];
		logs = [];
		alive = new Set();
	});

	afterEach(async () => {
		await cleanupTmpDir(root);
	});

	function writeMcp(servers: unknown[]) {
		writeFileSync(join(configDir, "mcp.json"), JSON.stringify({ servers }));
	}

	function runDaemon(pid: number) {
		writeFileSync(join(dataDir, "bound.pid"), String(pid));
		alive.add(pid);
	}

	it("rejects an unknown target and lists the supported ones", async () => {
		await expect(runConfigReload({ target: "bogus", configDir }, deps())).rejects.toThrow(
			/unsupported config target: bogus \(supported targets: all, model_backends, mcp, keyring/,
		);
	});

	it("rejects allowlist as boot-only", async () => {
		await expect(runConfigReload({ target: "allowlist", configDir }, deps())).rejects.toThrow(
			/allowlist is read once at boot/,
		);
	});

	it("throws when the mcp config fails to load and never signals", async () => {
		runDaemon(4242);
		writeFileSync(join(configDir, "mcp.json"), "{ not valid json");
		await expect(runConfigReload({ target: "mcp", configDir }, deps())).rejects.toThrow(
			/Failed to load mcp.json/,
		);
		expect(signals).toHaveLength(0);
	});

	it("throws when an explicitly targeted config file is missing", async () => {
		await expect(runConfigReload({ target: "keyring", configDir }, deps())).rejects.toThrow(
			/Failed to load keyring.json: File not found/,
		);
	});

	it("throws on a duplicate server name in the mcp config", async () => {
		writeMcp([
			{ name: "dup", transport: "stdio", command: "a" },
			{ name: "dup", transport: "stdio", command: "b" },
		]);
		await expect(runConfigReload({ target: "mcp", configDir }, deps())).rejects.toThrow(
			/duplicate server name: dup/,
		);
	});

	it("sends SIGHUP to the running daemon after a valid mcp config", async () => {
		runDaemon(4242);
		writeMcp([{ name: "ok", transport: "stdio", command: "x" }]);
		await runConfigReload({ target: "mcp", configDir }, deps());
		expect(signals).toEqual([
			{ pid: 4242, signal: 0 },
			{ pid: 4242, signal: "SIGHUP" },
		]);
		expect(logs.join("\n")).toContain("Sent SIGHUP to bound (pid 4242)");
	});

	it("validates model_backends plus every present optional config for `all`", async () => {
		runDaemon(77);
		writeFileSync(join(configDir, "model_backends.json"), JSON.stringify(MODEL_BACKENDS));
		writeMcp([]);
		await runConfigReload({ target: "all", configDir }, deps());
		expect(logs[0]).toBe("Validated: model_backends, mcp");
		expect(signals.at(-1)).toEqual({ pid: 77, signal: "SIGHUP" });
	});

	it("fails `all` when model_backends is invalid", async () => {
		writeFileSync(join(configDir, "model_backends.json"), JSON.stringify({ backends: "nope" }));
		await expect(runConfigReload({ target: "all", configDir }, deps())).rejects.toThrow(
			/Failed to load model_backends/,
		);
	});

	it("reports when no daemon is running (no pid file)", async () => {
		writeMcp([]);
		await runConfigReload({ target: "mcp", configDir }, deps());
		expect(signals).toHaveLength(0);
		expect(logs.join("\n")).toContain("No running bound daemon found");
	});

	it("treats a stale pid file as no running daemon", async () => {
		writeFileSync(join(dataDir, "bound.pid"), "999999");
		writeMcp([]);
		await runConfigReload({ target: "mcp", configDir }, deps());
		expect(signals).toHaveLength(0);
		expect(logs.join("\n")).toContain("No running bound daemon found");
	});

	it("surfaces EPERM on a daemon owned by another user", async () => {
		writeFileSync(join(dataDir, "bound.pid"), "55");
		writeMcp([]);
		const kill = () => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		};
		await expect(runConfigReload({ target: "mcp", configDir }, deps({ kill }))).rejects.toThrow(
			/pid 55\) is running but this user may not signal it/,
		);
	});

	it("explains that Windows has no SIGHUP when a daemon is running", async () => {
		runDaemon(4242);
		writeMcp([]);
		await expect(
			runConfigReload({ target: "mcp", configDir }, deps({ platform: "win32" })),
		).rejects.toThrow(/Windows has no SIGHUP; restart bound/);
		expect(signals).toEqual([{ pid: 4242, signal: 0 }]);
	});

	it("succeeds on Windows after validating when no daemon is running", async () => {
		writeMcp([]);
		await runConfigReload({ target: "mcp", configDir }, deps({ platform: "win32" }));
		expect(signals).toHaveLength(0);
		expect(logs.join("\n")).toContain("No running bound daemon found");
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type AppContext,
	applySchema,
	upsertClusterBmsMcpServer,
	upsertClusterRemoteMcpServer,
} from "@bound/core";
import type { McpConfig } from "@bound/shared";
import { createBmsMcpHost, resolveBmsMcpNetworkPolicy } from "../bms-mcp-host";
import {
	materializeClusterBmsMcpServer,
	resolveEffectiveMcpConfig as resolveWithBuiltins,
} from "../effective-mcp-config";

/** These #467 cases assert only configured servers; built-ins (#167) are covered elsewhere. */
function resolveEffectiveMcpConfig(
	...args: Parameters<typeof resolveWithBuiltins>
): ReturnType<typeof resolveWithBuiltins> {
	const cfg = resolveWithBuiltins(...args);
	return { servers: cfg.servers.filter((s) => s.transport !== "builtin") };
}

import { initMcp, setBmsMcpHost } from "../mcp";

const SITE = "site-a";
let db: Database;
let logs: Array<{ level: string; msg: string }>;

function ctx(
	local: McpConfig["servers"] | null,
): Pick<AppContext, "db" | "optionalConfig" | "logger"> {
	const mk = (level: string) => (msg: string) => {
		logs.push({ level, msg });
	};
	return {
		db,
		optionalConfig: (local ? { mcp: { ok: true, value: { servers: local } } } : {}) as never,
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") } as never,
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	logs = [];
});
afterEach(() => db.close());

describe("effective MCP config: BMS-jailed servers (#467)", () => {
	it("merges mcp.bms:* with defaults, even before the credential store exists", () => {
		upsertClusterBmsMcpServer(
			db,
			{ name: "files", transport: "bms", command: "node", args: ["s.js"], env: { A: "1" } },
			SITE,
		);
		const config = resolveEffectiveMcpConfig(ctx(null), null);
		expect(config.servers).toEqual([
			{
				name: "files",
				transport: "bms",
				command: "node",
				args: ["s.js"],
				cwd: "/home/user/mcp-servers/files",
				env: { A: "1" },
				network: "deny",
			},
		]);
	});

	it("lets local and remote servers shadow a BMS server of the same name, logging once", () => {
		upsertClusterBmsMcpServer(db, { name: "dup", transport: "bms", command: "a" }, SITE);
		upsertClusterBmsMcpServer(db, { name: "rem", transport: "bms", command: "b" }, SITE);
		upsertClusterBmsMcpServer(db, { name: "solo", transport: "bms", command: "c" }, SITE);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "rem", transport: "http", url: "https://r.test" },
			SITE,
		);
		const seen = new Set<string>();
		const local: McpConfig["servers"] = [{ name: "dup", transport: "stdio", command: "x" }];
		const config = resolveEffectiveMcpConfig(ctx(local), null, { logOnce: seen });
		expect(config.servers.map((s) => `${s.name}:${s.transport}`)).toEqual([
			"dup:stdio",
			"solo:bms",
		]);
		resolveEffectiveMcpConfig(ctx(local), null, { logOnce: seen });
		expect(logs.filter((l) => l.msg.includes("shadows the BMS-jailed")).length).toBe(2);
	});

	it("materializes optional fields only when set", () => {
		expect(
			materializeClusterBmsMcpServer({
				name: "x",
				transport: "bms",
				command: "c",
				cwd: "/home/user/x",
				network: "allow",
				allow_tools: ["a"],
				confirm: ["b"],
				log_level: "debug",
			}),
		).toEqual({
			name: "x",
			transport: "bms",
			command: "c",
			cwd: "/home/user/x",
			network: "allow",
			allow_tools: ["a"],
			confirm: ["b"],
			log_level: "debug",
		});
	});

	it("survives a failing BMS read", () => {
		const broken = ctx(null);
		const throwing = {
			...broken,
			db: {
				query: () => {
					throw new Error("boom");
				},
				prepare: () => {
					throw new Error("boom");
				},
			} as never,
		};
		const config = resolveEffectiveMcpConfig(throwing, null);
		expect(config.servers).toEqual([]);
		expect(logs.some((l) => l.msg.includes("failed to read BMS-jailed"))).toBe(true);
	});
});

describe("BMS MCP host (#467)", () => {
	function fakeExecutor() {
		const calls: Array<{ file: string; args: readonly string[]; opts: unknown }> = [];
		const state = {
			network: "deny" as "deny" | "allow",
			disposed: 0,
			synced: 0,
			subprocessCount: 0,
		};
		const executor = {
			get network() {
				return state.network;
			},
			async setNetwork(policy: "deny" | "allow") {
				state.network = policy;
			},
			warm: true,
			get subprocessCount() {
				return state.subprocessCount;
			},
			// #817: the declared-runtime check finds everything installed.
			async exec() {
				return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
			},
			async syncWorkspace() {
				state.synced++;
			},
			async spawn(file: string, args: readonly string[], opts: unknown) {
				calls.push({ file, args, opts });
				return { pid: 1 } as never;
			},
			async dispose() {
				state.disposed++;
			},
		};
		return { executor, calls, state };
	}

	it("creates one executor per server, follows its network policy, and releases it", async () => {
		const made: Array<{ options: { network?: string }; fake: ReturnType<typeof fakeExecutor> }> =
			[];
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			syncIntervalMs: 10,
			createExecutor: (options) => {
				const fake = fakeExecutor();
				fake.state.network = (options.network ?? "deny") as "deny" | "allow";
				made.push({ options, fake });
				return fake.executor as never;
			},
		});
		await host.spawnerFor({
			name: "a",
			transport: "bms",
			command: "node",
			args: ["s.js"],
			cwd: "/home/user/a",
			env: { K: "v" },
		})();
		expect(made.length).toBe(1);
		expect(made[0]?.options.network).toBe("deny");
		expect(made[0]?.fake.calls[0]).toEqual({
			file: "node",
			args: ["s.js"],
			opts: { cwd: "/home/user/a", env: { K: "v" }, timeoutMs: 120_000 },
		});
		await host.spawnerFor({ name: "a", transport: "bms", command: "node", network: "allow" })();
		expect(made.length).toBe(1);
		expect(made[0]?.fake.state.network).toBe("allow");
		expect(host.isWarm("a")).toBe(true);
		expect(host.isWarm("b")).toBe(false);

		const first = made[0];
		if (!first) throw new Error("no executor");
		first.fake.state.subprocessCount = 1;
		await Bun.sleep(30);
		expect(made[0]?.fake.state.synced).toBeGreaterThan(0);

		// A failing workspace sync logs a warning instead of throwing an unhandled rejection.
		const warnings: string[] = [];
		const warnHost = createBmsMcpHost({
			clusterFs: {} as never,
			logger: {
				warn(msg) {
					warnings.push(msg);
				},
				info() {},
				debug() {},
			},
			syncIntervalMs: 10,
			createExecutor: () => {
				const fake = fakeExecutor();
				fake.state.subprocessCount = 1;
				fake.executor.syncWorkspace = async () => {
					throw new Error("sync boom");
				};
				return fake.executor as never;
			},
		});
		await warnHost.spawnerFor({ name: "warn-srv", transport: "bms", command: "node" })();
		await Bun.sleep(30);
		expect(warnings.some((m) => m.includes("workspace sync failed"))).toBe(true);
		await warnHost.dispose();

		await expect(host.spawnerFor({ name: "c", transport: "bms" })()).rejects.toThrow("no command");
		await host.release("a");
		await host.release("a");
		expect(made[0]?.fake.state.disposed).toBe(1);
		await host.spawnerFor({ name: "b", transport: "bms", command: "x" })();
		await host.dispose();
		expect(made[1]?.fake.state.disposed).toBe(1);
	});

	it("boots each server VM on the host's sandbox distro, like bms_bash", async () => {
		const seen: unknown[] = [];
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			distro: { kind: "named", name: "alpine", offlineFallback: true },
			createExecutor: (options) => {
				seen.push(options.distro);
				return fakeExecutor().executor as never;
			},
		});
		await host.spawnerFor({ name: "rt", transport: "bms", command: "bun" })();
		expect(seen).toEqual([{ kind: "named", name: "alpine", offlineFallback: true }]);
		await host.dispose();
	});

	it("setBmsMcpHost wires BMS spawners through initMcp", async () => {
		const appCtx = {
			...ctx(null),
			siteId: SITE,
		} as unknown as AppContext;

		// Without an active BMS host, initMcp attempts the lazy BMS spawner, logs the
		// "not ready" error, and skips adding the failed client to the map.
		setBmsMcpHost(null);
		const noHostRes = await initMcp(appCtx, undefined, {
			servers: [{ name: "bms-none", transport: "bms", command: "node" }],
		});
		expect(noHostRes.mcpClientsMap.has("bms-none")).toBe(false);
		expect(logs.some((l) => l.msg.includes("Failed to connect to bms-none"))).toBe(true);

		// With an active BMS host, initMcp delegates to host.spawnerFor().
		let spawned = 0;
		const host = createBmsMcpHost({
			clusterFs: {} as never,
			logger: { warn() {}, info() {}, debug() {} },
			createExecutor: () => {
				const fake = fakeExecutor();
				fake.executor.spawn = async () => {
					spawned++;
					throw new Error("fake spawn stop");
				};
				return fake.executor as never;
			},
		});
		setBmsMcpHost(host);
		try {
			await initMcp(appCtx, undefined, {
				servers: [{ name: "bms-live", transport: "bms", command: "node" }],
			});
			expect(spawned).toBe(1);
			expect(logs.some((l) => l.msg.includes("Failed to connect to bms-live"))).toBe(true);
		} finally {
			setBmsMcpHost(null);
			await host.dispose();
		}
	});

	describe("effective cluster network policy (#614)", () => {
		type Policy = "allow" | "deny" | { allowedHosts: readonly string[] };
		function policyHost(initial: Policy) {
			let effective: Policy = initial;
			const made: Array<{ name: string; boot: Policy; current: () => Policy; sets: Policy[] }> = [];
			const host = createBmsMcpHost({
				clusterFs: {} as never,
				logger: { warn() {}, info() {}, debug() {} },
				networkPolicy: () => effective as never,
				createExecutor: (options) => {
					let network = (options.network ?? "deny") as Policy;
					const sets: Policy[] = [];
					made.push({ name: "", boot: network, current: () => network, sets });
					return {
						get network() {
							return network;
						},
						async setNetwork(next: Policy) {
							sets.push(next);
							network = next;
						},
						warm: false,
						subprocessCount: 0,
						async syncWorkspace() {},
						async exec() {
							return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
						},
						async spawn() {
							return { pid: 1 } as never;
						},
						async dispose() {},
					} as never;
				},
			});
			return {
				host,
				made,
				set(next: Policy) {
					effective = next;
				},
			};
		}

		it("resolves deny servers to deny and allow servers to the effective policy", () => {
			expect(resolveBmsMcpNetworkPolicy("deny", "allow")).toBe("deny");
			expect(resolveBmsMcpNetworkPolicy(undefined, "allow")).toBe("deny");
			expect(resolveBmsMcpNetworkPolicy("allow", "deny")).toBe("deny");
			expect(resolveBmsMcpNetworkPolicy("allow", { allowedHosts: ["a.test"] })).toEqual({
				allowedHosts: ["a.test"],
			});
			expect(resolveBmsMcpNetworkPolicy("allow", "allow")).toBe("allow");
		});

		it("a cluster jail overrides network: allow on a BMS MCP server", async () => {
			const { host, made } = policyHost("deny");
			await host.spawnerFor({ name: "net", transport: "bms", command: "node", network: "allow" })();
			expect(made[0]?.boot).toBe("deny");
			await host.dispose();
		});

		it("a cluster allowed_hosts list narrows outbound access on a BMS MCP VM", async () => {
			const { host, made } = policyHost({ allowedHosts: ["api.github.com"] });
			await host.spawnerFor({ name: "gh", transport: "bms", command: "node", network: "allow" })();
			expect(made[0]?.boot).toEqual({ allowedHosts: ["api.github.com"] });
			// A deny server never inherits the allowlist.
			await host.spawnerFor({ name: "off", transport: "bms", command: "node", network: "deny" })();
			expect(made[1]?.boot).toBe("deny");
			await host.dispose();
		});

		it("applyNetworkPolicy re-applies a changed policy to warm executors, skipping no-ops", async () => {
			const { host, made, set } = policyHost("allow");
			await host.spawnerFor({ name: "a", transport: "bms", command: "node", network: "allow" })();
			await host.spawnerFor({ name: "d", transport: "bms", command: "node" })();
			expect(made.map((m) => m.boot)).toEqual(["allow", "deny"]);

			await host.applyNetworkPolicy();
			expect(made[0]?.sets).toEqual([]);

			set({ allowedHosts: ["only.test"] });
			await host.applyNetworkPolicy();
			expect(made[0]?.current()).toEqual({ allowedHosts: ["only.test"] });
			expect(made[1]?.sets).toEqual([]);

			set("deny");
			await host.applyNetworkPolicy();
			expect(made[0]?.current()).toBe("deny");

			// A released server is not re-applied.
			await host.release("a");
			set("allow");
			await host.applyNetworkPolicy();
			expect(made[0]?.current()).toBe("deny");
			await host.dispose();
		});
	});
});

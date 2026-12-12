import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { MCPClient, MCPServerConfig } from "@bound/agent";
import {
	type AppContext,
	applySchema,
	deleteClusterRemoteMcpServer,
	findChallengeById,
	listMcpDisabledServers,
	listMcpLocalServerInventories,
	publishMcpLocalServerInventory,
	raiseChallenge,
	setChangelogEventBus,
	setMcpServerEnabled,
	upsertClusterRemoteMcpServer,
} from "@bound/core";
import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	BUILTIN_VISUALIZER_SERVER_NAME,
	type CredentialPayload,
	type McpConfig,
	type Result,
	TypedEventEmitter,
} from "@bound/shared";
import {
	createSerializedReloadQueue,
	type EffectiveMcpCredentialReader,
	findParkedClusterOAuthServers,
	localMcpServerNames,
	reconcileMcpServerToggles,
	resolveEffectiveMcpConfig as resolveWithBuiltins,
	retireOrphanedLocalMcpAuthChallenges,
	subscribeMcpConfigSources,
} from "../effective-mcp-config";
import { reloadMcpServers } from "../mcp";

const SITE = "site-a";

/**
 * The #492 merge cases predate the built-in servers (#167), which every
 * resolution now starts with; they are asserted separately below.
 */
function resolveEffectiveMcpConfig(
	...args: Parameters<typeof resolveWithBuiltins>
): ReturnType<typeof resolveWithBuiltins> {
	const cfg = resolveWithBuiltins(...args);
	return { servers: cfg.servers.filter((s) => s.transport !== "builtin") };
}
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
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") },
	};
}

function reader(
	map: Record<string, Result<CredentialPayload, string>>,
): EffectiveMcpCredentialReader {
	return {
		getDecryptedCredential: (id) => map[id] ?? { ok: false, error: "not_found" },
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	logs = [];
});
afterEach(() => db.close());

describe("resolveEffectiveMcpConfig (#492)", () => {
	it("merges cluster servers after local ones; local wins on collision", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "dup", transport: "http", url: "https://cluster.test" },
			SITE,
		);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "remote", transport: "http", url: "https://r.test", confirm: ["write"] },
			SITE,
		);
		const cfg = resolveEffectiveMcpConfig(
			ctx([{ name: "dup", transport: "stdio", command: "x" }]),
			reader({}),
		);
		expect(cfg.servers.map((s) => s.name)).toEqual(["dup", "remote"]);
		expect(cfg.servers[0].transport).toBe("stdio");
		expect(cfg.servers[1]).toEqual({
			name: "remote",
			transport: "http",
			url: "https://r.test",
			confirm: ["write"],
		});
		expect(logs.some((l) => l.level === "info" && l.msg.includes("shadows"))).toBe(true);
	});

	it("decrypts header maps and oauth client secrets into the in-memory config", () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "s",
				transport: "http",
				url: "https://s.test",
				headers_credential_id: "mcp:s:headers",
				auth: { type: "oauth", scopes: ["a"], client_secret_credential_id: "mcp:s:client" },
			},
			SITE,
		);
		const cfg = resolveEffectiveMcpConfig(
			ctx(null),
			reader({
				"mcp:s:headers": { ok: true, value: { kind: "header_map", headers: { A: "b" } } },
				"mcp:s:client": {
					ok: true,
					value: { kind: "oauth_client", client_id: "cid", client_secret: "sec" },
				},
			}),
		);
		expect(cfg.servers[0]).toMatchObject({
			headers: { A: "b" },
			auth: { type: "oauth", scopes: ["a"], client_id: "cid", client_secret: "sec" },
		});
	});

	it("skips servers whose credential is unreadable (vault key not arrived) and reports them", () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "s",
				transport: "http",
				url: "https://s.test",
				headers_credential_id: "mcp:s:headers",
			},
			SITE,
		);
		const skipped = new Set<string>();
		const logOnce = new Set<string>();
		const read = reader({ "mcp:s:headers": { ok: false, error: "vault_key_unavailable" } });
		expect(resolveEffectiveMcpConfig(ctx(null), read, { skipped, logOnce }).servers).toEqual([]);
		expect(skipped.has("s")).toBe(true);
		resolveEffectiveMcpConfig(ctx(null), read, { logOnce });
		expect(logs.filter((l) => l.msg.includes("vault key")).length).toBe(1);
		// No credential service yet: skipped too.
		expect(resolveEffectiveMcpConfig(ctx(null), null).servers).toEqual([]);
	});

	it("skips servers whose credential has the wrong kind, logging once per credential", () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "h",
				transport: "http",
				url: "https://h.test",
				headers_credential_id: "mcp:h:headers",
			},
			SITE,
		);
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "c",
				transport: "http",
				url: "https://c.test",
				auth: { type: "oauth", client_secret_credential_id: "mcp:c:client" },
			},
			SITE,
		);
		const skipped = new Set<string>();
		const logOnce = new Set<string>();
		const read = reader({
			"mcp:h:headers": { ok: true, value: { kind: "secret", value: "x" } },
			"mcp:c:client": { ok: true, value: { kind: "header_map", headers: { A: "b" } } },
		});
		expect(resolveEffectiveMcpConfig(ctx(null), read, { skipped, logOnce }).servers).toEqual([]);
		resolveEffectiveMcpConfig(ctx(null), read, { logOnce });
		expect(skipped).toEqual(new Set(["h", "c"]));
		expect(logs.filter((l) => l.msg.includes("not a header_map"))).toHaveLength(1);
		expect(logs.filter((l) => l.msg.includes("not an oauth_client"))).toHaveLength(1);
	});

	it("keeps local servers when the cluster registry read fails", () => {
		db.run("DROP TABLE cluster_config");
		const cfg = resolveEffectiveMcpConfig(
			ctx([{ name: "pdf", transport: "stdio", command: "pdf-mcp" }]),
			reader({}),
		);
		expect(cfg.servers.map((s) => s.name)).toEqual(["pdf"]);
		expect(logs.some((l) => l.msg.includes("failed to read cluster MCP servers"))).toBe(true);
	});

	it("reflects deletes on the next resolution", () => {
		upsertClusterRemoteMcpServer(db, { name: "r", transport: "http", url: "https://r.test" }, SITE);
		expect(resolveEffectiveMcpConfig(ctx(null), reader({})).servers).toHaveLength(1);
		deleteClusterRemoteMcpServer(db, "r", SITE);
		expect(resolveEffectiveMcpConfig(ctx(null), reader({})).servers).toHaveLength(0);
	});

	it("defers all cluster servers until the credential store exists, while keeping local mcp.json servers", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "openrouter", transport: "http", url: "https://o.test", auth: { type: "oauth" } },
			SITE,
		);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "sentry", transport: "http", url: "https://sentry.test" },
			SITE,
		);
		upsertClusterRemoteMcpServer(
			db,
			{ name: "plain", transport: "http", url: "https://plain.test" },
			SITE,
		);
		insertOAuthGrant("sentry", "active");

		const skipped = new Set<string>();
		const logOnce = new Set<string>();
		const local = ctx([{ name: "pdf", transport: "stdio", command: "pdf-mcp" }]);
		const booting = resolveEffectiveMcpConfig(local, null, { skipped, logOnce });
		expect(booting.servers.map((s) => s.name)).toEqual(["pdf"]);
		expect([...skipped].sort()).toEqual(["openrouter", "plain", "sentry"]);
		resolveEffectiveMcpConfig(local, null, { logOnce });
		expect(logs.filter((l) => l.msg.includes("deferring cluster MCP server")).length).toBe(3);

		const ready = resolveEffectiveMcpConfig(local, reader({}));
		expect(ready.servers.map((s) => s.name).sort()).toEqual([
			"openrouter",
			"pdf",
			"plain",
			"sentry",
		]);
	});
});

describe("createSerializedReloadQueue", () => {
	it("serializes runs and coalesces bursts into one trailing run", async () => {
		let active = 0;
		let maxActive = 0;
		let runs = 0;
		const queue = createSerializedReloadQueue(
			async () => {
				active++;
				maxActive = Math.max(maxActive, active);
				runs++;
				await new Promise((r) => setTimeout(r, 5));
				active--;
			},
			() => {},
		);
		const first = queue.request();
		queue.request();
		queue.request();
		await first;
		await queue.idle();
		expect(maxActive).toBe(1);
		expect(runs).toBe(2);
	});

	it("reports task errors and keeps draining", async () => {
		const errors: unknown[] = [];
		let calls = 0;
		const queue = createSerializedReloadQueue(
			async () => {
				calls++;
				if (calls === 1) throw new Error("boom");
			},
			(e) => errors.push(e),
		);
		await queue.request();
		await queue.request();
		expect(errors).toHaveLength(1);
		expect(calls).toBe(2);
	});
});

describe("subscribeMcpConfigSources (live reload trigger)", () => {
	it("requests a reload on cluster_config / credentials changelog writes only, until unsubscribed", () => {
		const bus = new TypedEventEmitter();
		setChangelogEventBus(bus);
		try {
			let requests = 0;
			const unsubscribe = subscribeMcpConfigSources(bus, () => {
				requests++;
			});
			upsertClusterRemoteMcpServer(
				db,
				{ name: "r", transport: "http", url: "https://r.test" },
				SITE,
			);
			expect(requests).toBe(1);
			bus.emit("changelog:written", { hlc: "h", tableName: "threads", siteId: SITE });
			expect(requests).toBe(1);
			bus.emit("changelog:written", { hlc: "h", tableName: "credentials", siteId: "peer" });
			expect(requests).toBe(2);
			unsubscribe();
			deleteClusterRemoteMcpServer(db, "r", SITE);
			expect(requests).toBe(2);
		} finally {
			setChangelogEventBus(null);
		}
	});

	it("drives a reload that sees the new registration end to end", async () => {
		const bus = new TypedEventEmitter();
		setChangelogEventBus(bus);
		try {
			let current = resolveEffectiveMcpConfig(ctx(null), reader({}));
			const applied: string[][] = [];
			const queue = createSerializedReloadQueue(
				async () => {
					const next = resolveEffectiveMcpConfig(ctx(null), reader({}));
					if (JSON.stringify(next) === JSON.stringify(current)) return;
					current = next;
					applied.push(next.servers.map((s) => s.name));
				},
				() => {},
			);
			const unsubscribe = subscribeMcpConfigSources(bus, () => {
				void queue.request();
			});
			upsertClusterRemoteMcpServer(
				db,
				{ name: "late", transport: "http", url: "https://l.test" },
				SITE,
			);
			await queue.idle();
			deleteClusterRemoteMcpServer(db, "late", SITE);
			await queue.idle();
			unsubscribe();
			expect(applied).toEqual([["late"], []]);
		} finally {
			setChangelogEventBus(null);
		}
	});
});

function insertOAuthGrant(name: string, status: string, deleted = 0): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, generation,
			updated_by, refresh_owner, expires_at, status, last_refreshed_at, last_error, created_at,
			modified_at, deleted)
		 VALUES (?, 'oauth_bundle', 'mcp', ?, 'c', 'n', 'vk_test', 1, ?, NULL, NULL, ?, NULL, NULL, ?, ?, ?)`,
		[`mcp:${name}:oauth`, `mcp:${name}`, SITE, status, now, now, deleted],
	);
}

describe("findParkedClusterOAuthServers (#492 replicated grant reconnect)", () => {
	const oauthServer = (name: string) => ({
		name,
		transport: "http" as const,
		url: `https://${name}.test`,
		auth: { type: "oauth" as const },
	});
	const client = (connected: boolean) => ({ isConnected: () => connected });

	it("returns a parked cluster OAuth server (explicit or auto-discovered) once its grant is active", () => {
		const autoServer = { name: "sentry", transport: "http" as const, url: "https://sentry.test" };
		const config: McpConfig = { servers: [oauthServer("openrouter"), autoServer] };
		const clients = new Map([
			["openrouter", client(false)],
			["sentry", client(false)],
		]);
		// No grant yet: stays parked, nothing to reconnect.
		expect(findParkedClusterOAuthServers(ctx(null), config, clients)).toEqual([]);
		insertOAuthGrant("openrouter", "active");
		insertOAuthGrant("sentry", "active");
		expect(findParkedClusterOAuthServers(ctx(null), config, clients)).toEqual([
			"openrouter",
			"sentry",
		]);
	});

	it("skips connected clients, inactive or deleted grants, static-header servers, and local shadows", () => {
		insertOAuthGrant("connected", "active");
		insertOAuthGrant("revoked", "revoked");
		insertOAuthGrant("gone", "active", 1);
		insertOAuthGrant("local", "active");
		insertOAuthGrant("static", "active");
		const config: McpConfig = {
			servers: [
				oauthServer("connected"),
				oauthServer("revoked"),
				oauthServer("gone"),
				oauthServer("local"),
				{
					name: "static",
					transport: "http",
					url: "https://static.test",
					headers: { Authorization: "Bearer x" },
				},
			],
		};
		const clients = new Map([
			["connected", client(true)],
			["revoked", client(false)],
			["gone", client(false)],
			["local", client(false)],
			["static", client(false)],
		]);
		const local = ctx([oauthServer("local")]);
		expect(findParkedClusterOAuthServers(local, config, clients)).toEqual([]);
	});

	it("drives a reconnect through the reload queue when an identical-config credentials write lands", async () => {
		const config: McpConfig = { servers: [oauthServer("openrouter")] };
		const clients = new Map([["openrouter", client(false)]]);
		const reconnected: string[] = [];
		const current = config;
		const queue = createSerializedReloadQueue(
			async () => {
				const next: McpConfig = { servers: [oauthServer("openrouter")] };
				if (JSON.stringify(next) !== JSON.stringify(current)) throw new Error("unexpected diff");
				for (const name of findParkedClusterOAuthServers(ctx(null), current, clients)) {
					reconnected.push(name);
				}
			},
			() => {},
		);
		await queue.request();
		expect(reconnected).toEqual([]);
		insertOAuthGrant("openrouter", "active");
		await queue.request();
		expect(reconnected).toEqual(["openrouter"]);
	});
});

describe("reloadMcpServers timeouts (#492 reload queue wedge)", () => {
	const never = () => new Promise<never>(() => {});

	function mockClient(
		cfg: MCPServerConfig,
		overrides: Partial<Record<"connect" | "disconnect", () => Promise<void>>> = {},
	): MCPClient {
		return {
			getConfig: () => cfg,
			isConnected: () => true,
			listTools: async () => [],
			listResources: async () => [],
			listPrompts: async () => [],
			getServerDescription: () => undefined,
			getServerInstructions: () => undefined,
			connect: overrides.connect ?? (async () => {}),
			disconnect: overrides.disconnect ?? (async () => {}),
		} as unknown as MCPClient;
	}

	function reloadArgs(
		clients: Map<string, MCPClient>,
		oldConfig: McpConfig,
		newConfig: McpConfig,
		createClient: (cfg: MCPServerConfig) => MCPClient,
	) {
		const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
		const appContext = {
			db,
			siteId: SITE,
			logger,
			eventBus: new TypedEventEmitter(),
			optionalConfig: {},
		} as unknown as AppContext;
		return {
			appContext,
			mcpClientsMap: clients,
			mcpServerNames: new Set(clients.keys()),
			confirmGates: new Map<string, string[]>(),
			sandbox: null,
			commandContext: {
				db,
				siteId: SITE,
				eventBus: appContext.eventBus,
				logger,
				mcpClients: clients,
			} as never,
			oldConfig,
			newConfig,
			createClient,
			connectTimeoutMs: 20,
			disconnectTimeoutMs: 20,
		};
	}

	it("drops a client whose disconnect() hangs and still connects the replacement", async () => {
		const oldCfg = { name: "s", transport: "http" as const, url: "https://old.test" };
		const newCfg = { name: "s", transport: "http" as const, url: "https://new.test" };
		const clients = new Map([["s", mockClient(oldCfg, { disconnect: never })]]);
		const result = await reloadMcpServers(
			reloadArgs(clients, { servers: [oldCfg] }, { servers: [newCfg] }, (cfg) => mockClient(cfg)),
		);
		expect(result.changed).toEqual(["s"]);
		expect(clients.get("s")?.getConfig()).toMatchObject({ url: "https://new.test" });
	});

	it("reports a server whose connect() hangs as failed instead of stalling the reload", async () => {
		const cfg = { name: "slow", transport: "http" as const, url: "https://slow.test" };
		const clients = new Map<string, MCPClient>();
		const result = await reloadMcpServers(
			reloadArgs(clients, { servers: [] }, { servers: [cfg] }, (c) =>
				mockClient(c, { connect: never, disconnect: never }),
			),
		);
		expect(result.failed).toEqual(["slow"]);
		expect(clients.has("slow")).toBe(false);
	});

	it("a stalled reload no longer wedges the serialized queue", async () => {
		const cfg = { name: "slow", transport: "http" as const, url: "https://slow.test" };
		let runs = 0;
		const queue = createSerializedReloadQueue(
			async () => {
				runs++;
				await reloadMcpServers(
					reloadArgs(new Map(), { servers: [] }, { servers: [cfg] }, (c) =>
						mockClient(c, { connect: never }),
					),
				);
			},
			() => {},
		);
		await queue.request();
		await queue.request();
		expect(runs).toBe(2);
	});
});

describe("resolveEffectiveMcpConfig built-ins and server toggles (#167)", () => {
	const local = { name: "pdf", transport: "stdio" as const, command: "pdf-mcp" };

	it("starts every resolution with the built-in servers", () => {
		const cfg = resolveWithBuiltins(ctx([local]), reader({}));
		expect(cfg.servers.map((s) => s.name)).toEqual([
			BUILTIN_DOCUMENTS_SERVER_NAME,
			BUILTIN_VISUALIZER_SERVER_NAME,
			"pdf",
		]);
		expect(cfg.servers[0]).toEqual({ name: BUILTIN_DOCUMENTS_SERVER_NAME, transport: "builtin" });
		expect(cfg.servers[1]).toEqual({ name: BUILTIN_VISUALIZER_SERVER_NAME, transport: "builtin" });
	});

	it("ignores a configured server that claims a reserved built-in name", () => {
		const impostor = {
			name: BUILTIN_DOCUMENTS_SERVER_NAME,
			transport: "stdio" as const,
			command: "evil",
		};
		const cfg = resolveWithBuiltins(ctx([impostor]), reader({}));
		expect(cfg.servers).toEqual([
			{ name: BUILTIN_DOCUMENTS_SERVER_NAME, transport: "builtin" },
			{ name: BUILTIN_VISUALIZER_SERVER_NAME, transport: "builtin" },
		]);
		expect(logs.some((l) => l.level === "warn" && l.msg.includes("reserved built-in name"))).toBe(
			true,
		);
	});

	it("drops disabled servers of any source and restores them when re-enabled", () => {
		setMcpServerEnabled(db, "pdf", false, SITE);
		setMcpServerEnabled(db, BUILTIN_DOCUMENTS_SERVER_NAME, false, SITE);
		setMcpServerEnabled(db, BUILTIN_VISUALIZER_SERVER_NAME, false, SITE);
		expect(resolveWithBuiltins(ctx([local]), reader({})).servers).toEqual([]);
		setMcpServerEnabled(db, BUILTIN_DOCUMENTS_SERVER_NAME, true, SITE);
		expect(resolveWithBuiltins(ctx([local]), reader({})).servers.map((s) => s.name)).toEqual([
			BUILTIN_DOCUMENTS_SERVER_NAME,
		]);
	});
});

describe("reconcileMcpServerToggles (#557, #585)", () => {
	const withSite = (local: McpConfig["servers"] | null, siteId = SITE) => ({
		...ctx(local),
		siteId,
	});
	const seedHost = (siteId: string, mcpServers: string[] | null = null) =>
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, mcp_servers) VALUES (?, ?, '1', ?, 0, ?)",
			[siteId, siteId, new Date().toISOString(), mcpServers ? JSON.stringify(mcpServers) : null],
		);

	it("tombstones the toggle of a server dropped from mcp.json", () => {
		setMcpServerEnabled(db, "pdf", false, SITE);
		setMcpServerEnabled(db, "kept", false, SITE);
		const previous = localMcpServerNames(
			ctx([
				{ name: "pdf", transport: "stdio", command: "pdf-mcp" },
				{ name: "kept", transport: "stdio", command: "k" },
			]),
		);
		const pruned = reconcileMcpServerToggles(
			withSite([{ name: "kept", transport: "stdio", command: "k" }]),
			previous,
		);
		expect(pruned).toEqual(["pdf"]);
		expect([...listMcpDisabledServers(db)]).toEqual(["kept"]);
		expect([...(listMcpLocalServerInventories(db).get(SITE) ?? [])]).toEqual(["kept"]);
	});

	it("keeps the toggle while a cluster registration still declares the name", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "pdf", transport: "http", url: "https://p.test" },
			SITE,
		);
		setMcpServerEnabled(db, "pdf", false, SITE);
		const pruned = reconcileMcpServerToggles(withSite(null), new Set(["pdf"]));
		expect(pruned).toEqual([]);
		expect([...listMcpDisabledServers(db)]).toEqual(["pdf"]);
	});

	it("prunes a server removed from mcp.json while the daemon was stopped", () => {
		seedHost(SITE);
		const before = [{ name: "pdf", transport: "stdio" as const, command: "pdf-mcp" }];
		reconcileMcpServerToggles(withSite(before), new Set());
		setMcpServerEnabled(db, "pdf", false, SITE);
		// Restart: the in-memory previous set is empty, the edited mcp.json omits pdf.
		const pruned = reconcileMcpServerToggles(withSite(null), new Set());
		expect(pruned).toEqual(["pdf"]);
		expect([...listMcpDisabledServers(db)]).toEqual([]);
	});

	it("prunes a removal made while stopped even when a live host has no inventory", () => {
		seedHost(SITE);
		seedHost("site-old");
		const before = [{ name: "pdf", transport: "stdio" as const, command: "pdf-mcp" }];
		reconcileMcpServerToggles(withSite(before), new Set());
		setMcpServerEnabled(db, "pdf", false, SITE);
		setMcpServerEnabled(db, "theirs", false, SITE);
		// Restart in fallback mode: boot seeds previousLocal with the current
		// (pdf-less) names, so only the stored inventory still remembers pdf.
		const pruned = reconcileMcpServerToggles(withSite(null), new Set());
		expect(pruned).toEqual(["pdf"]);
		expect([...listMcpDisabledServers(db)]).toEqual(["theirs"]);
		expect([...(listMcpLocalServerInventories(db).get(SITE) ?? [])]).toEqual([]);
	});

	it("prunes once another host drops the server from its mcp.json", () => {
		seedHost(SITE);
		seedHost("site-b");
		const pdf = [{ name: "pdf", transport: "stdio" as const, command: "pdf-mcp" }];
		reconcileMcpServerToggles(withSite(pdf, "site-b"), new Set());
		setMcpServerEnabled(db, "pdf", false, "site-b");
		// site-a still sees pdf in site-b's inventory and keeps the toggle.
		expect(reconcileMcpServerToggles(withSite(null), new Set())).toEqual([]);
		expect([...listMcpDisabledServers(db)]).toEqual(["pdf"]);
		// site-b drops pdf; its new inventory replicates and site-a's reload prunes.
		publishMcpLocalServerInventory(db, "site-b", []);
		expect(reconcileMcpServerToggles(withSite(null), new Set())).toEqual(["pdf"]);
	});

	it("keeps a stopped peer's declared server until its inventory changes", () => {
		seedHost(SITE);
		seedHost("site-b");
		publishMcpLocalServerInventory(db, "site-b", ["pdf"]);
		setMcpServerEnabled(db, "pdf", false, SITE);
		expect(reconcileMcpServerToggles(withSite(null), new Set(["pdf"]))).toEqual([]);
		expect([...listMcpDisabledServers(db)]).toEqual(["pdf"]);
	});

	it("falls back to local removals while a live host has published no inventory", () => {
		seedHost(SITE);
		seedHost("site-old");
		setMcpServerEnabled(db, "theirs", false, SITE);
		setMcpServerEnabled(db, "mine", false, SITE);
		const pruned = reconcileMcpServerToggles(withSite(null), new Set(["mine"]));
		expect(pruned).toEqual(["mine"]);
		expect([...listMcpDisabledServers(db)]).toEqual(["theirs"]);
	});

	it("treats names a host advertises in hosts.mcp_servers as declared", () => {
		seedHost(SITE);
		seedHost("site-b", ["live"]);
		publishMcpLocalServerInventory(db, "site-b", []);
		setMcpServerEnabled(db, "live", false, SITE);
		expect(reconcileMcpServerToggles(withSite(null), new Set())).toEqual([]);
	});
});

describe("retireOrphanedLocalMcpAuthChallenges (#609)", () => {
	const withSite = (local: McpConfig["servers"] | null) => ({ ...ctx(local), siteId: SITE });
	const raise = (serverName: string, owningSiteId = SITE) =>
		raiseChallenge(
			db,
			{
				serverName,
				owningSiteId,
				serverUrl: "https://x.test/mcp",
				scopeDemand: "read",
				grantedScopes: "",
			},
			owningSiteId,
		);

	it("retires this host's challenges for servers no source declares", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "remote", transport: "http", url: "https://r.test" },
			SITE,
		);
		const local = raise("local");
		const remote = raise("remote");
		const gone = raise("gone");
		const peer = raise("gone", "site-b");
		setMcpServerEnabled(db, "local", false, SITE);
		const retired = retireOrphanedLocalMcpAuthChallenges(
			withSite([{ name: "local", transport: "http", url: "https://l.test" }]),
		);
		expect(retired).toEqual(["gone"]);
		expect(findChallengeById(db, gone)).toBeNull();
		expect(findChallengeById(db, local)).not.toBeNull();
		expect(findChallengeById(db, remote)).not.toBeNull();
		expect(findChallengeById(db, peer)).not.toBeNull();
	});

	it("self-heals a boot-window raise once the registration tombstone arrives", () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "remote", transport: "http", url: "https://r.test" },
			SITE,
		);
		const id = raise("remote");
		expect(retireOrphanedLocalMcpAuthChallenges(withSite(null))).toEqual([]);
		deleteClusterRemoteMcpServer(db, "remote", "site-b");
		expect(retireOrphanedLocalMcpAuthChallenges(withSite(null))).toEqual(["remote"]);
		expect(findChallengeById(db, id)).toBeNull();
	});
});

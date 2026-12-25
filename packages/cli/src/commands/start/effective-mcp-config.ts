/**
 * Effective MCP config (#492): this host's local `mcp.json` merged with the
 * cluster-registered remote MCP servers in `cluster_config['mcp.remote:*']`.
 *
 * Local entries win on a name collision. A cluster server's static headers and
 * OAuth client secret are decrypted from the replicated credential store
 * (#493) into the in-memory config only; a server whose credential cannot be
 * opened yet (vault key not synced) is skipped until a later reload.
 */

import type { Database } from "bun:sqlite";
import {
	type AppContext,
	adoptLegacyBmsMcpDisables,
	adoptLegacyBmsMcpPolicies,
	clearMcpServerToggle,
	findCredentialById,
	listClusterBmsMcpServers,
	listClusterRemoteMcpServers,
	listHostMcpInfo,
	listHostSiteIdAndName,
	listMcpDisabledServers,
	listMcpLocalServerInventories,
	publishMcpLocalServerInventory,
	retireOrphanedMcpAuthChallenges,
} from "@bound/core";
import {
	builtinMcpServerEntries,
	type ClusterBmsMcpServer,
	type ClusterRemoteMcpServer,
	type CredentialPayload,
	clusterRemoteMcpOAuthCredentialId,
	isBuiltinMcpServerName,
	type Logger,
	type McpConfig,
	type Result,
	resolveBmsMcpCwd,
	resolveBmsMcpNetwork,
	type TypedEventEmitter,
} from "@bound/shared";

type McpServerEntry = McpConfig["servers"][number];
type HttpMcpServerEntry = Extract<McpServerEntry, { transport: "http" }>;
type BmsMcpServerEntry = Extract<McpServerEntry, { transport: "bms" }>;

/** The credential-store read the merge needs (zero network hops, R-CS23). */
export interface EffectiveMcpCredentialReader {
	getDecryptedCredential(id: string): Result<CredentialPayload, string>;
}

export interface EffectiveMcpConfigOptions {
	/** Names already logged for a skip/collision, so repeated reloads log once per cause. */
	logOnce?: Set<string>;
	/** Filled with cluster servers skipped because a credential was unreadable. */
	skipped?: Set<string>;
}

function logOnce(seen: Set<string> | undefined, key: string, emit: () => void): void {
	if (seen) {
		if (seen.has(key)) return;
		seen.add(key);
	}
	emit();
}

/**
 * Build the in-memory http server entry for one cluster server, or null when a
 * referenced credential is not readable on this host yet.
 */
function materializeClusterRemoteMcpServer(
	server: ClusterRemoteMcpServer,
	credentials: EffectiveMcpCredentialReader | null,
	logger: Pick<Logger, "warn">,
	seen?: Set<string>,
): HttpMcpServerEntry | null {
	const entry: HttpMcpServerEntry = {
		name: server.name,
		transport: "http",
		url: server.url,
		...(server.allow_tools && { allow_tools: server.allow_tools }),
		...(server.confirm && { confirm: server.confirm }),
		...(server.log_level && { log_level: server.log_level }),
	};

	const open = (credentialId: string, purpose: string): CredentialPayload | null => {
		if (!credentials) {
			logOnce(seen, `${server.name}:${credentialId}:unavailable`, () =>
				logger.warn("[mcp] skipping cluster MCP server until the credential store is ready", {
					server: server.name,
					credential: credentialId,
					purpose,
				}),
			);
			return null;
		}
		const opened = credentials.getDecryptedCredential(credentialId);
		if (!opened.ok) {
			const reason = opened.error;
			logOnce(seen, `${server.name}:${credentialId}:${reason}`, () =>
				logger.warn(
					reason === "vault_key_unavailable"
						? "[mcp] skipping cluster MCP server until the vault key arrives"
						: "[mcp] skipping cluster MCP server: credential unreadable",
					{ server: server.name, credential: credentialId, purpose, reason },
				),
			);
			return null;
		}
		return opened.value;
	};

	if (server.headers_credential_id) {
		const payload = open(server.headers_credential_id, "headers");
		if (!payload) return null;
		if (payload.kind !== "header_map") {
			logOnce(seen, `${server.name}:${server.headers_credential_id}:kind`, () =>
				logger.warn("[mcp] skipping cluster MCP server: headers credential is not a header_map", {
					server: server.name,
					credential: server.headers_credential_id,
					kind: payload.kind,
				}),
			);
			return null;
		}
		entry.headers = { ...payload.headers };
	}

	if (server.auth?.type === "oauth") {
		const auth: NonNullable<HttpMcpServerEntry["auth"]> = {
			type: "oauth",
			...(server.auth.scopes && { scopes: server.auth.scopes }),
			...(server.auth.client_id && { client_id: server.auth.client_id }),
		};
		if (server.auth.client_secret_credential_id) {
			const payload = open(server.auth.client_secret_credential_id, "oauth_client");
			if (!payload) return null;
			if (payload.kind !== "oauth_client") {
				logOnce(seen, `${server.name}:${server.auth.client_secret_credential_id}:kind`, () =>
					logger.warn(
						"[mcp] skipping cluster MCP server: client credential is not an oauth_client",
						{
							server: server.name,
							credential: server.auth?.client_secret_credential_id,
							kind: payload.kind,
						},
					),
				);
				return null;
			}
			if (!auth.client_id) auth.client_id = payload.client_id;
			if (payload.client_secret) auth.client_secret = payload.client_secret;
		}
		entry.auth = auth;
	}

	return entry;
}

/**
 * Merge local `mcp.json` with live cluster-registered remote MCP servers.
 * Returns null only when neither source declares a server and `mcp.json` is
 * absent, matching the shape callers already treat as "no MCP config".
 */
export function resolveEffectiveMcpConfig(
	appContext: Pick<AppContext, "db" | "optionalConfig" | "logger">,
	credentials: EffectiveMcpCredentialReader | null,
	options: EffectiveMcpConfigOptions = {},
): McpConfig {
	const local = appContext.optionalConfig.mcp;
	const localServers: McpServerEntry[] = local?.ok ? [...(local.value as McpConfig).servers] : [];
	const localNames = new Set(localServers.map((s) => s.name));

	let cluster: ReturnType<typeof listClusterRemoteMcpServers> = [];
	try {
		cluster = listClusterRemoteMcpServers(appContext.db);
	} catch (error) {
		appContext.logger.warn("[mcp] failed to read cluster MCP servers", {
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const merged: McpServerEntry[] = [...localServers];
	for (const { server } of cluster) {
		if (localNames.has(server.name)) {
			logOnce(options.logOnce, `${server.name}:collision`, () =>
				appContext.logger.info(
					"[mcp] local mcp.json server shadows the cluster-registered server of the same name",
					{ server: server.name },
				),
			);
			continue;
		}
		// Every cluster server either reads a static-header/client-secret credential
		// or rides ClusterAwareMcpTokenStore for automatic OAuth discovery (which
		// calls credentialService on connect). Defer all of them until Phase 5
		// constructs CredentialService so Phase 2 never hits a transient store error.
		if (!credentials) {
			logOnce(options.logOnce, `${server.name}:credentials:unavailable`, () =>
				appContext.logger.debug(
					"[mcp] deferring cluster MCP server until the credential store is ready",
					{ server: server.name },
				),
			);
			options.skipped?.add(server.name);
			continue;
		}
		const entry = materializeClusterRemoteMcpServer(
			server,
			credentials,
			appContext.logger,
			options.logOnce,
		);
		if (entry) merged.push(entry);
		else options.skipped?.add(server.name);
	}

	// BMS-jailed servers (#467) need no credentials; they run in the local
	// unkernel guest, so every host materializes them. A local or remote entry
	// of the same name wins.
	let bms: ReturnType<typeof listClusterBmsMcpServers> = [];
	try {
		bms = listClusterBmsMcpServers(appContext.db);
	} catch (error) {
		appContext.logger.warn("[mcp] failed to read BMS-jailed MCP servers", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	const taken = new Set([...localNames, ...cluster.map((entry) => entry.server.name)]);
	for (const { server } of bms) {
		if (taken.has(server.name)) {
			logOnce(options.logOnce, `${server.name}:bms-collision`, () =>
				appContext.logger.info(
					"[mcp] a local or remote MCP server shadows the BMS-jailed server of the same name",
					{ server: server.name },
				),
			);
			continue;
		}
		merged.push(materializeClusterBmsMcpServer(server));
	}

	// Built-in servers (#167) are code, not configuration: their names are
	// reserved, so no local, remote, or BMS entry can replace them.
	const configured = merged.filter((entry) => {
		if (!isBuiltinMcpServerName(entry.name)) return true;
		logOnce(options.logOnce, `${entry.name}:builtin-reserved`, () =>
			appContext.logger.warn(
				"[mcp] ignoring a configured MCP server that uses a reserved built-in name",
				{ server: entry.name, transport: entry.transport },
			),
		);
		return false;
	});
	const withBuiltins: McpServerEntry[] = [...builtinMcpServerEntries(), ...configured];

	// Operator on/off toggle (#167): a disabled server of any source is left
	// out of the effective config, so the reload diff disconnects it.
	let disabled = new Set<string>();
	try {
		disabled = listMcpDisabledServers(appContext.db);
	} catch (error) {
		appContext.logger.warn("[mcp] failed to read MCP server toggles", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return { servers: withBuiltins.filter((entry) => !disabled.has(entry.name)) };
}

/** Names this host's local `mcp.json` declares (empty when absent or invalid). */
export function localMcpServerNames(appContext: Pick<AppContext, "optionalConfig">): Set<string> {
	const local = appContext.optionalConfig.mcp;
	return new Set(local?.ok ? (local.value as McpConfig).servers.map((s) => s.name) : []);
}

/** Names declared by a cluster source: remote registrations and BMS-jailed rows. */
function clusterDeclaredMcpServerNames(db: Database): Set<string> {
	const names = new Set<string>();
	for (const { server } of listClusterRemoteMcpServers(db)) names.add(server.name);
	for (const { server } of listClusterBmsMcpServers(db)) names.add(server.name);
	return names;
}

function parseServerList(value: string | null): string[] {
	if (!value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((name): name is string => typeof name === "string")
			: [];
	} catch {
		return [];
	}
}

/**
 * Reconcile the on/off toggles against every source that declares a server
 * (#557, #585). Publishes this host's local `mcp.json` names as its
 * `mcp.local_servers:<site_id>` inventory, so other hosts see a switched-off
 * server it still declares. A toggle is pruned once no source declares its
 * name: no cluster registration, BMS-jailed row, built-in, published host
 * inventory, or advertised `hosts.mcp_servers` entry.
 *
 * A stale or offline host keeps its last inventory, so its servers stay
 * declared. A live host that has published no inventory could still declare
 * any name, so while one exists this host only prunes names that left its own
 * `mcp.json` and that no known source declares. Those names are this host's
 * stored inventory (read before it is overwritten, so a removal made while
 * the daemon was stopped is still visible after a restart) plus
 * `previousLocal`, minus the current names. Returns the pruned names.
 */
export function reconcileMcpServerToggles(
	appContext: Pick<AppContext, "db" | "optionalConfig" | "logger" | "siteId">,
	previousLocal: ReadonlySet<string>,
): string[] {
	const { db, siteId, logger } = appContext;
	const current = localMcpServerNames(appContext);
	let declared: Set<string>;
	let fullInventory: boolean;
	let storedOwn: ReadonlySet<string>;
	try {
		// Copy legacy BMS tool lists and disables aside before an older host's
		// remove/reinstall of `mcp.bms:<name>` or toggle prune can erase them.
		adoptLegacyBmsMcpPolicies(db, siteId);
		adoptLegacyBmsMcpDisables(db, siteId);
		storedOwn = listMcpLocalServerInventories(db).get(siteId) ?? new Set();
		publishMcpLocalServerInventory(db, siteId, current);
		declared = clusterDeclaredMcpServerNames(db);
		const inventories = listMcpLocalServerInventories(db);
		for (const names of inventories.values()) for (const name of names) declared.add(name);
		for (const host of listHostMcpInfo(db)) {
			for (const name of parseServerList(host.mcp_servers)) declared.add(name);
		}
		fullInventory = listHostSiteIdAndName(db).every((host) => inventories.has(host.site_id));
	} catch (error) {
		logger.warn("[mcp] skipping MCP toggle pruning: cannot read MCP server sources", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
	const candidates = fullInventory
		? [...listMcpDisabledServers(db)]
		: [...new Set([...storedOwn, ...previousLocal])].filter((name) => !current.has(name));
	const pruned: string[] = [];
	for (const name of candidates) {
		if (declared.has(name) || isBuiltinMcpServerName(name)) continue;
		if (clearMcpServerToggle(db, name, siteId)) pruned.push(name);
	}
	if (pruned.length > 0) {
		logger.info("[mcp] pruned toggles of servers no source declares", { servers: pruned });
	}
	return pruned;
}

/**
 * Retire this host's `pending` / `failed` OAuth challenges for servers it no
 * longer declares (#609): no local `mcp.json` entry, cluster registration,
 * BMS-jailed row, or built-in. Runs on every reload, so a challenge raised in
 * a boot window before a removal arrived self-heals once catch-up delivers
 * the tombstone. A disabled server still counts as declared: switching it off
 * keeps its config, so its authorization state stays. Returns the retired
 * server names.
 */
export function retireOrphanedLocalMcpAuthChallenges(
	appContext: Pick<AppContext, "db" | "optionalConfig" | "logger" | "siteId">,
): string[] {
	const { db, siteId, logger } = appContext;
	let retired: string[];
	try {
		const declared = clusterDeclaredMcpServerNames(db);
		for (const name of localMcpServerNames(appContext)) declared.add(name);
		for (const entry of builtinMcpServerEntries()) declared.add(entry.name);
		retired = retireOrphanedMcpAuthChallenges(db, siteId, declared, siteId);
	} catch (error) {
		logger.warn("[mcp] skipping orphaned MCP auth challenge cleanup", {
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
	if (retired.length > 0) {
		logger.info("[mcp] retired auth challenges of removed MCP servers", { servers: retired });
	}
	return retired;
}

/** The in-memory `bms` server entry for one cluster BMS registration, with operator policy applied. */
export function materializeClusterBmsMcpServer(server: ClusterBmsMcpServer): BmsMcpServerEntry {
	return {
		name: server.name,
		transport: "bms",
		command: server.command,
		...(server.args && { args: server.args }),
		cwd: resolveBmsMcpCwd(server),
		...(server.env && { env: server.env }),
		network: resolveBmsMcpNetwork(server),
		...(server.runtimes && server.runtimes.length > 0 && { runtimes: server.runtimes }),
		...(server.allow_tools && { allow_tools: server.allow_tools }),
		...(server.confirm && { confirm: server.confirm }),
		...(server.log_level && { log_level: server.log_level }),
	};
}

/**
 * Cluster OAuth servers whose client is parked (not connected) while their
 * shared `mcp:<name>:oauth` grant is live in the credential store. A grant
 * authorized on another host replicates as a `credentials` write that leaves
 * the effective config byte-identical (the oauth bundle is not part of the
 * merge), so the config diff alone never reconnects these; the caller does.
 * Local `mcp.json` shadows are excluded: they use the host-local token store.
 */
export function findParkedClusterOAuthServers(
	appContext: Pick<AppContext, "optionalConfig"> & { db: Database },
	config: McpConfig,
	clients: ReadonlyMap<string, { isConnected(): boolean }>,
): string[] {
	const local = appContext.optionalConfig.mcp;
	const localNames = new Set(
		local?.ok ? (local.value as McpConfig).servers.map((s) => s.name) : [],
	);
	const parked: string[] = [];
	for (const entry of config.servers) {
		if (entry.transport !== "http") continue;
		if (localNames.has(entry.name)) continue;
		// Explicit OAuth OR auto-discovered cluster OAuth (no static headers, matching mcp-oauth-wiring).
		const usesOAuth = entry.auth?.type === "oauth" || !entry.headers;
		if (!usesOAuth) continue;
		const client = clients.get(entry.name);
		if (!client || client.isConnected()) continue;
		const grant = findCredentialById(appContext.db, clusterRemoteMcpOAuthCredentialId(entry.name));
		if (grant && grant.deleted === 0 && grant.status === "active") parked.push(entry.name);
	}
	return parked;
}

/** Tables whose writes can change the effective MCP config. */
const MCP_CONFIG_SOURCE_TABLES = new Set(["cluster_config", "credentials"]);

/**
 * Subscribe `request` to `changelog:written` for the tables that feed the
 * effective MCP config (local and replicated writes both emit it). Returns the
 * unsubscribe for shutdown.
 */
export function subscribeMcpConfigSources(
	eventBus: Pick<TypedEventEmitter, "on" | "off">,
	request: () => void,
): () => void {
	const listener = (event: { tableName: string }): void => {
		if (MCP_CONFIG_SOURCE_TABLES.has(event.tableName)) request();
	};
	eventBus.on("changelog:written", listener);
	return () => eventBus.off("changelog:written", listener);
}

/** Each request joins the next pass; fire-and-forget callers get a logged error. */
export function createSerializedReloadQueue(
	task: () => Promise<void>,
	onError: (error: unknown) => void,
) {
	type Outcome = { ok: true } | { ok: false; error: unknown };
	type Pass = ReturnType<typeof Promise.withResolvers<Outcome>>;
	let running: Promise<void> | undefined;
	let pending: Pass | undefined;
	let closed = false;

	const drain = async (first: Pass): Promise<void> => {
		let pass: Pass | undefined = first;
		try {
			while (pass) {
				try {
					await task();
					pass.resolve({ ok: true });
				} catch (error) {
					pass.resolve({ ok: false, error });
					onError(error);
				}
				pass = pending;
				pending = undefined;
			}
		} finally {
			running = undefined;
		}
	};

	const enqueue = () => {
		if (closed) return;
		if (running) {
			pending ??= Promise.withResolvers<Outcome>();
			return { pass: pending.promise, drain: running };
		}
		const first = Promise.withResolvers<Outcome>();
		// Latch before invoking task: task can synchronously enqueue via changelog.
		running = Promise.resolve().then(() => {
			if (!closed) return drain(first);
			first.resolve({ ok: false, error: new Error("Reload queue is closed") });
			running = undefined;
		});
		return { pass: first.promise, drain: running };
	};

	return {
		request: () => enqueue()?.drain ?? Promise.resolve(),
		async requestChecked(): Promise<void> {
			const request = enqueue();
			if (!request) throw new Error("Reload queue is closed");
			const result = await request.pass;
			if (!result.ok) throw result.error;
		},
		idle: () => running ?? Promise.resolve(),
		close(): void {
			closed = true;
			pending?.resolve({ ok: false, error: new Error("Reload queue is closed") });
			pending = undefined;
		},
	};
}

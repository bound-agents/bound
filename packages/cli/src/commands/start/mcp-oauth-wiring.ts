/**
 * MCP OAuth bridge-integration wiring (slice 3.5).
 *
 * MCP OAuth RFC: docs/design/specs/2026-09-21-mcp-oauth.md, R-MO2 (provider
 * construction + wiring clause), R-MO11/R-MO14-16b (settle-and-wake glue),
 * R-MO17/R-MO19/R-MO20 (resolver bridge + owner exchange).
 *
 * Slices 1-3 built every seam; this module constructs the runtime objects and
 * hands them to the connect site, the web callback route, and the relay
 * processor so the feature runs end to end.
 *
 * ONE token store per host (the `config/mcp-auth.json` file has a single
 * serialized writer, R-MO22) and ONE raise debouncer, both shared across every
 * oauth-configured server's provider. The resolver and owner-exchange consumer
 * read the same store. Local servers without an `auth` block get no provider and
 * keep byte-identical behavior (R-MO2); cluster-registered servers with neither
 * `auth` nor static `headers` get an auto-discovering provider.
 */

import {
	ClusterAwareMcpTokenStore,
	type ClusterMcpCredentialCustody,
	type CoLocationServerConfig,
	type CoLocationTokenResult,
	consumeHandoff,
	defaultMcpAuthPath,
	type ExchangeOutcome,
	getCoLocationAccessToken,
	handleOwnerMcpAppProxy,
	type MCPServerConfig,
	McpChallengeResolver,
	McpOAuthProvider,
	type McpTokenCustody,
	McpTokenStore,
	type OwnerServerConfig,
	RaiseDebouncer,
	type ResolverAttempt,
	type ResolverServerConfig,
	raiseAuthChallenge,
	writeHandoff,
} from "@bound/agent";
import {
	type AppContext,
	type ChallengeDemand,
	findChallengeById,
	findChallengesByServerName,
	getClusterRemoteMcpServer,
	getMcpDisabledTools,
	listClusterRemoteMcpServers,
} from "@bound/core";
import type { McpConfig } from "@bound/shared";
import type { OauthMcpResolverBridge } from "@bound/web";

/** The oauth-relevant slice of an http MCP server, extracted from `MCPServerConfig`. */
interface OauthServerEntry {
	name: string;
	url: string;
	confirm?: string[];
	allow_tools?: string[];
	scopes?: string[];
	clientId?: string;
	clientSecret?: string;
}

/**
 * The runtime objects the CLI start path wires into three seams: the MCP
 * connect site (provider factory, R-MO2), the web callback route (resolver
 * bridge, R-MO17/R-MO27), and the relay processor (owner-exchange handoff
 * consumer, R-MO19/R-MO20). Null when no http server declares an `auth` block.
 */
export interface McpOAuthWiring {
	/**
	 * Shared token custody. Local `mcp.json` servers use the per-host file
	 * (single serialized writer, R-MO22); cluster-registered servers dispatch to
	 * the replicated credential store (`mcp:<name>:oauth`, R-CS15/R-CS24).
	 */
	store: McpTokenCustody;
	/**
	 * Build the v2 `OAuthClientProvider` for one oauth-configured server (R-MO2).
	 * The connect site assigns the returned provider to `serverConfig.authProvider`.
	 * Returns null for a server with no `auth` block — leave `authProvider` unset.
	 */
	providerFor(server: MCPServerConfig): McpOAuthProvider | null;
	/** The resolver bridge backing `GET /oauth/mcp/callback` + `POST /oauth/mcp/claim`. */
	bridge: OauthMcpResolverBridge;
	/**
	 * The owner-exchange handoff consumer for `relayProcessor.setMcpAuthHandoffConsumer`.
	 * Consumes both LOCAL_WORK_TARGET (self-owned) and peer-transferred handoffs.
	 */
	consumeHandoffPayload: (payload: Record<string, unknown>) => Promise<void>;
	/**
	 * Co-location token accessor (R-MO27b LEG A). Returns a live access token for a
	 * locally-configured oauth server, running the refresh path. The MCP-Apps proxy
	 * calls this to attach `Authorization: Bearer` at THIS host's fetch edge when it
	 * is the server's owner. `no_bundle` / lost-grant surface so the route can 401
	 * naming the pending challenge instead of an unauthenticated upstream fetch.
	 */
	getAccessTokenForServer(serverName: string): Promise<CoLocationTokenResult>;
	/**
	 * Owner-side MCP-App proxy consumer (R-MO27b LEG B). Runs on the OWNING host of
	 * an app-bearing server when the serving web host relays a `mcp_app_proxy` row
	 * here: resolves the upstream URL from its own config, attaches its own token,
	 * performs the fetch, and returns the upstream status/headers/body. The owner
	 * NEVER receives or echoes a browser credential (the relay strips them).
	 */
	handleMcpAppProxy(
		payload: {
			server_name: string;
			method: string;
			headers: Record<string, string>;
			body_base64: string;
		},
		fetchImpl?: typeof globalThis.fetch,
	): Promise<{ status: number; headers: Record<string, string>; body_base64: string }>;
}

/** The live MCP config source: the merged effective config (local `mcp.json` + cluster). */
export type McpConfigSource = () => McpConfig | null;

/** Default source: this host's local `mcp.json` only. */
function localMcpConfigSource(appContext: AppContext): McpConfigSource {
	return () => {
		const mcpResult = appContext.optionalConfig.mcp;
		return mcpResult?.ok ? (mcpResult.value as McpConfig) : null;
	};
}

/** Names this host declares in its own `mcp.json` (they shadow cluster registrations). */
function localMcpServerNames(appContext: AppContext): Set<string> {
	const cfg = localMcpConfigSource(appContext)();
	return new Set(cfg?.servers.map((s) => s.name) ?? []);
}

/**
 * Read the oauth-capable http servers out of the live MCP config. A server is
 * oauth-capable when it declares `auth: { type: "oauth" }`, OR when it is a
 * cluster-registered server (#492) with neither an `auth` block nor static
 * `headers` — those servers auto-discover OAuth from the upstream's 401 so an
 * operator can register a remote server with just a name and URL. Local
 * `mcp.json` servers without `auth` stay unauthenticated (R-MO2).
 *
 * Cluster registrations are also read straight from `cluster_config`: a server
 * whose last connect attempt failed is dropped from the effective config so
 * the next reload retries it, yet the owner must still resolve its config to
 * exchange an incoming `mcp_auth_handoff` instead of dead-lettering it.
 */
function oauthServers(
	db: AppContext["db"],
	getMcpConfig: McpConfigSource,
	localNames: Set<string>,
	isClusterServer: (name: string) => boolean,
): Map<string, OauthServerEntry> {
	const out = new Map<string, OauthServerEntry>();
	const cfg = getMcpConfig();
	for (const s of cfg?.servers ?? []) {
		if (s.transport !== "http" || !s.url) continue;
		if (s.auth?.type === "oauth") {
			out.set(s.name, {
				name: s.name,
				url: s.url,
				confirm: s.confirm,
				allow_tools: s.allow_tools,
				scopes: s.auth.scopes,
				clientId: s.auth.client_id,
				clientSecret: s.auth.client_secret,
			});
		} else if (!s.auth && !s.headers && isClusterServer(s.name)) {
			out.set(s.name, { name: s.name, url: s.url, confirm: s.confirm, allow_tools: s.allow_tools });
		}
	}
	for (const { server } of listClusterRemoteMcpServers(db)) {
		if (out.has(server.name) || localNames.has(server.name)) continue;
		// Static-header registrations never use OAuth; everything else is either
		// explicit OAuth or auto-discovered OAuth.
		if (server.headers_credential_id) continue;
		out.set(server.name, {
			name: server.name,
			url: server.url,
			confirm: server.confirm,
			allow_tools: server.allow_tools,
			scopes: server.auth?.scopes,
			clientId: server.auth?.client_id,
		});
	}
	return out;
}

/**
 * Construct the MCP OAuth runtime wiring. Always on: cluster-registered remote
 * MCP servers (#492) can declare OAuth after boot, so the wiring cannot be
 * skipped when the boot-time config has no oauth server. Every lookup reads the
 * live config through `getMcpConfig`.
 *
 * `configDir` locates `config/mcp-auth.json` beside `mcp.json` (R-MO5).
 * `reconnect` re-runs MCP connect for a server that resolved connect-time auth
 * (R-MO13b); wired by the caller against the live client map.
 * `webPort` is the daemon's loopback callback port (R-MO27); injected for tests.
 * `fetchFn` is the HTTP client the resolver uses for live discovery/DCR at claim
 * time; defaults to `globalThis.fetch` and is injected for tests.
 * `getMcpConfig` is the live effective MCP config; defaults to local `mcp.json`.
 * `getCredentialService` is the replicated credential store (#493), read per
 * call because it is constructed after MCP wiring at startup; cluster-registered
 * OAuth servers keep their token bundle there instead of `mcp-auth.json`.
 */
export function createMcpOAuthWiring(
	appContext: AppContext,
	configDir: string,
	reconnect: (serverName: string) => Promise<void> | void,
	webPort = 3001,
	fetchFn: typeof fetch = globalThis.fetch,
	getMcpConfig: McpConfigSource = localMcpConfigSource(appContext),
	getCredentialService: () => ClusterMcpCredentialCustody | null = () => null,
): McpOAuthWiring {
	const { db, siteId, logger } = appContext;
	// A server is cluster-custodied when it is registered in cluster_config and
	// not shadowed by this host's own mcp.json entry of the same name.
	const isClusterServer = (name: string): boolean =>
		!localMcpServerNames(appContext).has(name) && getClusterRemoteMcpServer(db, name) !== null;
	const store = new ClusterAwareMcpTokenStore({
		db,
		siteId,
		local: new McpTokenStore(defaultMcpAuthPath(configDir)),
		getCredentialService,
		isClusterServer,
		clientSecretRef: (name) =>
			getClusterRemoteMcpServer(db, name)?.server.auth?.client_secret_credential_id,
	});
	const debouncer = new RaiseDebouncer();
	const liveOauthServers = (): Map<string, OauthServerEntry> =>
		oauthServers(db, getMcpConfig, localMcpServerNames(appContext), isClusterServer);

	const providerFor = (server: MCPServerConfig): McpOAuthProvider | null => {
		if (server.transport !== "http" || !server.url) return null;
		const explicitOauth = server.auth?.type === "oauth" ? server.auth : null;
		// Cluster-registered servers with no auth block and no static headers
		// auto-discover OAuth: a no-auth upstream never 401s, so the provider is
		// inert; an OAuth upstream's 401 drives discovery and raises the shared
		// challenge. Local mcp.json servers without `auth` keep R-MO2 behavior.
		const autoDiscover =
			!explicitOauth && !server.auth && !server.headers && isClusterServer(server.name);
		if (!explicitOauth && !autoDiscover) return null;
		return new McpOAuthProvider(
			db,
			store,
			{
				name: server.name,
				url: server.url,
				scopes: explicitOauth?.scopes,
				clientId: explicitOauth?.client_id,
				clientSecret: explicitOauth?.client_secret,
			},
			// The owning site of a locally-configured server is THIS host (R-MO6);
			// a cluster-registered server is owned by its bundle's refresh_owner
			// (default hub, R-CS15) so the cluster raises one shared challenge.
			() => store.owningSiteFor(server.name),
			debouncer,
			// Invalidation WARNs name the server, scope, and OAuth cause (#318).
			logger,
		);
	};

	// Read live OAuth server config on every lookup rather than capturing the
	// startup snapshot, so servers added or edited via SIGHUP hot-reload or a
	// cluster registration are immediately claimable and exchangeable without a
	// daemon restart.
	const resolveResolverConfig = (serverName: string): ResolverServerConfig | null => {
		const s = liveOauthServers().get(serverName);
		if (!s) return null;
		return { name: s.name, url: s.url, scopes: s.scopes, clientId: s.clientId };
	};
	const resolver = new McpChallengeResolver(db, resolveResolverConfig, fetchFn, webPort);

	// The owner reads its own live config (url + client credentials it holds, R-MO4)
	// to perform the code-for-token exchange (R-MO20).
	const resolveOwnerConfig = (
		serverName: string,
	): (OwnerServerConfig & CoLocationServerConfig) | null => {
		const s = liveOauthServers().get(serverName);
		if (!s) return null;
		return {
			name: s.name,
			url: s.url,
			confirm: s.confirm,
			allow_tools: s.allow_tools,
			scopes: s.scopes,
			clientId: s.clientId,
			clientSecret: s.clientSecret,
		};
	};

	const consumeHandoffPayload = async (payload: Record<string, unknown>): Promise<void> => {
		// The relay-processor validated the payload against mcpAuthHandoffPayloadSchema
		// before calling us; consumeHandoff re-narrows via its typed param.
		const outcome: ExchangeOutcome = await consumeHandoff(db, payload as never, {
			siteId,
			store,
			resolveConfig: resolveOwnerConfig,
			reconnect,
		});
		// Make every exchange disposition observable (no silent discard). A `dropped`
		// or transient `dead_letter` leaves the challenge pending BY DESIGN; without this
		// the operator sees a stuck "needs authorization" badge with nothing in the logs.
		const challengeId = String(payload.challenge_id ?? "");
		const server = String(payload.server_name ?? "");
		if (outcome.kind === "resolved") {
			logger.info("[mcp-oauth] handoff resolved", {
				challengeId,
				server,
				grantedScopes: outcome.grantedScopes,
			});
		} else if (outcome.kind === "failed") {
			logger.warn("[mcp-oauth] handoff failed", { challengeId, server, reason: outcome.reason });
		} else if (outcome.kind === "dropped") {
			logger.warn("[mcp-oauth] handoff dropped", { challengeId, server, reason: outcome.reason });
		} else {
			logger.error("[mcp-oauth] handoff dead-lettered", {
				challengeId,
				server,
				reason: outcome.reason,
			});
			// A dead-letter throw surfaces to the durable-work claim so the row is
			// not acked (R-MO21 redrive). resolved/failed/dropped are terminal acks.
			throw new Error(`mcp_auth_handoff dead-lettered: ${outcome.reason}`);
		}
	};

	// LEG A + LEG B (R-MO27b) delegate to the shared owner-side co-location helper
	// in @bound/agent (which holds the MCP SDK dependency), so this CLI package
	// stays free of a direct `@modelcontextprotocol/client` import. `resolveOwnerConfig`
	// reads the owner's live config (url + client credentials it holds) at call time.
	const getAccessTokenForServer = (
		serverName: string,
	): ReturnType<typeof getCoLocationAccessToken> =>
		getCoLocationAccessToken(store, serverName, resolveOwnerConfig);

	const handleMcpAppProxy = (
		payload: {
			server_name: string;
			method: string;
			headers: Record<string, string>;
			body_base64: string;
		},
		fetchImpl?: typeof globalThis.fetch,
	): Promise<{ status: number; headers: Record<string, string>; body_base64: string }> =>
		handleOwnerMcpAppProxy(store, resolveOwnerConfig, payload, fetchImpl, (name) =>
			getMcpDisabledTools(db, name),
		);

	// Map a login target (`--challenge <id>` or `--mcp <server>`) to the one
	// challenge id the resolver should claim (R-MO17 name-based claim). A
	// challenge id passes straight through. A server name resolves to its single
	// live challenge; with none, it raises first when the server is locally
	// oauth-configured (pre-authorization before first use) and errors actionably
	// otherwise. All error strings are operator-facing — they surface verbatim as
	// the CLI failure text.
	const resolveClaimTarget = (target: {
		challengeId?: string;
		serverName?: string;
	}): { ok: true; challengeId: string } | { ok: false; error: string } => {
		if (target.challengeId) {
			return { ok: true, challengeId: target.challengeId };
		}
		const serverName = target.serverName;
		if (!serverName) {
			return { ok: false, error: "claim requires a challenge id or a server name" };
		}

		const rows = findChallengesByServerName(db, serverName);
		if (rows.length > 1) {
			// Multiple owning sites configure this name; the operator must say which
			// one by challenge id (R-MO6 identity is per owning site).
			const list = rows
				.map((r) => `  • ${r.id} (owned by site ${r.owning_site_id}, ${r.status})`)
				.join("\n");
			return {
				ok: false,
				error: `server "${serverName}" has challenges on more than one host; re-run with the specific challenge id:\n${list}`,
			};
		}
		if (rows.length === 1) {
			return { ok: true, challengeId: rows[0].id };
		}

		// No existing challenge. Raise one if this host locally oauth-configures the
		// server (pre-authorization), else send the operator to the config.
		const entry = liveOauthServers().get(serverName);
		if (!entry) {
			return {
				ok: false,
				error: `no MCP server named "${serverName}" is configured with OAuth on this host; add it to ${configDir}/mcp.json with auth:{type:"oauth"}, or run from the host that owns it`,
			};
		}
		const demand: ChallengeDemand = {
			serverName: entry.name,
			owningSiteId: store.owningSiteFor(entry.name),
			serverUrl: entry.url,
			scopeDemand: entry.scopes?.join(" ") ?? "",
			grantedScopes: "",
			clientId: entry.clientId ?? null,
		};
		const outcome = raiseAuthChallenge(db, demand, siteId, debouncer);
		// A fresh pre-auth raise always lands pending; confirm the row before claiming.
		const raised = findChallengeById(db, outcome.challengeId);
		if (raised?.status !== "pending") {
			return {
				ok: false,
				error: `could not raise a pending challenge for "${serverName}" (its last attempt is ${raised?.status ?? "missing"}); resolve the prior failure or retry`,
			};
		}
		return { ok: true, challengeId: outcome.challengeId };
	};

	// writes the handoff to the owning host; a self-owned challenge targets
	// LOCAL_WORK_TARGET and is consumed in-process by the same relay lane.
	const bridge: OauthMcpResolverBridge = {
		attemptForState(state: string): ResolverAttempt | null {
			return resolver.attemptForState(state);
		},
		forwardOutcome(attempt, outcome): void {
			const row = findChallengeOwner(appContext, attempt.challengeId);
			writeHandoff(db, {
				attempt,
				outcome,
				ownerSiteId: row ?? siteId,
				localSiteId: siteId,
			});
			resolver.discardAttempt(attempt.challengeId);
		},
		async claimForLogin(
			target,
		): Promise<
			{ ok: true; authorizeUrl: string; challengeId: string } | { ok: false; error: string }
		> {
			// Resolve the challenge id this login targets, then claim it exactly like
			// claim-by-id. `bound login --mcp <server>` passes a server name; we map it
			// to the one challenge id to claim (R-MO17 name-based claim).
			const resolved = resolveClaimTarget(target);
			if (!resolved.ok) {
				return { ok: false, error: resolved.error };
			}
			const result = await resolver.claim(resolved.challengeId);
			if (!result.ok) {
				return { ok: false, error: result.error.detail };
			}
			return {
				ok: true,
				authorizeUrl: result.value.authorizationUrl,
				challengeId: result.value.challengeId,
			};
		},
	};
	return {
		store,
		providerFor,
		bridge,
		consumeHandoffPayload,
		getAccessTokenForServer,
		handleMcpAppProxy,
	};
}

/** The owning `site_id` of a challenge row, or null if the row is absent. */
function findChallengeOwner(appContext: AppContext, challengeId: string): string | null {
	const row = appContext.db
		.query("SELECT owning_site_id FROM mcp_auth_challenges WHERE id = ?")
		.get(challengeId) as { owning_site_id: string } | null;
	return row?.owning_site_id ?? null;
}

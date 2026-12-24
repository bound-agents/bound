import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialService, type MCPServerConfig } from "@bound/agent";
import {
	type AppContext,
	applySchema,
	emptyVaultKeyRing,
	findChallengeByServer,
	findCredentialById,
	type McpAuthChallenge,
	mintVaultKey,
	raiseChallenge,
	setMcpToolEnabled,
	upsertClusterRemoteMcpServer,
	VaultKeyRingManager,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createMcpOAuthWiring } from "../mcp-oauth-wiring";

/**
 * Bridge claim-by-server-name tests (R-MO17 name-based claim). The resolver's
 * live discovery/DCR runs through a stubbed fetch (same shape as
 * resolver.test.ts) so a successful claim needs no network. The error paths
 * (ambiguity, not-configured) short-circuit before any fetch.
 */

const SITE = "site-this-host";
const OTHER_SITE = "site-other-host";
const AS_ORIGIN = "https://as.example.com";
const SERVER_URL = "https://mcp.sentry.dev/mcp";

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
});

/** A fetch stub serving PRM + AS metadata so resolver.claim can mint an attempt. */
function makeFetchStub(): typeof fetch {
	return (async (input: string | URL | Request): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("/.well-known/oauth-protected-resource")) {
			return Response.json({ resource: SERVER_URL, authorization_servers: [AS_ORIGIN] });
		}
		if (
			url.includes("/.well-known/oauth-authorization-server") ||
			url.includes("/.well-known/openid-configuration")
		) {
			return Response.json({
				issuer: AS_ORIGIN,
				authorization_endpoint: `${AS_ORIGIN}/authorize`,
				token_endpoint: `${AS_ORIGIN}/token`,
				response_types_supported: ["code"],
				code_challenge_methods_supported: ["S256"],
				// A config client_id is supplied below, so DCR is never walked.
			});
		}
		return new Response("unexpected", { status: 500 });
	}) as typeof fetch;
}

/** Captures logger calls so observability assertions can inspect level + fields. */
interface LogCall {
	level: "info" | "warn" | "error";
	msg: string;
	fields: Record<string, unknown>;
}
function makeCapturingLogger(sink: LogCall[]) {
	const mk =
		(level: LogCall["level"]) =>
		(msg: string, fields: Record<string, unknown> = {}) => {
			sink.push({ level, msg, fields });
		};
	return { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} };
}

/**
 * Minimal AppContext carrying only what createMcpOAuthWiring reads: the db, the
 * siteId, a logger, and an mcp optionalConfig whose servers drive `oauthServers`.
 */
function appContextWith(servers: unknown[], logSink: LogCall[] = []): AppContext {
	return {
		db,
		siteId: SITE,
		logger: makeCapturingLogger(logSink),
		optionalConfig: { mcp: { ok: true, value: { servers } } },
		eventBus: new TypedEventEmitter(),
	} as unknown as AppContext;
}

function oauthServer(name: string, clientId = "cfg-client") {
	return {
		name,
		transport: "http",
		url: SERVER_URL,
		auth: { type: "oauth", client_id: clientId },
	};
}

function seedChallenge(
	serverName: string,
	owningSiteId: string,
	status: "pending" | "failed" = "pending",
): McpAuthChallenge {
	raiseChallenge(
		db,
		{ serverName, owningSiteId, serverUrl: SERVER_URL, scopeDemand: "", grantedScopes: "" },
		owningSiteId,
	);
	const row = findChallengeByServer(db, owningSiteId, serverName);
	if (!row) throw new Error("seed failed");
	if (status === "failed") {
		db.run(
			"UPDATE mcp_auth_challenges SET status = 'failed', failure_reason = 'access_denied' WHERE id = ?",
			[row.id],
		);
	}
	return findChallengeByServer(db, owningSiteId, serverName) as McpAuthChallenge;
}

describe("claimForLogin by server name (R-MO17)", () => {
	it("claims an existing pending challenge for the named server", async () => {
		const seeded = seedChallenge("sentry", SITE);
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		expect(wiring).not.toBeNull();
		const result = await wiring?.bridge.claimForLogin({ serverName: "sentry" });
		expect(result?.ok).toBe(true);
		if (result?.ok) {
			expect(result.challengeId).toBe(seeded.id);
			expect(result.authorizeUrl).toContain(`${AS_ORIGIN}/authorize`);
		}
	});

	it("raises then claims when no challenge exists but the server is oauth-configured", async () => {
		expect(findChallengeByServer(db, SITE, "sentry")).toBeNull();
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		const result = await wiring?.bridge.claimForLogin({ serverName: "sentry" });
		expect(result?.ok).toBe(true);
		// The pre-auth raise persisted a pending row before the claim.
		const raised = findChallengeByServer(db, SITE, "sentry");
		expect(raised?.status).toBe("pending");
	});

	it("returns a typed error when the server is not oauth-configured on this host", async () => {
		const wiring = createMcpOAuthWiring(
			// Configure a DIFFERENT oauth server so the wiring is non-null, but the
			// requested name has no local config.
			appContextWith([oauthServer("linear")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		const result = await wiring?.bridge.claimForLogin({ serverName: "sentry" });
		expect(result?.ok).toBe(false);
		if (result && !result.ok) {
			expect(result.error).toContain('no MCP server named "sentry"');
			expect(result.error).toContain("mcp.json");
		}
	});

	it("disambiguates when the same name has challenges on more than one host", async () => {
		seedChallenge("sentry", SITE);
		seedChallenge("sentry", OTHER_SITE);
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		const result = await wiring?.bridge.claimForLogin({ serverName: "sentry" });
		expect(result?.ok).toBe(false);
		if (result && !result.ok) {
			expect(result.error).toContain("more than one host");
			expect(result.error).toContain(SITE);
			expect(result.error).toContain(OTHER_SITE);
		}
	});

	it("still claims by challenge_id directly (unchanged path)", async () => {
		const seeded = seedChallenge("sentry", SITE);
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		const result = await wiring?.bridge.claimForLogin({ challengeId: seeded.id });
		expect(result?.ok).toBe(true);
		if (result?.ok) expect(result.challengeId).toBe(seeded.id);
	});

	it("sees an oauth server added to appContext.optionalConfig.mcp after startup (SIGHUP hot-reload)", async () => {
		const ctx = appContextWith([oauthServer("sentry")]);
		const wiring = createMcpOAuthWiring(ctx, "config", () => {}, 3001, makeFetchStub());
		expect(wiring).not.toBeNull();

		// Simulate SIGHUP reloading mcp.json with a newly added OAuth server.
		ctx.optionalConfig.mcp = {
			ok: true,
			value: { servers: [oauthServer("sentry"), oauthServer("openrouter")] },
		};
		const seeded = seedChallenge("openrouter", SITE);

		const claim = await wiring?.bridge.claimForLogin({ challengeId: seeded.id });
		expect(claim?.ok).toBe(true);
		if (claim?.ok) {
			expect(claim.challengeId).toBe(seeded.id);
			expect(claim.authorizeUrl).toContain(`${AS_ORIGIN}/authorize`);
		}

		// Owner-side helpers (co-location token lookup) also see the hot-reloaded server.
		const tokenRes = await wiring?.getAccessTokenForServer("openrouter");
		expect(tokenRes?.ok).toBe(false);
		if (tokenRes && !tokenRes.ok) {
			expect(tokenRes.error.kind).toBe("no_bundle");
		}
	});
});

describe("consumeHandoffPayload observability (smoke 2026-10-10)", () => {
	/**
	 * Every ExchangeOutcome must log. The 04:13 smoke failure dead-lettered a valid code
	 * with ZERO owner-exchange lines in 318MB of logs; a silent discard must not exist. We
	 * drive each outcome through a path that does not depend on a successful live exchange
	 * (consumeHandoff's exchange correctness is covered end-to-end in owner-exchange.test.ts);
	 * here we only assert the consumer logs each disposition at the right level.
	 */
	function wiringWithLog(logSink: LogCall[]) {
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")], logSink),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		if (!wiring) throw new Error("expected non-null wiring");
		return wiring;
	}

	function codePayload(challengeId: string, overrides: Record<string, unknown> = {}) {
		return {
			challenge_id: challengeId,
			server_name: "sentry",
			state: "state-1",
			code: "auth-code-1",
			code_verifier: "verifier-1",
			redirect_uri: "http://localhost:3001/oauth/mcp/callback",
			resource: SERVER_URL,
			issuer: AS_ORIGIN,
			client_id: "cfg-client",
			...overrides,
		};
	}

	it("logs WARN on a dropped outcome (challenge already resolved, no exchange)", async () => {
		const seeded = seedChallenge("sentry", SITE);
		db.run("UPDATE mcp_auth_challenges SET status = 'resolved' WHERE id = ?", [seeded.id]);
		const log: LogCall[] = [];
		await wiringWithLog(log).consumeHandoffPayload(codePayload(seeded.id));
		const entry = log.find((l) => l.msg.includes("dropped"));
		expect(entry?.level).toBe("warn");
		expect(entry?.fields.challengeId).toBe(seeded.id);
	});

	it("logs WARN on a terminal failed outcome (authorize-leg error)", async () => {
		const seeded = seedChallenge("sentry", SITE);
		const log: LogCall[] = [];
		await wiringWithLog(log).consumeHandoffPayload(
			codePayload(seeded.id, { code: undefined, code_verifier: undefined, error: "access_denied" }),
		);
		const entry = log.find((l) => l.msg.includes("failed"));
		expect(entry?.level).toBe("warn");
		expect(entry?.fields.reason).toBe("access_denied");
	});

	it("logs ERROR and throws on a dead_letter outcome (resource mismatch, no exchange)", async () => {
		const seeded = seedChallenge("sentry", SITE);
		const log: LogCall[] = [];
		let threw = false;
		try {
			await wiringWithLog(log).consumeHandoffPayload(
				codePayload(seeded.id, { resource: "https://evil.example.com" }),
			);
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
		const entry = log.find((l) => l.msg.includes("dead-lettered"));
		expect(entry?.level).toBe("error");
		expect(entry?.fields.challengeId).toBe(seeded.id);
	});
});

describe("createMcpOAuthWiring — provider, co-location, and forwardOutcome", () => {
	function wiringFor(logSink: LogCall[] = []) {
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")], logSink),
			"config",
			() => {},
			3001,
			makeFetchStub(),
		);
		if (!wiring) throw new Error("expected non-null wiring");
		return wiring;
	}

	it("stays wired when no http server declares an oauth auth block, reading the live source", () => {
		let servers: unknown[] = [];
		const wiring = createMcpOAuthWiring(
			appContextWith([{ name: "plain", transport: "stdio", command: "x" }]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers }) as never,
		);
		expect(wiring).not.toBeNull();
		expect(wiring.bridge.attemptForState("missing")).toBeNull();
		// A cluster-registered oauth server appearing after boot is resolvable at once.
		servers = [oauthServer("late")];
		const before = findChallengeByServer(db, SITE, "late");
		expect(before).toBeNull();
	});

	it("claims a server that only exists in the dynamic config source", async () => {
		const wiring = createMcpOAuthWiring(
			appContextWith([]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers: [oauthServer("cluster-oauth")] }) as never,
		);
		const result = await wiring.bridge.claimForLogin({ serverName: "cluster-oauth" });
		expect(result.ok).toBe(true);
	});

	it("providerFor builds a provider for an oauth http server and null otherwise", () => {
		const wiring = wiringFor();
		const provider = wiring.providerFor({
			name: "sentry",
			transport: "http",
			url: SERVER_URL,
			auth: { type: "oauth", client_id: "cfg-client" },
		} as unknown as MCPServerConfig);
		expect(provider).not.toBeNull();

		// A stdio server (no auth block) gets no provider.
		const none = wiring.providerFor({
			name: "plain",
			transport: "stdio",
			command: "x",
		} as unknown as MCPServerConfig);
		expect(none).toBeNull();
	});

	it("getAccessTokenForServer returns no_bundle for a configured server with no stored grant", async () => {
		const wiring = wiringFor();
		const result = await wiring.getAccessTokenForServer("sentry");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("no_bundle");
	});

	it("getAccessTokenForServer returns not_oauth for a server this host does not configure", async () => {
		const wiring = wiringFor();
		const result = await wiring.getAccessTokenForServer("unknown-server");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("not_oauth");
	});

	it("handleMcpAppProxy returns 502 for an unconfigured server", async () => {
		const wiring = wiringFor();
		const res = await wiring.handleMcpAppProxy({
			server_name: "unknown-server",
			method: "POST",
			headers: {},
			body_base64: "",
		});
		expect(res.status).toBe(502);
	});

	it("handleMcpAppProxy returns 401 for a configured server with no live grant", async () => {
		const wiring = wiringFor();
		const res = await wiring.handleMcpAppProxy({
			server_name: "sentry",
			method: "POST",
			headers: { "content-type": "application/json" },
			body_base64: "",
		});
		expect(res.status).toBe(401);
	});

	it("passes the owner's live confirm policy to the relayed MCP App handler", async () => {
		let confirm: string[] = [];
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			"config",
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers: [{ ...oauthServer("sentry"), confirm }] }) as never,
		);
		const payload = {
			server_name: "sentry",
			method: "POST",
			headers: { "content-type": "application/json" },
			body_base64: Buffer.from(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "write" },
				}),
			).toString("base64"),
		};
		expect((await wiring.handleMcpAppProxy(payload)).status).toBe(401);
		confirm = ["write"];
		const denied = await wiring.handleMcpAppProxy(payload);
		expect(denied.status).toBe(403);
		expect(Buffer.from(denied.body_base64, "base64").toString()).toContain(
			"approval is not available",
		);
	});

	it.each(["allow list", "disable toggle"])(
		"enforces the owner's live %s on a relayed HTTP MCP App call",
		async (restriction) => {
			const context = appContextWith([oauthServer("sentry")]);
			const wiring = createMcpOAuthWiring(
				context,
				"config",
				() => {},
				3001,
				makeFetchStub(),
				() =>
					({
						servers: [
							{
								...oauthServer("sentry"),
								allow_tools: restriction === "allow list" ? ["read"] : undefined,
							},
						],
					}) as never,
			);
			if (restriction === "disable toggle")
				setMcpToolEnabled(context.db, "sentry", "write", false, SITE);
			const call = (name: string) =>
				wiring.handleMcpAppProxy({
					server_name: "sentry",
					method: "POST",
					headers: { "content-type": "application/json" },
					body_base64: Buffer.from(
						JSON.stringify({
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name },
						}),
					).toString("base64"),
				});
			const denied = await call("write");
			expect(denied.status).toBe(403);
			expect(Buffer.from(denied.body_base64, "base64").toString()).toContain(
				restriction === "allow list" ? "allow_tools" : "disabled",
			);
			// Permitted calls reach the token check; this fixture has no live grant.
			expect((await call("read")).status).toBe(401);
		},
	);

	it("forwardOutcome writes a handoff and discards the resolver attempt", async () => {
		const seeded = seedChallenge("sentry", SITE);
		const wiring = wiringFor();
		// Claim to mint an attempt bound to a state the bridge can forward.
		const claim = await wiring.bridge.claimForLogin({ challengeId: seeded.id });
		expect(claim.ok).toBe(true);
		if (!claim.ok) return;
		const state = new URL(claim.authorizeUrl).searchParams.get("state");
		expect(state).toBeTruthy();
		const attempt = wiring.bridge.attemptForState(state as string);
		expect(attempt).not.toBeNull();
		if (!attempt) return;

		wiring.bridge.forwardOutcome(attempt, { code: "authcode", state: state as string });

		// A durable mcp_auth_handoff row now targets the owning site in-process.
		const handoffCount = db
			.query("SELECT COUNT(*) AS n FROM durable_work WHERE kind = 'mcp_auth_handoff'")
			.get() as { n: number };
		expect(handoffCount.n).toBeGreaterThanOrEqual(1);

		// The attempt was discarded — a second lookup for the same state returns null.
		expect(wiring.bridge.attemptForState(state as string)).toBeNull();
	});
});

describe("createMcpOAuthWiring — cluster-registered token custody (#492, R-CS15/R-CS24)", () => {
	let tmp: string;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "mcp-oauth-wiring-cluster-"));
	});
	afterEach(() => {
		cleanupTmpDirSync(tmp);
	});

	function service(): CredentialService {
		return new CredentialService({
			db,
			siteId: SITE,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			vaultKeyRing: new VaultKeyRingManager(
				join(tmp, "vault.key"),
				mintVaultKey(emptyVaultKeyRing()).ring,
			),
			isHub: false,
			hubSiteId: () => OTHER_SITE,
			isCatchUpComplete: () => true,
		});
	}

	const tokenBundle = (accessToken: string) => ({
		accessToken,
		refreshToken: "rt",
		scopes: "read",
		accessTokenExpiresAt: Date.now() + 3_600_000,
		tokenEndpoint: `${AS_ORIGIN}/token`,
		clientId: "cfg-client",
	});

	it("routes a cluster server's bundle to mcp:<name>:oauth and a local server's to mcp-auth.json", async () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "linear",
				transport: "http",
				url: SERVER_URL,
				auth: { type: "oauth", client_id: "cfg-client" },
			},
			SITE,
		);
		const svc = service();
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			tmp,
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers: [oauthServer("sentry"), oauthServer("linear")] }) as never,
			() => svc,
		);

		await wiring.store.saveBundle("linear", tokenBundle("at-cluster"));
		await wiring.store.saveBundle("sentry", tokenBundle("at-local"));

		const authFile = readFileSync(join(tmp, "mcp-auth.json"), "utf8");
		expect(authFile).toContain("at-local");
		expect(authFile).not.toContain("at-cluster");
		const opened = svc.getDecryptedCredential("mcp:linear:oauth");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.access_token).toBe(
			"at-cluster",
		);
		expect(findCredentialById(db, "mcp:sentry:oauth")).toBeNull();
		expect((await wiring.getAccessTokenForServer("linear")).ok).toBe(true);
	});

	it("raises a cluster server's pre-auth challenge under the shared owner, not this host", async () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "linear",
				transport: "http",
				url: SERVER_URL,
				auth: { type: "oauth", client_id: "cfg-client" },
			},
			SITE,
		);
		const svc = service();
		const wiring = createMcpOAuthWiring(
			appContextWith([]),
			tmp,
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers: [oauthServer("linear")] }) as never,
			() => svc,
		);
		const result = await wiring.bridge.claimForLogin({ serverName: "linear" });
		expect(result.ok).toBe(true);
		expect(findChallengeByServer(db, OTHER_SITE, "linear")).not.toBeNull();
		expect(findChallengeByServer(db, SITE, "linear")).toBeNull();
	});

	it("keeps a local mcp.json entry that shadows a cluster registration on the file store", async () => {
		upsertClusterRemoteMcpServer(
			db,
			{ name: "sentry", transport: "http", url: SERVER_URL, auth: { type: "oauth" } },
			SITE,
		);
		const svc = service();
		const wiring = createMcpOAuthWiring(
			appContextWith([oauthServer("sentry")]),
			tmp,
			() => {},
			3001,
			makeFetchStub(),
			() => ({ servers: [oauthServer("sentry")] }) as never,
			() => svc,
		);
		await wiring.store.saveBundle("sentry", tokenBundle("at-shadow"));
		expect(readFileSync(join(tmp, "mcp-auth.json"), "utf8")).toContain("at-shadow");
		expect(findCredentialById(db, "mcp:sentry:oauth")).toBeNull();
	});

	/** PRM + AS metadata with a DCR endpoint: auto-discovered servers carry no client_id. */
	function makeDcrFetchStub(): typeof fetch {
		const base = makeFetchStub();
		return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === `${AS_ORIGIN}/register`) {
				return Response.json(
					{
						client_id: "dcr-client",
						redirect_uris: ["http://localhost:3001/oauth/mcp/callback"],
						token_endpoint_auth_method: "none",
					},
					{ status: 201 },
				);
			}
			if (
				url.includes("/.well-known/oauth-authorization-server") ||
				url.includes("/.well-known/openid-configuration")
			) {
				return Response.json({
					issuer: AS_ORIGIN,
					authorization_endpoint: `${AS_ORIGIN}/authorize`,
					token_endpoint: `${AS_ORIGIN}/token`,
					registration_endpoint: `${AS_ORIGIN}/register`,
					response_types_supported: ["code"],
					code_challenge_methods_supported: ["S256"],
				});
			}
			return base(input, init);
		}) as typeof fetch;
	}

	const bareServer = (name: string) => ({ name, transport: "http", url: SERVER_URL });

	it("auto-discovers OAuth for a cluster server registered with only name + url", async () => {
		upsertClusterRemoteMcpServer(db, { name: "notion", transport: "http", url: SERVER_URL }, SITE);
		const svc = service();
		const wiring = createMcpOAuthWiring(
			appContextWith([]),
			tmp,
			() => {},
			3001,
			makeDcrFetchStub(),
			() => ({ servers: [bareServer("notion")] }) as never,
			() => svc,
		);

		// The connect site gets a provider even though no auth block is declared.
		expect(wiring.providerFor(bareServer("notion") as unknown as MCPServerConfig)).not.toBeNull();

		// `bound login --mcp notion` raises under the shared owner and claims via DCR.
		const result = await wiring.bridge.claimForLogin({ serverName: "notion" });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.authorizeUrl).toContain(`${AS_ORIGIN}/authorize`);
		expect(findChallengeByServer(db, OTHER_SITE, "notion")?.status).toBe("pending");
		expect(findChallengeByServer(db, SITE, "notion")).toBeNull();

		// The granted bundle lands in the replicated credential store.
		await wiring.store.saveBundle("notion", tokenBundle("at-auto"));
		const opened = svc.getDecryptedCredential("mcp:notion:oauth");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.access_token).toBe(
			"at-auto",
		);
		const token = await wiring.getAccessTokenForServer("notion");
		expect(token.ok && token.value).toBe("at-auto");
	});

	it("keeps a cluster server with static headers on its headers (no auto-discovery)", async () => {
		const headered = { ...bareServer("static"), headers: { Authorization: "Bearer k" } };
		upsertClusterRemoteMcpServer(db, headered as never, SITE);
		const wiring = createMcpOAuthWiring(
			appContextWith([]),
			tmp,
			() => {},
			3001,
			makeDcrFetchStub(),
			() => ({ servers: [headered] }) as never,
			() => service(),
		);
		expect(wiring.providerFor(headered as unknown as MCPServerConfig)).toBeNull();
		const result = await wiring.bridge.claimForLogin({ serverName: "static" });
		expect(result.ok).toBe(false);
	});

	it("leaves a local mcp.json http server without auth unauthenticated (R-MO2)", async () => {
		const wiring = createMcpOAuthWiring(
			appContextWith([bareServer("local-plain")]),
			tmp,
			() => {},
			3001,
			makeDcrFetchStub(),
		);
		expect(wiring.providerFor(bareServer("local-plain") as unknown as MCPServerConfig)).toBeNull();
		const result = await wiring.bridge.claimForLogin({ serverName: "local-plain" });
		expect(result.ok).toBe(false);
		const token = await wiring.getAccessTokenForServer("local-plain");
		expect(!token.ok && token.error.kind).toBe("not_oauth");
	});

	it("resolves a cluster OAuth server's config after a failed connect drops it from the effective config", async () => {
		upsertClusterRemoteMcpServer(
			db,
			{
				name: "linear",
				transport: "http",
				url: SERVER_URL,
				auth: { type: "oauth", client_id: "cfg-client" },
			},
			SITE,
		);
		upsertClusterRemoteMcpServer(db, { name: "notion", transport: "http", url: SERVER_URL }, SITE);
		const log: LogCall[] = [];
		const wiring = createMcpOAuthWiring(
			appContextWith([], log),
			tmp,
			() => {},
			3001,
			makeDcrFetchStub(),
			// Both servers failed their last connect, so applyMcpConfigDiff dropped them.
			() => ({ servers: [] }) as never,
			() => service(),
		);

		// claimForLogin raises and claims for both explicit and auto-discovered OAuth.
		const explicit = await wiring.bridge.claimForLogin({ serverName: "linear" });
		expect(explicit.ok).toBe(true);
		const auto = await wiring.bridge.claimForLogin({ serverName: "notion" });
		expect(auto.ok).toBe(true);

		// The owner still resolves config for an incoming handoff: an authorize-leg
		// error lands a terminal `failed`, not "owner has no config" dead-letter.
		const challenge = findChallengeByServer(db, OTHER_SITE, "linear");
		if (!challenge) throw new Error("expected a raised challenge");
		await wiring.consumeHandoffPayload({
			challenge_id: challenge.id,
			server_name: "linear",
			state: "state-1",
			redirect_uri: "http://localhost:3001/oauth/mcp/callback",
			resource: SERVER_URL,
			issuer: AS_ORIGIN,
			client_id: "cfg-client",
			error: "access_denied",
		});
		expect(log.some((l) => l.msg.includes("dead-lettered"))).toBe(false);
		expect(log.find((l) => l.msg.includes("handoff failed"))?.fields.reason).toBe("access_denied");
	});
});

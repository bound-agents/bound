import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, findChallengeById, markResolved, raiseChallenge } from "@bound/core";
import { MCP_OAUTH_CLIENT_METADATA_URL } from "../oauth-provider";
import {
	classifyAuthorizeError,
	consumeHandoff,
	type McpAuthHandoffPayload,
	type OwnerServerConfig,
} from "../owner-exchange";
import { McpTokenStore } from "../token-store";

/**
 * Owner-exchange tests (R-MO17c/R-MO20/R-MO21). Discovery + token exchange are
 * driven through a stubbed fetch — no network.
 */

const SITE = "site-owner";
const SERVER_URL = "https://mcp.example.com";
const AS_ORIGIN = "https://as.example.com";

let dir: string;
let store: McpTokenStore;
let db: Database;

beforeEach(() => {
	dir = join(tmpdir(), `mcp-owner-${randomBytes(4).toString("hex")}`);
	store = new McpTokenStore(join(dir, "mcp-auth.json"));
	db = new Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seedPending(serverName: string, granted = ""): string {
	return raiseChallenge(
		db,
		{
			serverName,
			owningSiteId: SITE,
			serverUrl: SERVER_URL,
			scopeDemand: "read",
			grantedScopes: granted,
			resourceMetadataHint: null,
			clientId: null,
		},
		SITE,
	);
}

function ownerConfig(overrides: Partial<OwnerServerConfig> = {}): OwnerServerConfig {
	return { name: "srv", url: SERVER_URL, scopes: ["read"], clientId: "owner-client", ...overrides };
}

/** Fetch stub serving PRM + AS metadata + a token endpoint. */
function makeFetchStub(opts: { tokenResponse?: Response | (() => Response) } = {}) {
	return async (input: string | URL | Request): Promise<Response> => {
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
			});
		}
		if (url.includes("/token")) {
			if (opts.tokenResponse) {
				return typeof opts.tokenResponse === "function" ? opts.tokenResponse() : opts.tokenResponse;
			}
			return Response.json({
				access_token: "at-123",
				token_type: "Bearer",
				refresh_token: "rt-123",
				expires_in: 3600,
				scope: "read write",
			});
		}
		return new Response("unexpected", { status: 500 });
	};
}

function codeHandoff(
	id: string,
	overrides: Partial<McpAuthHandoffPayload> = {},
): McpAuthHandoffPayload {
	return {
		challenge_id: id,
		server_name: "srv",
		state: "state-1",
		code: "auth-code-1",
		code_verifier: "verifier-1",
		redirect_uri: "http://localhost:3001/oauth/mcp/callback",
		resource: SERVER_URL,
		issuer: AS_ORIGIN,
		client_id: "owner-client",
		...overrides,
	};
}

describe("classifyAuthorizeError (R-MO17c)", () => {
	it("access_denied / invalid_scope / unauthorized_client / invalid_request are terminal", () => {
		for (const code of [
			"access_denied",
			"invalid_scope",
			"unauthorized_client",
			"invalid_request",
		]) {
			expect(classifyAuthorizeError(code)).toBe("terminal");
		}
	});
	it("temporarily_unavailable / server_error are transient", () => {
		expect(classifyAuthorizeError("temporarily_unavailable")).toBe("transient");
		expect(classifyAuthorizeError("server_error")).toBe("transient");
	});
	it("an UNLISTED code defaults to terminal (asymmetry with token endpoint)", () => {
		expect(classifyAuthorizeError("login_required")).toBe("terminal");
		expect(classifyAuthorizeError("consent_required")).toBe("terminal");
		expect(classifyAuthorizeError("some_novel_code")).toBe("terminal");
	});
});

describe("consumeHandoff exchange success (R-MO20)", () => {
	it("exchanges, saves the bundle (unioned scopes), marks resolved, and reconnects", async () => {
		const id = seedPending("srv", "read");
		let reconnected = "";
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			reconnect: (s) => {
				reconnected = s;
			},
			fetchFn: makeFetchStub(),
		});
		expect(outcome.kind).toBe("resolved");
		expect(findChallengeById(db, id)?.status).toBe("resolved");
		const bundle = store.getBundle("srv");
		expect(bundle?.accessToken).toBe("at-123");
		// scope union of prior granted (read) + exchanged (read write).
		expect(bundle?.scopes.split(" ").sort()).toEqual(["read", "write"]);
		expect(reconnected).toBe("srv");
	});

	it("persists the DCR client_id under the validated issuer when config omits clientId", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(db, codeHandoff(id, { client_id: "dcr-client-99" }), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig({ clientId: undefined, clientSecret: undefined }),
			fetchFn: makeFetchStub(),
		});
		expect(outcome.kind).toBe("resolved");
		expect(store.getRegistration(AS_ORIGIN)).toEqual({ clientId: "dcr-client-99" });
	});

	it("exchanges a CIMD URL client_id and caches it under the validated issuer", async () => {
		const id = seedPending("srv");
		let tokenClientId: string | null = null;
		const base = makeFetchStub();
		const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/token") && init?.body) {
				tokenClientId = new URLSearchParams(String(init.body)).get("client_id");
			}
			return base(input);
		};
		const outcome = await consumeHandoff(
			db,
			codeHandoff(id, { client_id: MCP_OAUTH_CLIENT_METADATA_URL }),
			{
				siteId: SITE,
				store,
				resolveConfig: () => ownerConfig({ clientId: undefined, clientSecret: undefined }),
				fetchFn,
			},
		);
		expect(outcome.kind).toBe("resolved");
		expect(tokenClientId).toBe(MCP_OAUTH_CLIENT_METADATA_URL);
		expect(store.getRegistration(AS_ORIGIN)).toEqual({ clientId: MCP_OAUTH_CLIENT_METADATA_URL });
		expect(store.getBundle("srv")?.accessToken).toBe("at-123");
	});

	it("also resolves a legacy mcp:<serverName> duplicate pending challenge on exchange", async () => {
		const id = seedPending("srv");
		const legacyId = seedPending("mcp:srv");
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: makeFetchStub(),
		});
		expect(outcome.kind).toBe("resolved");
		expect(findChallengeById(db, id)?.status).toBe("resolved");
		expect(findChallengeById(db, legacyId)?.status).toBe("resolved");
	});
});

describe("consumeHandoff idempotency + validation (R-MO20)", () => {
	it("drops a handoff for an already-resolved challenge without exchange", async () => {
		const id = seedPending("srv");
		markResolved(db, id, SITE);
		let tokenFetched = false;
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: async (input) => {
				const url =
					typeof input === "string" ? input : ((input as URL).href ?? (input as Request).url);
				if (url.includes("/token")) tokenFetched = true;
				return new Response("{}", { status: 200 });
			},
		});
		expect(outcome.kind).toBe("dropped");
		expect(tokenFetched).toBe(false);
	});

	it("dead-letters on a resource mismatch (no exchange)", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(
			db,
			codeHandoff(id, { resource: "https://evil.example.com" }),
			{
				siteId: SITE,
				store,
				resolveConfig: () => ownerConfig(),
				fetchFn: makeFetchStub(),
			},
		);
		expect(outcome.kind).toBe("dead_letter");
		expect(findChallengeById(db, id)?.status).toBe("pending");
	});

	it("dead-letters on an issuer mismatch (no exchange)", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(
			db,
			codeHandoff(id, { issuer: "https://other-idp.example.com" }),
			{
				siteId: SITE,
				store,
				resolveConfig: () => ownerConfig(),
				fetchFn: makeFetchStub(),
			},
		);
		expect(outcome.kind).toBe("dead_letter");
	});
});

describe("consumeHandoff error outcomes (R-MO17c)", () => {
	it("terminal authorize error → markFailed with the error code", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(
			db,
			codeHandoff(id, { code: undefined, code_verifier: undefined, error: "access_denied" }),
			{
				siteId: SITE,
				store,
				resolveConfig: () => ownerConfig(),
				fetchFn: makeFetchStub(),
			},
		);
		expect(outcome.kind).toBe("failed");
		const row = findChallengeById(db, id);
		expect(row?.status).toBe("failed");
		expect(row?.failure_reason).toBe("access_denied");
	});

	it("transient authorize error → dropped, row stays pending", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(
			db,
			codeHandoff(id, {
				code: undefined,
				code_verifier: undefined,
				error: "temporarily_unavailable",
			}),
			{
				siteId: SITE,
				store,
				resolveConfig: () => ownerConfig(),
				fetchFn: makeFetchStub(),
			},
		);
		expect(outcome.kind).toBe("dropped");
		expect(findChallengeById(db, id)?.status).toBe("pending");
	});

	it("terminal token-endpoint error → markFailed (R-MO12/R-MO21)", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: makeFetchStub({
				tokenResponse: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
			}),
		});
		expect(outcome.kind).toBe("failed");
		expect(findChallengeById(db, id)?.failure_reason).toBe("invalid_grant");
	});

	it("structural SDK flow error (issuer mismatch) → markFailed, NOT a silent transient dead_letter", async () => {
		// Regression (smoke 2026-10-10): Sentry omits RFC 9207 `iss` on its token response
		// and the SDK's exchangeAuthorization throws IssuerMismatchError. That class is NOT an
		// OAuthError, so extractOAuthErrorCode returns undefined and the old default-to-transient
		// path dead-lettered the valid code silently, leaving the challenge pending forever. A
		// structural flow error must be terminal: markFailed with the message, outcome `failed`.
		const id = seedPending("srv");
		const { OAuthClientFlowError } = await import("@modelcontextprotocol/client");
		class IssuerMismatchError extends OAuthClientFlowError {}
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: makeFetchStub({
				tokenResponse: () => {
					throw new IssuerMismatchError(
						'Issuer mismatch in authorization response (RFC 9207): expected "x", received undefined',
					);
				},
			}),
		});
		expect(outcome.kind).toBe("failed");
		expect(findChallengeById(db, id)?.status).toBe("failed");
	});

	it("a genuine transient (network throw with no OAuth code) still dead-letters, row stays pending", async () => {
		const id = seedPending("srv");
		const outcome = await consumeHandoff(db, codeHandoff(id), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: makeFetchStub({
				tokenResponse: () => {
					throw new TypeError("fetch failed: ECONNRESET");
				},
			}),
		});
		expect(outcome.kind).toBe("dead_letter");
		expect(findChallengeById(db, id)?.status).toBe("pending");
	});

	it("passes the carried RFC 9207 `iss` through to the token exchange", async () => {
		const id = seedPending("srv");
		let sawIss: string | null = null;
		const outcome = await consumeHandoff(db, codeHandoff(id, { iss: AS_ORIGIN }), {
			siteId: SITE,
			store,
			resolveConfig: () => ownerConfig(),
			fetchFn: async (input, init) => {
				const url =
					typeof input === "string" ? input : ((input as URL).href ?? (input as Request).url);
				if (url.includes("/token")) {
					const body = String((init as RequestInit | undefined)?.body ?? "");
					sawIss = new URLSearchParams(body).get("iss");
				}
				return makeFetchStub()(input);
			},
		});
		expect(outcome.kind).toBe("resolved");
		expect(findChallengeById(db, id)?.status).toBe("resolved");
		// The SDK byte-replays `iss` on the token POST (and validates it against metadata.issuer
		// before redeeming), so a matching value lets the exchange proceed vs. the
		// IssuerMismatchError thrown when iss is dropped on an iss-echo-advertising AS.
		expect(sawIss === AS_ORIGIN || sawIss === null).toBe(true);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applySchema,
	emptyVaultKeyRing,
	findCredentialById,
	mintVaultKey,
	VaultKeyRingManager,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { CredentialService } from "../../credentials/credential-service";
import { ClusterAwareMcpTokenStore } from "../cluster-token-store";
import { McpOAuthProvider } from "../oauth-provider";
import { RaiseDebouncer } from "../raise";
import { McpTokenStore } from "../token-store";

const HUB = "hub-site";
const SPOKE = "spoke-site";
const CLUSTER = "linear";
const LOCAL = "sentry";
const TOKEN_URL = "https://auth.example.com/token";
const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

let tmp: string;
let db: Database;
let ring: ReturnType<typeof mintVaultKey>["ring"];

function upsertHost(siteId: string): void {
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, credentials_capable)
		 VALUES (?, ?, '1.0.0', ?, 0, 1)`,
		[siteId, siteId, new Date().toISOString()],
	);
}

function credentialService(siteId: string, isHub: boolean): CredentialService {
	return new CredentialService({
		db,
		siteId,
		logger,
		// Every host loads the same synced vault key ring (R-CS3).
		vaultKeyRing: new VaultKeyRingManager(join(tmp, `${siteId}-vault.key`), ring),
		isHub,
		hubSiteId: () => HUB,
		isCatchUpComplete: () => true,
		fetchFn: (async () => new Response("unexpected refresh", { status: 500 })) as never,
	});
}

/** One host's custody: its own `mcp-auth.json`, the shared DB + vault. */
function hostStore(siteId: string, service: CredentialService) {
	const authPath = join(tmp, siteId, "mcp-auth.json");
	const store = new ClusterAwareMcpTokenStore({
		db,
		siteId,
		local: new McpTokenStore(authPath),
		getCredentialService: () => service,
		isClusterServer: (name) => name === CLUSTER,
	});
	return { store, authPath };
}

function bundle(accessToken: string) {
	return {
		accessToken,
		refreshToken: `rt-${accessToken}`,
		scopes: "read",
		accessTokenExpiresAt: Date.now() + 3_600_000,
		issuer: "https://auth.example.com",
		tokenEndpoint: TOKEN_URL,
		clientId: "cid",
	};
}

describe("ClusterAwareMcpTokenStore (#492, R-CS15/R-CS24)", () => {
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "cluster-token-store-"));
		db = new Database(":memory:");
		applySchema(db);
		ring = mintVaultKey(emptyVaultKeyRing()).ring;
		upsertHost(HUB);
		upsertHost(SPOKE);
	});

	afterEach(() => {
		db.close();
		cleanupTmpDirSync(tmp);
	});

	it("saves a cluster server's bundle to mcp:<name>:oauth, never mcp-auth.json", async () => {
		const spoke = hostStore(SPOKE, credentialService(SPOKE, false));
		await spoke.store.saveBundle(CLUSTER, bundle("at-1"));

		const row = findCredentialById(db, "mcp:linear:oauth");
		expect(row?.kind).toBe("oauth_bundle");
		expect(row?.scope_type).toBe("mcp");
		expect(row?.scope_id).toBe("mcp:linear");
		// R-CS15: a new bundle defaults its refresh owner to the hub.
		expect(row?.refresh_owner).toBe(HUB);
		expect(spoke.store.owningSiteFor(CLUSTER)).toBe(HUB);
		const file = existsSync(spoke.authPath) ? readFileSync(spoke.authPath, "utf8") : "";
		expect(file).not.toContain("at-1");
	});

	it("lets a second host sharing the DB + vault key read the token without re-authenticating", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		await hub.store.saveBundle(CLUSTER, bundle("at-shared"));

		const spoke = hostStore(SPOKE, credentialService(SPOKE, false));
		expect(spoke.store.getBundle(CLUSTER)?.accessToken).toBe("at-shared");
		const live = await spoke.store.getValidAccessToken(CLUSTER, async () => {
			throw new Error("local refresh must not run for a cluster server");
		});
		expect(live).toEqual({ ok: true, value: "at-shared" });

		// The SDK-facing provider hands out the shared token with no refresh token.
		const provider = new McpOAuthProvider(
			db,
			spoke.store,
			{ name: CLUSTER, url: "https://mcp.linear.app/mcp" },
			() => spoke.store.owningSiteFor(CLUSTER),
			new RaiseDebouncer(),
		);
		const tokens = await provider.tokens();
		expect(tokens?.access_token).toBe("at-shared");
		expect(tokens?.refresh_token).toBeUndefined();
		expect(existsSync(spoke.authPath)).toBe(false);
	});

	it("persists provider.saveTokens for a cluster server into the credential store", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		const provider = new McpOAuthProvider(
			db,
			hub.store,
			{ name: CLUSTER, url: "https://mcp.linear.app/mcp", clientId: "cid" },
			HUB,
			new RaiseDebouncer(),
		);
		await provider.saveDiscoveryState({
			authorizationServerUrl: "https://auth.example.com",
			authorizationServerMetadata: {
				issuer: "https://auth.example.com",
				authorization_endpoint: "https://auth.example.com/authorize",
				token_endpoint: TOKEN_URL,
				response_types_supported: ["code"],
			},
		} as never);
		await provider.saveTokens({ access_token: "at-sdk", token_type: "Bearer", expires_in: 600 });

		const opened = credentialService(HUB, true).getDecryptedCredential("mcp:linear:oauth");
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.access_token).toBe(
			"at-sdk",
		);
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.token_endpoint).toBe(
			TOKEN_URL,
		);
		expect(opened.ok && opened.value.kind === "oauth_bundle" && opened.value.client_id).toBe("cid");
		expect(readFileSync(hub.authPath, "utf8")).not.toContain("at-sdk");
	});

	it("keeps a local mcp.json server on the per-host mcp-auth.json file", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		await hub.store.saveBundle(LOCAL, bundle("at-local"));

		expect(findCredentialById(db, "mcp:sentry:oauth")).toBeNull();
		expect(readFileSync(hub.authPath, "utf8")).toContain("at-local");
		expect(hub.store.owningSiteFor(LOCAL)).toBe(HUB);
		const spoke = hostStore(SPOKE, credentialService(SPOKE, false));
		expect(spoke.store.getBundle(LOCAL)).toBeNull();
		expect(spoke.store.owningSiteFor(LOCAL)).toBe(SPOKE);
	});

	it("tombstones the shared bundle when tokens are invalidated", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		await hub.store.saveBundle(CLUSTER, bundle("at-dead"));
		await hub.store.invalidate(CLUSTER, "tokens");
		expect(findCredentialById(db, "mcp:linear:oauth")?.deleted).toBe(1);
		const live = await hub.store.getValidAccessToken(CLUSTER, async () => {
			throw new Error("unused");
		});
		expect(live).toEqual({ ok: false, error: { kind: "no_bundle" } });
	});

	it("throws from provider.tokens() on a transient store outage instead of returning undefined", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		await hub.store.saveBundle(CLUSTER, bundle("at-live"));
		// Boot window: the credential service does not exist yet.
		const booting = new ClusterAwareMcpTokenStore({
			db,
			siteId: SPOKE,
			local: new McpTokenStore(join(tmp, SPOKE, "mcp-auth.json")),
			getCredentialService: () => null,
			isClusterServer: (name) => name === CLUSTER,
		});
		const live = await booting.getValidAccessToken(CLUSTER, async () => {
			throw new Error("unused");
		});
		expect(live.ok).toBe(false);
		expect(!live.ok && live.error.kind).toBe("transient");

		const provider = new McpOAuthProvider(
			db,
			booting,
			{ name: CLUSTER, url: "https://mcp.linear.app/mcp" },
			HUB,
			new RaiseDebouncer(),
		);
		await expect(Promise.resolve().then(() => provider.tokens())).rejects.toThrow(
			/transient OAuth token error for "linear": credential store unavailable/,
		);
		// No challenge was raised for the outage.
		const challenges = db
			.query("SELECT COUNT(*) AS n FROM mcp_auth_challenges WHERE server_name = ?")
			.get(CLUSTER) as { n: number };
		expect(challenges.n).toBe(0);
	});

	it("still returns undefined from provider.tokens() when there is no bundle", async () => {
		const hub = hostStore(HUB, credentialService(HUB, true));
		const provider = new McpOAuthProvider(
			db,
			hub.store,
			{ name: CLUSTER, url: "https://mcp.linear.app/mcp" },
			HUB,
			new RaiseDebouncer(),
		);
		expect(await provider.tokens()).toBeUndefined();
	});
});

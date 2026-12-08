import type { Database } from "bun:sqlite";
import { findCredentialById } from "@bound/core";
import {
	clusterRemoteMcpCredentialScope,
	clusterRemoteMcpOAuthCredentialId,
	err,
	type OAuthBundlePayload,
	ok,
	type Result,
} from "@bound/shared";
import type { CredentialService } from "../credentials/credential-service";
import type {
	McpClientRegistration,
	McpTokenBundle,
	McpTokenCustody,
	McpTokenStore,
	RefreshError,
	RefreshFn,
} from "./token-store";

/**
 * Token custody for cluster-registered remote MCP servers (#492) on the
 * replicated credential store (#493, RFC 2026-12-07 §6.5, R-CS15, R-CS24).
 *
 * A cluster server's token bundle lives at `mcp:<name>:oauth` (kind
 * `oauth_bundle`, scope `mcp:<name>`), so every host shares one grant:
 * access-token reads decrypt locally from `credentials`, refreshes go through
 * `CredentialService.getValidOAuthToken` (single-writer `refresh_owner`,
 * single-flight, hub failover), and a code-for-token exchange persists via
 * `putCredential`. The per-host file (`config/mcp-auth.json`) still holds the
 * resolver ephemera (PKCE verifier, discovery state) and DCR registrations,
 * never a cluster server's tokens.
 *
 * Servers that are not cluster-registered (local `mcp.json`, including a local
 * entry that shadows a cluster one) dispatch to the file store unchanged.
 */

/** The `CredentialService` surface cluster token custody needs. */
export type ClusterMcpCredentialCustody = Pick<
	CredentialService,
	| "getDecryptedCredential"
	| "getValidOAuthToken"
	| "putCredential"
	| "deleteCredential"
	| "hubSiteId"
>;

export interface ClusterAwareMcpTokenStoreOptions {
	db: Database;
	/** This host's site id; the fallback challenge owner when no hub resolves. */
	siteId: string;
	/** Per-host file store: local servers' tokens + every server's ephemera/registrations. */
	local: McpTokenStore;
	/** The live credential service; null until it is constructed at startup. */
	getCredentialService: () => ClusterMcpCredentialCustody | null;
	/** True when `server` is cluster-registered and not shadowed by local `mcp.json`. */
	isClusterServer: (server: string) => boolean;
	/** The server's `oauth_client` credential id, when the registration carries a secret. */
	clientSecretRef?: (server: string) => string | undefined;
}

function unionScopes(a: string, b: string): string {
	const seen = new Set<string>();
	for (const s of [...a.split(/\s+/), ...b.split(/\s+/)]) {
		if (s.length > 0) seen.add(s);
	}
	return [...seen].join(" ");
}

function discoveredTokenEndpoint(state: unknown): string | undefined {
	const endpoint = (state as { authorizationServerMetadata?: { token_endpoint?: unknown } })
		?.authorizationServerMetadata?.token_endpoint;
	return typeof endpoint === "string" && endpoint.length > 0 ? endpoint : undefined;
}

export class ClusterAwareMcpTokenStore implements McpTokenCustody {
	constructor(private readonly options: ClusterAwareMcpTokenStoreOptions) {}

	private get local(): McpTokenStore {
		return this.options.local;
	}

	isClusterServer(server: string): boolean {
		return this.options.isClusterServer(server);
	}

	refreshesCentrally(server: string): boolean {
		return this.isClusterServer(server);
	}

	/**
	 * The challenge owner for a server (R-CS15): the bundle's `refresh_owner`
	 * when one exists, else the hub, else this host. Local servers are owned by
	 * this host (R-MO6).
	 */
	owningSiteFor(server: string): string {
		if (!this.isClusterServer(server)) return this.options.siteId;
		const row = findCredentialById(this.options.db, clusterRemoteMcpOAuthCredentialId(server));
		if (row && row.deleted === 0 && row.refresh_owner) return row.refresh_owner;
		return this.options.getCredentialService()?.hubSiteId() ?? this.options.siteId;
	}

	/** The decrypted replicated bundle for a cluster server, or null. */
	private readVaultBundle(server: string): OAuthBundlePayload | null {
		const service = this.options.getCredentialService();
		if (!service) return null;
		const opened = service.getDecryptedCredential(clusterRemoteMcpOAuthCredentialId(server));
		if (!opened.ok || opened.value.kind !== "oauth_bundle") return null;
		return opened.value;
	}

	getBundle(server: string): McpTokenBundle | null {
		if (!this.isClusterServer(server)) return this.local.getBundle(server);
		// Ephemera only from the file; tokens only from the vault.
		const ephemera = this.local.getBundle(server);
		const vault = this.readVaultBundle(server);
		if (!vault && !ephemera) return null;
		return {
			accessToken: vault?.access_token ?? "",
			refreshToken: vault?.refresh_token,
			scopes: vault?.scopes ?? "",
			accessTokenExpiresAt: vault?.access_token_expires_at ?? 0,
			issuer: vault?.issuer,
			tokenEndpoint: vault?.token_endpoint,
			clientId: vault?.client_id,
			resource: vault?.resource,
			codeVerifier: ephemera?.codeVerifier,
			discoveryState: ephemera?.discoveryState,
		};
	}

	/**
	 * Persist a cluster server's bundle into `mcp:<name>:oauth` (R-CS15). An
	 * existing live row keeps its `refresh_owner`; a new row defaults to the hub.
	 * Scopes union with the held grant so a write never narrows it (R-MO20).
	 * Failures throw so the SDK / exchange caller sees them (R-MO23).
	 */
	async saveBundle(server: string, bundle: McpTokenBundle): Promise<void> {
		if (!this.isClusterServer(server)) return this.local.saveBundle(server, bundle);
		const service = this.options.getCredentialService();
		if (!service) throw new Error(`credential store unavailable for MCP server "${server}"`);
		const existing = this.readVaultBundle(server);
		const tokenEndpoint =
			bundle.tokenEndpoint ??
			existing?.token_endpoint ??
			discoveredTokenEndpoint(this.local.getBundle(server)?.discoveryState);
		if (!tokenEndpoint) {
			throw new Error(`no token endpoint known for cluster MCP server "${server}"`);
		}
		const clientId = bundle.clientId ?? existing?.client_id;
		const clientSecretRef = this.options.clientSecretRef?.(server) ?? existing?.client_secret_ref;
		const resource = bundle.resource ?? existing?.resource;
		const issuer = bundle.issuer ?? existing?.issuer;
		const refreshToken = bundle.refreshToken ?? existing?.refresh_token;
		const payload: OAuthBundlePayload = {
			kind: "oauth_bundle",
			access_token: bundle.accessToken,
			...(refreshToken !== undefined && { refresh_token: refreshToken }),
			scopes: existing ? unionScopes(existing.scopes, bundle.scopes) : bundle.scopes,
			access_token_expires_at: Math.max(0, Math.trunc(bundle.accessTokenExpiresAt)),
			token_endpoint: tokenEndpoint,
			...(issuer !== undefined && { issuer }),
			...(clientId !== undefined && { client_id: clientId }),
			...(clientSecretRef !== undefined && { client_secret_ref: clientSecretRef }),
			...(resource !== undefined && { resource }),
		};
		const put = await service.putCredential({
			id: clusterRemoteMcpOAuthCredentialId(server),
			kind: "oauth_bundle",
			scope_type: "mcp",
			scope_id: clusterRemoteMcpCredentialScope(server),
			payload,
		});
		if (!put.ok) {
			const detail = "error" in put.error ? put.error.error : put.error.status;
			throw new Error(`failed to persist OAuth bundle for MCP server "${server}": ${detail}`);
		}
	}

	getRegistration(issuer: string): McpClientRegistration | null {
		return this.local.getRegistration(issuer);
	}

	saveRegistration(issuer: string, reg: McpClientRegistration): Promise<void> {
		return this.local.saveRegistration(issuer, reg);
	}

	saveCodeVerifier(server: string, verifier: string): Promise<void> {
		return this.local.saveCodeVerifier(server, verifier);
	}

	saveDiscoveryState(server: string, state: unknown): Promise<void> {
		return this.local.saveDiscoveryState(server, state);
	}

	/**
	 * Clear rejected credentials. For a cluster server, token invalidation
	 * tombstones the shared `mcp:<name>:oauth` row (every host loses the dead
	 * grant together); ephemera and registrations clear in the local file.
	 */
	async invalidate(
		server: string,
		scope: "all" | "client" | "tokens" | "verifier" | "discovery",
		issuer?: string,
	): Promise<void> {
		await this.local.invalidate(server, scope, issuer);
		if (!this.isClusterServer(server) || (scope !== "all" && scope !== "tokens")) return;
		const service = this.options.getCredentialService();
		if (!service) throw new Error(`credential store unavailable for MCP server "${server}"`);
		const id = clusterRemoteMcpOAuthCredentialId(server);
		const row = findCredentialById(this.options.db, id);
		if (row?.deleted !== 0) return;
		const deleted = await service.deleteCredential(id);
		if (!deleted.ok && deleted.error.status !== "not_found") {
			const detail = "error" in deleted.error ? deleted.error.error : deleted.error.status;
			throw new Error(`failed to invalidate OAuth bundle for MCP server "${server}": ${detail}`);
		}
	}

	/**
	 * A live access token. Cluster servers read and refresh through
	 * `CredentialService.getValidOAuthToken` (the `refresh` closure is unused:
	 * the refresh owner performs the POST). Local servers use the file store.
	 */
	async getValidAccessToken(
		server: string,
		refresh: RefreshFn,
		opts?: { reason?: "expired" | "unauthorized" },
	): Promise<Result<string, RefreshError | { kind: "no_bundle" }>> {
		if (!this.isClusterServer(server)) return this.local.getValidAccessToken(server, refresh);
		const service = this.options.getCredentialService();
		if (!service) return err({ kind: "transient", detail: "credential store unavailable" });
		const result = await service.getValidOAuthToken(
			clusterRemoteMcpOAuthCredentialId(server),
			opts,
		);
		if (result.ok) {
			return result.value === "" ? err({ kind: "no_bundle" }) : ok(result.value);
		}
		switch (result.error.code) {
			case "not_found":
			case "tombstoned":
				return err({ kind: "no_bundle" });
			case "needs_reauth":
				return err({ kind: "lost_grant", error: result.error.detail ?? "invalid_grant" });
			default:
				return err({
					kind: "transient",
					detail: result.error.detail
						? `${result.error.code}: ${result.error.detail}`
						: result.error.code,
				});
		}
	}
}

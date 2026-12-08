/**
 * Agent-side runtime of the replicated credential store
 * (docs/design/specs/2026-12-07-replicated-credential-store.md): local
 * decryption, single-owner OAuth refresh (R-CS16–R-CS22), owner-serialized
 * mutations (R-CS11–R-CS14), key rotation/pruning, and the proactive refresh
 * sweep. Plaintext secrets exist only in memory; every write is a sealed row
 * through the change-log outbox, and no secret value is ever logged (R-CS1).
 */
import type { Database } from "bun:sqlite";
import {
	applyCredentialRowGenerationMonotonic,
	challengeId,
	countLiveCredentialsByKeyId,
	deleteCredentialRow,
	findChallengeById,
	findClusterConfigValueByKey,
	findCredentialById,
	findHostCredentialsCapabilityById,
	findHostSiteIdByName,
	insertRow,
	listAllCredentialsForKeyRotation,
	listCredentialsMetadata,
	listDueOAuthBundles,
	listPruneCandidates,
	markResolved,
	openCredentialPayload,
	openMutateTransitPayload,
	projectExpiresAt,
	putStaticCredential,
	type ReSealOptions,
	raiseChallenge,
	reSealCredentialRowWithCas,
	type SealingKey,
	sealCredentialPayload,
	sealMutateTransitPayload,
	updateRowIf,
	type VaultKeyRingManager,
	withTx,
} from "@bound/core";
import {
	ACCESS_TOKEN_SKEW_MS,
	CREDENTIAL_MUTATE_TIMEOUT_MS,
	CREDENTIAL_REFRESH_TIMEOUT_MS,
	type CredentialKind,
	type CredentialMetadata,
	type CredentialMutatePayload,
	type CredentialMutateResponse,
	type CredentialPayload,
	type CredentialRefreshPayload,
	type CredentialRefreshResponse,
	type CredentialRow,
	type CredentialScopeType,
	credentialMutateResponseSchema,
	credentialRefreshResponseSchema,
	err,
	type Logger,
	type OAuthBundlePayload,
	ok,
	PROACTIVE_REFRESH_INTERVAL_MS,
	PROACTIVE_REFRESH_LEAD_MS,
	REFRESH_OWNER_FAILOVER_MS,
	type Result,
	type TypedEventEmitter,
	UNAUTHORIZED_REFRESH_COOLDOWN_MS,
} from "@bound/shared";
import { createAdvisory, hasAdvisoryWithTitle } from "../advisories.js";
import { awaitPlatformRequestResponse } from "../relay-await-helpers.js";
import { routeRelayRequest } from "../relay-router.js";
import type { TopologyRole } from "../topology.js";

/** Bound on one upstream token-endpoint POST; leaves headroom inside the relay wait. */
const TOKEN_ENDPOINT_TIMEOUT_MS = 15_000;
/** Transient-failure backoff (R-CS20): 30s, 60s, 120s, … capped at 300s. */
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 300_000;
/** CAS retries when a static row's generation advances during rotation (R-CS13). */
const ROTATION_CAS_RETRIES = 5;

export type CredentialReadError =
	"not_found" | "vault_key_unavailable" | "decrypt_failed" | "tombstoned";

export type OAuthTokenErrorCode =
	| CredentialReadError
	| "not_oauth_bundle"
	| "needs_reauth"
	| "transient_error"
	| "not_owner"
	| "refresh_owner_unreachable";

export interface OAuthTokenError {
	code: OAuthTokenErrorCode;
	/** Sanitized, non-secret detail (an error code such as `invalid_grant`). */
	detail?: string;
}

export type CredentialOperationError =
	| { status: "not_found" }
	| { status: "owner_unreachable" }
	| { status: "rejected"; error: string; count?: number }
	| { status: "transient_error"; error: string }
	| { status: "not_owner"; current_owner: string | null };

export interface PutCredentialInput {
	id: string;
	kind: CredentialKind;
	scope_type: CredentialScopeType;
	scope_id: string;
	payload: CredentialPayload;
	/** Explicit `refresh_owner` for a new `oauth_bundle`; used only when online (R-CS15). */
	refresh_owner?: string;
}

export interface RotateKeyResult {
	keyId: string;
	resealed: string[];
	failed: Array<{ id: string; error: string }>;
}

export type PruneKeysResult =
	{ status: "pruned"; key_ids: string[] } | { status: "rejected"; error: string; count?: number };

/** Dispatches one credential durable-work request and resolves with its parsed answer. */
export type CredentialRelaySender = (request: {
	targetSiteId: string;
	kind: "credential_refresh" | "credential_mutate";
	payload: CredentialRefreshPayload | CredentialMutatePayload;
	idempotencyKey: string;
	timeoutMs: number;
}) => Promise<unknown>;

export interface CredentialServiceOptions {
	db: Database;
	siteId: string;
	logger: Logger;
	eventBus?: TypedEventEmitter;
	/** The loaded vault key ring; null when this host has no vault. */
	vaultKeyRing: VaultKeyRingManager | null;
	/** True on the cluster hub (enables R-CS22 adoption of stale spoke owners). */
	isHub: boolean;
	/** Cluster hub site id (R-CS15). Default: `cluster_config.cluster_hub` resolved through `hosts`. */
	hubSiteId?: () => string | null;
	/**
	 * Spoke post-reconnect `credentials` catch-up (R-CS9). Default: complete on
	 * the hub and on a standalone host (no hub resolvable); a spoke with a hub
	 * fails closed (`owner_sync_pending`) unless the transport supplies this.
	 */
	isCatchUpComplete?: () => boolean;
	/** Gossip the local ring after rotate/prune (WsTransport.broadcastVaultKeySync). */
	broadcastVaultKeySync?: () => void;
	/** Upstream token-endpoint fetch; injectable for tests. */
	fetchFn?: typeof fetch;
	now?: () => number;
	/** Relay dispatch; default routes a durable-work request and awaits `response:<id>`. */
	sendRequest?: CredentialRelaySender;
	topologyRole?: TopologyRole;
}

interface BackoffState {
	failures: number;
	nextAttemptAt: number;
}

type InternalRefreshOutcome = CredentialRefreshResponse;

function isTokenUnexpired(row: CredentialRow, nowMs: number): boolean {
	if (row.expires_at === null) return true;
	const expires = Date.parse(row.expires_at);
	return Number.isFinite(expires) && expires - nowMs > ACCESS_TOKEN_SKEW_MS;
}

function originOf(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

function isHttpsUrl(url: string): boolean {
	try {
		return new URL(url).protocol === "https:";
	} catch {
		return false;
	}
}

function toMetadata(row: CredentialRow): CredentialMetadata {
	const { ciphertext: _c, nonce: _n, deleted: _d, ...metadata } = row;
	return metadata;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The MCP server name a `scope_type = 'mcp'` credential belongs to. Cluster
 * credentials carry `scope_id = "mcp:<name>"` (`clusterRemoteMcpCredentialScope`);
 * the challenge id is keyed by the bare name, as `McpOAuthProvider` raises it.
 */
function mcpServerNameForScope(scopeId: string): string {
	return scopeId.startsWith("mcp:") ? scopeId.slice("mcp:".length) : scopeId;
}

export class CredentialService {
	private readonly db: Database;
	private readonly siteId: string;
	private readonly logger: Logger;
	private readonly eventBus?: TypedEventEmitter;
	private readonly vault: VaultKeyRingManager | null;
	private readonly isHub: boolean;
	private readonly resolveHub: () => string | null;
	private readonly catchUpComplete: () => boolean;
	private readonly broadcast: () => void;
	private readonly fetchFn: typeof fetch;
	private readonly now: () => number;
	private readonly sendRequest: CredentialRelaySender;

	/** Per-credential serial gate shared by refreshes and mutations (R-CS17). */
	private readonly gates = new Map<string, Promise<unknown>>();
	/** Coalesced in-flight refresh per credential (R-CS17). */
	private readonly inflightRefresh = new Map<string, Promise<InternalRefreshOutcome>>();
	/** `${id}:${generation}` → last unauthorized-triggered refresh time (R-CS17). */
	private readonly unauthorizedRefreshAt = new Map<string, number>();
	private readonly backoff = new Map<string, BackoffState>();
	private sweepTimer: ReturnType<typeof setInterval> | null = null;
	private sweepRunning = false;

	constructor(options: CredentialServiceOptions) {
		this.db = options.db;
		this.siteId = options.siteId;
		this.logger = options.logger;
		this.eventBus = options.eventBus;
		this.vault = options.vaultKeyRing;
		this.isHub = options.isHub;
		this.resolveHub =
			options.hubSiteId ??
			(() => {
				if (this.isHub) return this.siteId;
				const hubName = findClusterConfigValueByKey(this.db, "cluster_hub")?.value;
				if (!hubName) return null;
				return findHostSiteIdByName(this.db, hubName)?.site_id ?? null;
			});
		this.catchUpComplete =
			options.isCatchUpComplete ?? (() => this.isHub || this.hubSiteId() === null);
		this.broadcast = options.broadcastVaultKeySync ?? (() => {});
		this.fetchFn = options.fetchFn ?? fetch;
		this.now = options.now ?? Date.now;
		const topologyRole = options.topologyRole ?? (options.isHub ? "hub" : "spoke");
		this.sendRequest =
			options.sendRequest ??
			(async (request) => {
				const routed = routeRelayRequest(this.db, {
					targetSiteId: request.targetSiteId,
					sourceSiteId: this.siteId,
					kind: request.kind,
					payload: JSON.stringify(request.payload),
					idempotencyKey: request.idempotencyKey,
					timeoutMs: request.timeoutMs,
					topologyRole,
				});
				if (routed.path === "error") throw new Error(routed.reason);
				return awaitPlatformRequestResponse({ db: this.db, siteId: this.siteId }, routed.id, {
					deadline: Date.now() + request.timeoutMs,
					targetSiteId: request.targetSiteId,
					pollIntervalMs: 50,
				});
			});
	}

	// ── Key access ─────────────────────────────────────────────────────────

	private resolveKey = (keyId: string): Uint8Array | null => this.vault?.getKey(keyId) ?? null;

	private sealingKey(): SealingKey | null {
		const active = this.vault?.activeSealingKey();
		return active ? { keyId: active.keyId, key: active.key } : null;
	}

	// ── Host liveness ──────────────────────────────────────────────────────

	hubSiteId(): string | null {
		return this.resolveHub();
	}

	/** Online per the RFC §3 definition; this host is always online to itself. */
	isHostOnline(siteId: string): boolean {
		if (siteId === this.siteId) return true;
		const host = findHostCredentialsCapabilityById(this.db, siteId);
		if (!host) return false;
		const modified = Date.parse(host.modified_at);
		return Number.isFinite(modified) && this.now() - modified <= REFRESH_OWNER_FAILOVER_MS;
	}

	private isHostCredentialsCapable(siteId: string): boolean {
		if (siteId === this.siteId) return this.vault !== null;
		return (
			Number(findHostCredentialsCapabilityById(this.db, siteId)?.credentials_capable ?? 0) === 1
		);
	}

	/** True when `row`'s owner is a stale (or absent) spoke the hub may adopt (R-CS22). */
	private ownerIsStaleSpoke(row: CredentialRow): boolean {
		const owner = row.refresh_owner;
		if (owner === this.siteId) return false;
		if (owner === null) return true;
		if (owner === this.hubSiteId()) return false;
		return !this.isHostOnline(owner);
	}

	/** This host may execute owner-serialized work for `row` (owner, or hub adopting). */
	private canExecuteLocally(row: CredentialRow): boolean {
		return row.refresh_owner === this.siteId || (this.isHub && this.ownerIsStaleSpoke(row));
	}

	// ── Single-flight gate ─────────────────────────────────────────────────

	private withGate<T>(credentialId: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.gates.get(credentialId) ?? Promise.resolve();
		const run = previous.catch(() => {}).then(fn);
		const tail = run.catch(() => {});
		this.gates.set(credentialId, tail);
		tail.then(() => {
			if (this.gates.get(credentialId) === tail) this.gates.delete(credentialId);
		});
		return run;
	}

	// ── Reads ──────────────────────────────────────────────────────────────

	/** Non-secret metadata for live credentials (R-CS6); never selects ciphertext. */
	listMetadata(scopeType?: CredentialScopeType): CredentialMetadata[] {
		return listCredentialsMetadata(this.db, scopeType ? { scopeType } : undefined);
	}

	/** Whether this host can seal, and the active sealing `key_id` (never key bytes). */
	vaultStatus(): { vault_ready: boolean; active_key_id: string | null } {
		const active = this.vault?.activeSealingKey() ?? null;
		return { vault_ready: active !== null, active_key_id: active?.keyId ?? null };
	}

	/** Decrypt a credential from the local replica with zero network hops (R-CS23). */
	getDecryptedCredential(id: string): Result<CredentialPayload, CredentialReadError> {
		const row = findCredentialById(this.db, id);
		if (!row) return err("not_found");
		return this.openRow(row);
	}

	private openRow(row: CredentialRow): Result<CredentialPayload, CredentialReadError> {
		if (row.deleted !== 0) return err("tombstoned");
		const opened = openCredentialPayload(row, this.resolveKey);
		if (opened.ok) return opened;
		switch (opened.error) {
			case "tombstone":
				return err("tombstoned");
			case "vault_key_unavailable":
				return err("vault_key_unavailable");
			default:
				return err("decrypt_failed");
		}
	}

	/**
	 * A usable access token for an `oauth_bundle`: the local unexpired token
	 * with zero relay hops, else a refresh through `refresh_owner` (R-CS16,
	 * R-CS19). `reason: "unauthorized"` forces a refresh after an upstream 401.
	 */
	async getValidOAuthToken(
		id: string,
		opts?: { reason?: "expired" | "unauthorized" },
	): Promise<Result<string, OAuthTokenError>> {
		const row = findCredentialById(this.db, id);
		if (!row) return err({ code: "not_found" });
		if (row.deleted !== 0) return err({ code: "tombstoned" });
		if (row.kind !== "oauth_bundle") return err({ code: "not_oauth_bundle" });
		const opened = this.openRow(row);
		if (!opened.ok) return err({ code: opened.error });
		if (opened.value.kind !== "oauth_bundle") return err({ code: "not_oauth_bundle" });
		if (row.status === "needs_reauth") {
			return err({ code: "needs_reauth", detail: row.last_error ?? "needs_reauth" });
		}
		const reason = opts?.reason ?? "expired";
		if (reason === "expired" && isTokenUnexpired(row, this.now())) {
			return ok(opened.value.access_token);
		}

		const request: CredentialRefreshPayload = {
			credential_id: id,
			observed_generation: Number(row.generation),
			reason,
		};
		const response = this.canExecuteLocally(row)
			? await this.handleCredentialRefresh(request)
			: await this.requestRemoteRefresh(row, request);
		if ("code" in response) return err(response);
		return this.tokenFromRefreshResponse(response);
	}

	private tokenFromRefreshResponse(
		response: CredentialRefreshResponse,
	): Result<string, OAuthTokenError> {
		switch (response.status) {
			case "refreshed": {
				const opened = this.openRow(response.row);
				if (!opened.ok) return err({ code: opened.error });
				if (opened.value.kind !== "oauth_bundle") return err({ code: "not_oauth_bundle" });
				return ok(opened.value.access_token);
			}
			case "needs_reauth":
				return err({ code: "needs_reauth", detail: response.error });
			case "transient_error":
				return err({ code: "transient_error", detail: response.error });
			case "not_owner":
				return err({ code: "not_owner", detail: response.current_owner ?? undefined });
		}
	}

	/**
	 * Non-owner refresh path (R-CS16): target `refresh_owner` when online, the
	 * hub when it is a stale spoke; fall back once to the hub on a spoke
	 * timeout/routing failure; retry once on `not_owner` with a named owner.
	 * A returned row is applied locally without a change_log echo (R-CS19).
	 */
	private async requestRemoteRefresh(
		row: CredentialRow,
		request: CredentialRefreshPayload,
	): Promise<CredentialRefreshResponse | OAuthTokenError> {
		const hub = this.hubSiteId();
		const target = this.selectOwnerTarget(row, hub);
		if (!target) return { code: "refresh_owner_unreachable" };

		const send = async (targetSiteId: string): Promise<CredentialRefreshResponse> => {
			const raw = await this.sendRequest({
				targetSiteId,
				kind: "credential_refresh",
				payload: request,
				idempotencyKey: `cred-refresh:${request.credential_id}:${request.observed_generation}:${crypto.randomUUID()}`,
				timeoutMs: CREDENTIAL_REFRESH_TIMEOUT_MS,
			});
			const parsed = credentialRefreshResponseSchema.safeParse(raw);
			if (!parsed.success)
				throw new Error(`invalid credential_refresh answer from ${targetSiteId}`);
			return parsed.data;
		};

		let response: CredentialRefreshResponse;
		let currentTarget = target;
		try {
			response = await send(currentTarget);
		} catch (error) {
			if (!hub || currentTarget === hub) {
				this.logger.warn("[credentials] credential_refresh failed", {
					credentialId: request.credential_id,
					target: currentTarget,
					error: errorMessage(error),
				});
				return { code: "refresh_owner_unreachable" };
			}
			currentTarget = hub;
			try {
				response = await send(currentTarget);
			} catch (fallbackError) {
				this.logger.warn("[credentials] credential_refresh hub fallback failed", {
					credentialId: request.credential_id,
					error: errorMessage(fallbackError),
				});
				return { code: "refresh_owner_unreachable" };
			}
		}

		if (
			response.status === "not_owner" &&
			response.current_owner !== null &&
			response.current_owner !== currentTarget
		) {
			if (response.current_owner === this.siteId) {
				response = await this.handleCredentialRefresh(request);
			} else {
				try {
					response = await send(response.current_owner);
				} catch {
					return { code: "refresh_owner_unreachable" };
				}
			}
		}
		if (response.status === "refreshed") this.applyRemoteRow(response.row);
		return response;
	}

	/** Owner target for a non-owner request, or null when it fails closed (R-CS16, R-CS22). */
	private selectOwnerTarget(row: CredentialRow, hub: string | null): string | null {
		const owner = row.refresh_owner;
		if (owner && this.isHostOnline(owner)) return owner;
		// The hub itself is the stale owner (or no hub exists): spokes never self-promote.
		if (!hub || owner === hub) return null;
		return this.isHostOnline(hub) ? hub : null;
	}

	private applyRemoteRow(row: CredentialRow): void {
		applyCredentialRowGenerationMonotonic(this.db, row, {
			eventBus: this.eventBus,
			siteId: this.siteId,
		});
	}

	// ── Owner-side refresh (R-CS17–R-CS20) ─────────────────────────────────

	/** Answer a `credential_refresh` request (relayed or local). */
	async handleCredentialRefresh(
		payload: CredentialRefreshPayload,
	): Promise<CredentialRefreshResponse> {
		const row = findCredentialById(this.db, payload.credential_id);
		if (row?.deleted !== 0) return { status: "transient_error", error: "not_found" };
		if (row.kind !== "oauth_bundle")
			return { status: "transient_error", error: "not_oauth_bundle" };
		if (!this.canExecuteLocally(row)) {
			return { status: "not_owner", current_owner: row.refresh_owner };
		}
		if (!this.isHub && !this.catchUpComplete()) {
			return { status: "transient_error", error: "owner_sync_pending" };
		}
		const inflight = this.inflightRefresh.get(payload.credential_id);
		if (inflight) return inflight;
		const run = this.withGate(payload.credential_id, () => this.refreshInsideGate(payload));
		this.inflightRefresh.set(payload.credential_id, run);
		try {
			return await run;
		} finally {
			if (this.inflightRefresh.get(payload.credential_id) === run) {
				this.inflightRefresh.delete(payload.credential_id);
			}
		}
	}

	/**
	 * R-CS22 adoption inside the gate: re-read the row and, when this hub
	 * adopts a stale spoke owner, re-seal with `refresh_owner = self` at
	 * `generation + 1`. Returns the row to act on, or a typed failure.
	 */
	private ensureOwnedRow(credentialId: string):
		| { ok: true; row: CredentialRow; adoptedFromGeneration?: number }
		| {
				ok: false;
				error: "not_found" | "tombstone" | "not_owner" | string;
				owner?: string | null;
		  } {
		const row = findCredentialById(this.db, credentialId);
		if (!row) return { ok: false, error: "not_found" };
		if (row.deleted !== 0) return { ok: false, error: "tombstone" };
		if (row.refresh_owner === this.siteId) return { ok: true, row };
		if (!(this.isHub && this.ownerIsStaleSpoke(row))) {
			return { ok: false, error: "not_owner", owner: row.refresh_owner };
		}
		const sealingKey = this.sealingKey();
		if (!sealingKey) return { ok: false, error: "vault_key_unavailable" };
		const adopted = reSealCredentialRowWithCas(
			this.db,
			this.siteId,
			credentialId,
			Number(row.generation),
			sealingKey,
			this.resolveKey,
			{ columns: { refresh_owner: this.siteId } },
		);
		if (adopted.status !== "resealed") {
			return {
				ok: false,
				error: adopted.status === "open_failed" ? adopted.error : adopted.status,
			};
		}
		this.logger.info("[credentials] hub adopted refresh ownership from stale spoke", {
			credentialId,
			previousOwner: row.refresh_owner,
			generation: adopted.row.generation,
		});
		return { ok: true, row: adopted.row, adoptedFromGeneration: Number(row.generation) };
	}

	private async refreshInsideGate(
		payload: CredentialRefreshPayload,
	): Promise<CredentialRefreshResponse> {
		const owned = this.ensureOwnedRow(payload.credential_id);
		if (!owned.ok) {
			if (owned.error === "not_owner") {
				return { status: "not_owner", current_owner: owned.owner ?? null };
			}
			return { status: "transient_error", error: owned.error };
		}
		const local = owned.row;
		// Adoption itself advances the generation; a caller that observed the
		// pre-adoption row still needs a real refresh (R-CS22: gen + 1, then + 2).
		const observedGeneration =
			owned.adoptedFromGeneration !== undefined &&
			payload.observed_generation >= owned.adoptedFromGeneration
				? Number(local.generation)
				: payload.observed_generation;
		const nowMs = this.now();
		if (local.status === "needs_reauth") {
			return {
				status: "needs_reauth",
				error: local.last_error ?? "needs_reauth",
				generation: Number(local.generation),
			};
		}
		if (Number(local.generation) > observedGeneration && isTokenUnexpired(local, nowMs)) {
			return { status: "refreshed", row: local };
		}
		if (payload.reason === "unauthorized") {
			const cooldownKey = `${local.id}:${observedGeneration}`;
			const last = this.unauthorizedRefreshAt.get(cooldownKey);
			if (
				Number(local.generation) === observedGeneration &&
				last !== undefined &&
				nowMs - last < UNAUTHORIZED_REFRESH_COOLDOWN_MS
			) {
				return { status: "transient_error", error: "unauthorized_cooldown" };
			}
			this.unauthorizedRefreshAt.set(cooldownKey, nowMs);
		}
		const backoff = this.backoff.get(local.id);
		if (backoff && backoff.nextAttemptAt > nowMs) {
			return { status: "transient_error", error: "backoff" };
		}

		const opened = this.openRow(local);
		if (!opened.ok) return this.transient(local.id, opened.error);
		const bundle = opened.value;
		if (bundle.kind !== "oauth_bundle")
			return { status: "transient_error", error: "not_oauth_bundle" };
		if (!bundle.refresh_token) {
			return this.markNeedsReauth(local, "missing_refresh_token", { clearTokens: false });
		}
		if (!isHttpsUrl(bundle.token_endpoint)) {
			return this.transient(local.id, "insecure_token_endpoint");
		}

		const client = this.resolveOAuthClient(local, bundle);
		if (client.kind === "needs_reauth") {
			return this.markNeedsReauth(local, "missing_oauth_client", { clearTokens: false });
		}
		if (client.kind === "transient") return this.transient(local.id, client.error);

		return this.exchangeRefreshToken(local, bundle, client.clientId, client.clientSecret);
	}

	/** R-CS18 `client_secret_ref` resolution. */
	private resolveOAuthClient(
		local: CredentialRow,
		bundle: OAuthBundlePayload,
	):
		| { kind: "ok"; clientId?: string; clientSecret?: string }
		| { kind: "needs_reauth" }
		| { kind: "transient"; error: string } {
		if (!bundle.client_secret_ref) return { kind: "ok", clientId: bundle.client_id };
		const ref = findCredentialById(this.db, bundle.client_secret_ref);
		if (!ref) return { kind: "transient", error: "oauth_client_unavailable" };
		if (ref.deleted !== 0) return { kind: "needs_reauth" };
		if (
			ref.kind !== "oauth_client" ||
			ref.scope_type !== local.scope_type ||
			ref.scope_id !== local.scope_id
		) {
			return { kind: "transient", error: "oauth_client_scope_mismatch" };
		}
		const opened = this.openRow(ref);
		if (!opened.ok) return { kind: "transient", error: opened.error };
		const client = opened.value;
		if (client.kind !== "oauth_client") {
			return { kind: "transient", error: "oauth_client_scope_mismatch" };
		}
		if (client.issuer !== undefined) {
			const issuerOrigin = originOf(client.issuer);
			if (!issuerOrigin || issuerOrigin !== originOf(bundle.token_endpoint)) {
				return { kind: "transient", error: "issuer_mismatch" };
			}
		}
		return {
			kind: "ok",
			clientId: client.client_id ?? bundle.client_id,
			clientSecret: client.client_secret,
		};
	}

	private async exchangeRefreshToken(
		local: CredentialRow,
		bundle: OAuthBundlePayload,
		clientId: string | undefined,
		clientSecret: string | undefined,
	): Promise<CredentialRefreshResponse> {
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: bundle.refresh_token ?? "",
		});
		if (clientId) body.set("client_id", clientId);
		if (clientSecret) body.set("client_secret", clientSecret);
		if (bundle.resource) body.set("resource", bundle.resource);

		let response: Response;
		try {
			response = await this.fetchFn(bundle.token_endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					accept: "application/json",
				},
				body: body.toString(),
				signal: AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS),
			});
		} catch (error) {
			const name = error instanceof Error ? error.name : "";
			return this.transient(
				local.id,
				name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error",
			);
		}

		let json: Record<string, unknown> = {};
		try {
			const parsed = (await response.json()) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				json = parsed as Record<string, unknown>;
			}
		} catch {
			// Non-JSON body: classified by status below.
		}

		if (!response.ok) {
			const code = typeof json.error === "string" ? json.error : null;
			if (code === "invalid_grant") {
				return this.markNeedsReauth(local, "invalid_grant", { clearTokens: true });
			}
			if (code === "invalid_client") {
				return this.markNeedsReauth(local, "invalid_client", { clearTokens: false });
			}
			return this.transient(local.id, `http_${response.status}`);
		}

		const accessToken = typeof json.access_token === "string" ? json.access_token : null;
		if (!accessToken) return this.transient(local.id, "invalid_token_response");
		const nowMs = this.now();
		const expiresIn = typeof json.expires_in === "number" ? json.expires_in : Number.NaN;
		const next: OAuthBundlePayload = {
			...bundle,
			access_token: accessToken,
			scopes: typeof json.scope === "string" ? json.scope : bundle.scopes,
		};
		if (typeof json.refresh_token === "string") next.refresh_token = json.refresh_token;
		if (Number.isFinite(expiresIn) && expiresIn > 0) {
			next.access_token_expires_at = nowMs + Math.round(expiresIn * 1000);
		} else {
			delete next.access_token_expires_at;
		}

		const resealed = this.resealLocal(local, {
			transformPayload: () => next,
			columns: {
				status: "active",
				last_error: null,
				last_refreshed_at: new Date(nowMs).toISOString(),
			},
		});
		if (!resealed.ok) return { status: "transient_error", error: resealed.error };
		this.backoff.delete(local.id);
		if (local.scope_type === "mcp") this.resolveSatisfiedChallenge(local, next.scopes);
		return { status: "refreshed", row: resealed.row };
	}

	/**
	 * A successful refresh proves the grant is live: clear a stale `pending`
	 * challenge for the server when its demand is empty or covered by the
	 * refreshed scopes. Never fails the refresh.
	 */
	private resolveSatisfiedChallenge(local: CredentialRow, refreshedScopes: string): void {
		try {
			const serverName = mcpServerNameForScope(local.scope_id);
			const granted = new Set(refreshedScopes.split(/\s+/).filter((s) => s.length > 0));
			const candidateIds = new Set([
				challengeId(this.siteId, serverName),
				challengeId(this.siteId, local.scope_id),
			]);
			for (const id of candidateIds) {
				const existing = findChallengeById(this.db, id);
				if (existing?.status !== "pending") continue;
				const covered = existing.scope_demand
					.split(/\s+/)
					.filter((s) => s.length > 0)
					.every((s) => granted.has(s));
				if (!covered) continue;
				markResolved(this.db, existing.id, this.siteId, { grantedScopes: refreshedScopes });
			}
		} catch (error) {
			this.logger.error("[credentials] failed to resolve MCP challenge after refresh", {
				credentialId: local.id,
				error: errorMessage(error),
			});
		}
	}

	private resealLocal(
		local: CredentialRow,
		options?: ReSealOptions,
	): { ok: true; row: CredentialRow } | { ok: false; error: string } {
		const sealingKey = this.sealingKey();
		if (!sealingKey) return { ok: false, error: "vault_key_unavailable" };
		const result = reSealCredentialRowWithCas(
			this.db,
			this.siteId,
			local.id,
			Number(local.generation),
			sealingKey,
			this.resolveKey,
			options,
		);
		if (result.status === "resealed") return { ok: true, row: result.row };
		if (result.status === "open_failed") return { ok: false, error: result.error };
		return { ok: false, error: result.status };
	}

	private transient(credentialId: string, error: string): CredentialRefreshResponse {
		const previous = this.backoff.get(credentialId);
		const failures = (previous?.failures ?? 0) + 1;
		const delay = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_CAP_MS);
		this.backoff.set(credentialId, { failures, nextAttemptAt: this.now() + delay });
		this.logger.warn("[credentials] transient refresh failure", {
			credentialId,
			error,
			backoffMs: delay,
		});
		return { status: "transient_error", error };
	}

	/** Backoff state for `credentialId` (tests and the proactive sweep). */
	getBackoff(credentialId: string): BackoffState | null {
		const state = this.backoff.get(credentialId);
		return state ? { ...state } : null;
	}

	/** R-CS18 / R-CS20 terminal transition to `needs_reauth` at `generation + 1`. */
	private markNeedsReauth(
		local: CredentialRow,
		lastError: string,
		opts: { clearTokens: boolean },
	): CredentialRefreshResponse {
		const resealed = this.resealLocal(local, {
			transformPayload: opts.clearTokens
				? (payload) => {
						if (payload.kind !== "oauth_bundle") return payload;
						const { refresh_token: _r, ...rest } = payload;
						return { ...rest, access_token: "" };
					}
				: undefined,
			columns: { status: "needs_reauth", last_error: lastError },
		});
		if (!resealed.ok) return { status: "transient_error", error: resealed.error };
		this.backoff.delete(local.id);
		this.surfaceDemand(resealed.row, lastError);
		return {
			status: "needs_reauth",
			error: lastError,
			generation: Number(resealed.row.generation),
		};
	}

	/** Raise an MCP challenge for `scope_type = 'mcp'`, else an operator advisory (R-CS18, R-CS20). */
	private surfaceDemand(row: CredentialRow, lastError: string): void {
		try {
			if (row.scope_type === "mcp" && lastError !== "missing_oauth_client") {
				const serverName = mcpServerNameForScope(row.scope_id);
				const existing = findChallengeById(this.db, challengeId(this.siteId, serverName));
				raiseChallenge(
					this.db,
					{
						serverName,
						owningSiteId: this.siteId,
						serverUrl: existing?.server_url ?? "",
						scopeDemand: existing?.scope_demand ?? "",
						grantedScopes: existing?.granted_scopes ?? "",
						resourceMetadataHint: existing?.resource_metadata_hint ?? null,
						clientId: existing?.client_id ?? null,
					},
					this.siteId,
				);
				return;
			}
			const title = `Credential ${row.id} needs re-authorization (${lastError})`;
			if (hasAdvisoryWithTitle(this.db, title)) return;
			createAdvisory(
				this.db,
				{
					type: "general",
					status: "proposed",
					title,
					detail: `Credential ${row.id} (${row.kind}, scope ${row.scope_type}:${row.scope_id}) moved to needs_reauth at generation ${row.generation}: ${lastError}.`,
					action: "Re-authorize or re-enter the credential.",
					impact: "Requests using this credential fail until it is re-authorized.",
					evidence: null,
				},
				this.siteId,
				null,
				this.eventBus,
			);
		} catch (error) {
			this.logger.error("[credentials] failed to surface re-authorization demand", {
				credentialId: row.id,
				error: errorMessage(error),
			});
		}
	}

	// ── Owner-side mutations (R-CS11–R-CS14, R-CS22) ───────────────────────

	/** Answer a `credential_mutate` request. */
	async handleCredentialMutate(
		payload: CredentialMutatePayload,
	): Promise<CredentialMutateResponse> {
		const row = findCredentialById(this.db, payload.credential_id);
		if (!row) return { status: "rejected", error: "not_found" };
		if (row.deleted !== 0) {
			return payload.action === "delete"
				? { status: "applied", row }
				: { status: "rejected", error: "tombstone" };
		}
		if (row.kind !== "oauth_bundle") return { status: "rejected", error: "not_oauth_bundle" };
		if (!this.canExecuteLocally(row)) {
			return { status: "not_owner", current_owner: row.refresh_owner };
		}
		if (!this.isHub && !this.catchUpComplete()) {
			return { status: "transient_error", error: "owner_sync_pending" };
		}
		return this.withGate(payload.credential_id, async () => this.mutateInsideGate(payload));
	}

	private mutateInsideGate(payload: CredentialMutatePayload): CredentialMutateResponse {
		const owned = this.ensureOwnedRow(payload.credential_id);
		if (!owned.ok) {
			if (owned.error === "not_owner") {
				return { status: "not_owner", current_owner: owned.owner ?? null };
			}
			if (owned.error === "tombstone" && payload.action === "delete") {
				const row = findCredentialById(this.db, payload.credential_id);
				if (row) return { status: "applied", row };
			}
			if (owned.error === "not_found" || owned.error === "tombstone") {
				return { status: "rejected", error: owned.error };
			}
			return { status: "transient_error", error: owned.error };
		}
		const local = owned.row;
		switch (payload.action) {
			case "update_bundle": {
				if (!this.resolveKey(payload.key_id)) {
					return { status: "transient_error", error: "vault_key_unavailable" };
				}
				const opened = openMutateTransitPayload(payload.credential_id, payload, this.resolveKey);
				if (!opened.ok) {
					return opened.error === "vault_key_unavailable"
						? { status: "transient_error", error: "vault_key_unavailable" }
						: { status: "rejected", error: opened.error };
				}
				if (opened.value.kind !== "oauth_bundle") {
					return { status: "rejected", error: "kind_mismatch" };
				}
				const next = opened.value;
				return this.mutateResult(
					this.resealLocal(local, {
						transformPayload: () => next,
						columns: { status: "active", last_error: null },
					}),
				);
			}
			case "delete": {
				const deleted = deleteCredentialRow(this.db, this.siteId, payload.credential_id);
				if (!deleted.ok) return { status: "rejected", error: deleted.error };
				return { status: "applied", row: deleted.value };
			}
			case "re_seal": {
				if (!this.resolveKey(payload.target_key_id)) {
					return { status: "transient_error", error: "vault_key_unavailable" };
				}
				return this.mutateResult(this.resealLocal(local));
			}
			case "set_owner": {
				if (
					!this.isHostOnline(payload.target_site_id) ||
					!this.isHostCredentialsCapable(payload.target_site_id)
				) {
					return { status: "rejected", error: "target_unavailable" };
				}
				return this.mutateResult(
					this.resealLocal(local, { columns: { refresh_owner: payload.target_site_id } }),
				);
			}
		}
	}

	private mutateResult(
		result: { ok: true; row: CredentialRow } | { ok: false; error: string },
	): CredentialMutateResponse {
		if (result.ok) return { status: "applied", row: result.row };
		return { status: "transient_error", error: result.error };
	}

	/**
	 * Requester side of `credential_mutate` (R-CS11, R-CS12, R-CS14): route to
	 * the owner (or the hub for a stale spoke owner), retry once on
	 * `not_owner`, and apply the returned row locally without a change_log echo.
	 */
	private async dispatchMutate(
		row: CredentialRow,
		payload: CredentialMutatePayload,
	): Promise<Result<CredentialRow, CredentialOperationError>> {
		const hub = this.hubSiteId();
		const target = this.selectOwnerTarget(row, hub);
		if (!target) return err({ status: "owner_unreachable" });
		const mutationId = crypto.randomUUID();
		const send = async (targetSiteId: string): Promise<CredentialMutateResponse> => {
			if (targetSiteId === this.siteId) return this.handleCredentialMutate(payload);
			const raw = await this.sendRequest({
				targetSiteId,
				kind: "credential_mutate",
				payload,
				idempotencyKey: `cred-mutate:${payload.credential_id}:${mutationId}:${targetSiteId}`,
				timeoutMs: CREDENTIAL_MUTATE_TIMEOUT_MS,
			});
			const parsed = credentialMutateResponseSchema.safeParse(raw);
			if (!parsed.success) throw new Error(`invalid credential_mutate answer from ${targetSiteId}`);
			return parsed.data;
		};
		let response: CredentialMutateResponse;
		try {
			response = await send(target);
			if (
				response.status === "not_owner" &&
				response.current_owner !== null &&
				response.current_owner !== target
			) {
				response = await send(response.current_owner);
			}
		} catch (error) {
			this.logger.warn("[credentials] credential_mutate failed", {
				credentialId: payload.credential_id,
				action: payload.action,
				error: errorMessage(error),
			});
			return err({ status: "owner_unreachable" });
		}
		switch (response.status) {
			case "applied":
				this.applyRemoteRow(response.row);
				return ok(response.row);
			case "not_owner":
				return err({ status: "not_owner", current_owner: response.current_owner });
			case "transient_error":
				return err({ status: "transient_error", error: response.error });
			case "rejected":
				return err({ status: "rejected", error: response.error });
		}
	}

	// ── Operator writes ────────────────────────────────────────────────────

	/** Default `refresh_owner` for a new or re-authorized bundle (R-CS15). */
	resolveDefaultRefreshOwner(explicit?: string, existing?: string | null): string {
		if (explicit && this.isHostOnline(explicit)) return explicit;
		if (existing && this.isHostOnline(existing)) return existing;
		return this.hubSiteId() ?? this.siteId;
	}

	/** Create or update a credential (R-CS11). Returns metadata only (R-CS6). */
	async putCredential(
		input: PutCredentialInput,
	): Promise<Result<CredentialMetadata, CredentialOperationError>> {
		if (input.payload.kind !== input.kind) {
			return err({ status: "rejected", error: "kind_mismatch" });
		}
		if (input.kind !== "oauth_bundle") {
			const written = putStaticCredential(
				this.db,
				this.siteId,
				{
					id: input.id,
					kind: input.kind,
					scope_type: input.scope_type,
					scope_id: input.scope_id,
					payload: input.payload,
				},
				this.sealingKey(),
			);
			if (!written.ok) return err({ status: "rejected", error: written.error });
			return ok(toMetadata(written.value));
		}

		const local = findCredentialById(this.db, input.id);
		if (local?.deleted !== 0) {
			const created = this.writeNewBundle(input, local);
			return created.ok ? ok(toMetadata(created.value)) : created;
		}
		if (local.kind !== "oauth_bundle") return err({ status: "rejected", error: "kind_mismatch" });
		if (local.scope_type !== input.scope_type || local.scope_id !== input.scope_id) {
			return err({ status: "rejected", error: "scope_mismatch" });
		}

		if (this.canExecuteLocally(local)) {
			if (!this.isHub && !this.catchUpComplete()) {
				return err({ status: "transient_error", error: "owner_sync_pending" });
			}
			const payload = input.payload;
			const result = await this.withGate(input.id, async () => {
				const owned = this.ensureOwnedRow(input.id);
				if (!owned.ok) return owned;
				return this.resealLocal(owned.row, {
					transformPayload: () => payload,
					columns: { status: "active", last_error: null },
				});
			});
			if (!result.ok) return err({ status: "transient_error", error: result.error });
			return ok(toMetadata(result.row));
		}

		const sealingKey = this.sealingKey();
		if (!sealingKey) return err({ status: "transient_error", error: "vault_key_unavailable" });
		const transit = sealMutateTransitPayload(input.id, input.payload, sealingKey);
		const applied = await this.dispatchMutate(local, {
			action: "update_bundle",
			credential_id: input.id,
			...transit,
		});
		return applied.ok ? ok(toMetadata(applied.value)) : applied;
	}

	/** New id at generation 1, or un-tombstone at `N + 1` (R-CS11, R-CS15). */
	private writeNewBundle(
		input: PutCredentialInput,
		tombstone: CredentialRow | null,
	): Result<CredentialRow, CredentialOperationError> {
		const sealingKey = this.sealingKey();
		if (!sealingKey) return err({ status: "transient_error", error: "vault_key_unavailable" });
		const nowIso = new Date(this.now()).toISOString();
		return withTx(this.db, () => {
			const current = findCredentialById(this.db, input.id);
			if (current && current.deleted === 0) {
				return err<CredentialOperationError>({ status: "rejected", error: "generation_conflict" });
			}
			const generation = current ? Number(current.generation) + 1 : 1;
			const identity = {
				id: input.id,
				kind: input.kind,
				scope_type: input.scope_type,
				scope_id: input.scope_id,
				generation,
			};
			const row: CredentialRow = {
				...identity,
				...sealCredentialPayload(identity, input.payload, sealingKey),
				updated_by: this.siteId,
				refresh_owner: this.resolveDefaultRefreshOwner(
					input.refresh_owner,
					tombstone?.refresh_owner ?? null,
				),
				expires_at: projectExpiresAt(input.payload),
				status: "active",
				last_refreshed_at: null,
				last_error: null,
				created_at: current?.created_at ?? nowIso,
				modified_at: nowIso,
				deleted: 0,
			};
			if (!current) {
				insertRow(this.db, "credentials", row, this.siteId);
			} else {
				const { id: _id, ...updates } = row;
				if (
					!updateRowIf(
						this.db,
						"credentials",
						input.id,
						{ generation: current.generation },
						updates,
						this.siteId,
					)
				) {
					return err<CredentialOperationError>({
						status: "rejected",
						error: "generation_conflict",
					});
				}
			}
			return ok(findCredentialById(this.db, input.id) as CredentialRow);
		});
	}

	/** Tombstone a credential (R-CS12). */
	async deleteCredential(
		id: string,
	): Promise<Result<CredentialMetadata, CredentialOperationError>> {
		const local = findCredentialById(this.db, id);
		if (!local) return err({ status: "not_found" });
		if (local.deleted !== 0 || local.kind !== "oauth_bundle") {
			const deleted = deleteCredentialRow(this.db, this.siteId, id);
			if (!deleted.ok) return err({ status: "not_found" });
			return ok(toMetadata(deleted.value));
		}
		if (this.canExecuteLocally(local)) {
			const response = await this.handleCredentialMutate({ action: "delete", credential_id: id });
			return this.mutateResponseToMetadata(response);
		}
		const applied = await this.dispatchMutate(local, { action: "delete", credential_id: id });
		return applied.ok ? ok(toMetadata(applied.value)) : applied;
	}

	/** Reassign `refresh_owner` (R-CS14). */
	async setOwner(
		id: string,
		targetSiteId: string,
	): Promise<Result<CredentialMetadata, CredentialOperationError>> {
		const local = findCredentialById(this.db, id);
		if (local?.deleted !== 0) return err({ status: "not_found" });
		if (local.kind !== "oauth_bundle")
			return err({ status: "rejected", error: "not_oauth_bundle" });
		if (!this.isHostOnline(targetSiteId) || !this.isHostCredentialsCapable(targetSiteId)) {
			return err({ status: "rejected", error: "target_unavailable" });
		}
		const hub = this.hubSiteId();
		if (!this.isHub && hub && !this.isHostOnline(hub)) return err({ status: "owner_unreachable" });
		const payload: CredentialMutatePayload = {
			action: "set_owner",
			credential_id: id,
			target_site_id: targetSiteId,
		};
		if (this.canExecuteLocally(local)) {
			return this.mutateResponseToMetadata(await this.handleCredentialMutate(payload));
		}
		const applied = await this.dispatchMutate(local, payload);
		return applied.ok ? ok(toMetadata(applied.value)) : applied;
	}

	private mutateResponseToMetadata(
		response: CredentialMutateResponse,
	): Result<CredentialMetadata, CredentialOperationError> {
		switch (response.status) {
			case "applied":
				return ok(toMetadata(response.row));
			case "not_owner":
				return err({ status: "not_owner", current_owner: response.current_owner });
			case "transient_error":
				return err({ status: "transient_error", error: response.error });
			case "rejected":
				return err({ status: "rejected", error: response.error });
		}
	}

	/**
	 * Mint a new sealing key, gossip it, and re-seal every live row under it
	 * (R-CS13): static and locally owned bundles locally with generation CAS,
	 * remotely owned bundles through `credential_mutate { re_seal }`.
	 */
	async rotateKey(): Promise<Result<RotateKeyResult, CredentialOperationError>> {
		if (!this.vault) return err({ status: "rejected", error: "vault_unavailable" });
		if (!this.isHub && !this.catchUpComplete()) {
			return err({ status: "transient_error", error: "owner_sync_pending" });
		}
		const keyId = this.vault.rotate(this.fixedWidthNow());
		this.broadcast();
		const resealed: string[] = [];
		const failed: Array<{ id: string; error: string }> = [];
		for (const row of listAllCredentialsForKeyRotation(this.db, keyId)) {
			const outcome = await this.resealForRotation(row, keyId);
			if (outcome === null) resealed.push(row.id);
			else failed.push({ id: row.id, error: outcome });
		}
		this.logger.info("[credentials] vault key rotated", {
			keyId,
			resealed: resealed.length,
			failed: failed.length,
		});
		return ok({ keyId, resealed, failed });
	}

	/** Re-seal one row for rotation; returns null on success or an error code. */
	private async resealForRotation(row: CredentialRow, keyId: string): Promise<string | null> {
		if (row.kind === "oauth_bundle" && !this.canExecuteLocally(row)) {
			const applied = await this.dispatchMutate(row, {
				action: "re_seal",
				credential_id: row.id,
				target_key_id: keyId,
			});
			if (applied.ok) return null;
			return "error" in applied.error ? applied.error.error : applied.error.status;
		}
		const resealStatic = (): string | null => {
			let current: CredentialRow | null = row;
			for (let attempt = 0; attempt < ROTATION_CAS_RETRIES && current; attempt++) {
				if (current.deleted !== 0) return null;
				const result = this.resealLocal(current);
				if (result.ok) return null;
				if (result.error !== "generation_conflict") return result.error;
				current = findCredentialById(this.db, row.id);
			}
			return "generation_conflict";
		};
		if (row.kind !== "oauth_bundle") return resealStatic();
		return this.withGate(row.id, async () => {
			const owned = this.ensureOwnedRow(row.id);
			if (!owned.ok) return owned.error;
			const result = this.resealLocal(owned.row);
			return result.ok ? null : result.error;
		});
	}

	/** Prune retired keys no live row references (R-CS13b). */
	pruneKeys(keyId?: string): Result<PruneKeysResult, CredentialOperationError> {
		if (!this.vault) return err({ status: "rejected", error: "vault_unavailable" });
		if (!this.isHub && !this.catchUpComplete()) {
			return err({ status: "transient_error", error: "owner_sync_pending" });
		}
		const ring = this.vault.ring;
		const sealing = this.vault.activeSealingKey();
		let candidates: string[];
		if (keyId !== undefined) {
			if (!ring.keys[keyId]) return ok({ status: "rejected", error: "unknown_key_id" });
			if (sealing?.keyId === keyId) return ok({ status: "rejected", error: "active_sealing_key" });
			candidates = ring.keys[keyId]?.status === "active" ? [keyId] : [];
		} else {
			candidates = listPruneCandidates(ring);
		}
		const count = candidates.reduce(
			(total, candidate) => total + countLiveCredentialsByKeyId(this.db, candidate),
			0,
		);
		if (count > 0) return ok({ status: "rejected", error: "key_in_use", count });
		if (candidates.length === 0) return ok({ status: "pruned", key_ids: [] });
		const pruned = this.vault.prune(candidates, this.fixedWidthNow());
		this.broadcast();
		return ok({ status: "pruned", key_ids: pruned });
	}

	private fixedWidthNow(): string {
		return new Date(this.now()).toISOString();
	}

	// ── Proactive refresh (R-CS21) ─────────────────────────────────────────

	/** Start the 30s proactive sweep. Returns a stop handle. */
	startProactiveRefreshSweep(intervalMs: number = PROACTIVE_REFRESH_INTERVAL_MS): {
		stop: () => void;
	} {
		this.stopProactiveRefreshSweep();
		const timer = setInterval(() => {
			this.runProactiveRefreshSweep().catch((error) => {
				this.logger.warn("[credentials] proactive refresh sweep failed", {
					error: errorMessage(error),
				});
			});
		}, intervalMs);
		(timer as { unref?: () => void }).unref?.();
		this.sweepTimer = timer;
		return { stop: () => this.stopProactiveRefreshSweep() };
	}

	stopProactiveRefreshSweep(): void {
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		this.sweepTimer = null;
	}

	/**
	 * One sweep pass: due `active` bundles owned by this host (or, on the hub,
	 * by stale spokes) within the lead window, skipping `expires_at = NULL` and
	 * rows in backoff. Returns the ids attempted.
	 */
	async runProactiveRefreshSweep(): Promise<string[]> {
		if (this.sweepRunning) return [];
		if (!this.sealingKey()) return [];
		if (!this.isHub && !this.catchUpComplete()) return [];
		this.sweepRunning = true;
		try {
			const nowMs = this.now();
			const due = listDueOAuthBundles(this.db, {
				dueBeforeIso: new Date(nowMs + PROACTIVE_REFRESH_LEAD_MS).toISOString(),
			}).filter((row) => this.canExecuteLocally(row));
			const attempted: string[] = [];
			for (const row of due) {
				const backoff = this.backoff.get(row.id);
				if (backoff && backoff.nextAttemptAt > nowMs) continue;
				attempted.push(row.id);
				const response = await this.handleCredentialRefresh({
					credential_id: row.id,
					observed_generation: Number(row.generation),
					reason: "expired",
				});
				if (response.status !== "refreshed") {
					this.logger.debug("[credentials] proactive refresh did not refresh", {
						credentialId: row.id,
						status: response.status,
					});
				}
			}
			return attempted;
		} finally {
			this.sweepRunning = false;
		}
	}
}

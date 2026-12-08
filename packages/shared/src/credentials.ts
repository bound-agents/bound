/**
 * Replicated credential store shared types, Zod schemas, and timing constants
 * (docs/design/specs/2026-12-07-replicated-credential-store.md).
 *
 * Plaintext secret material only ever exists in a decrypted `CredentialPayload`
 * held in memory; every synced representation is a sealed `CredentialRow`.
 */
import { z } from "zod";

export const CREDENTIAL_KINDS = ["secret", "header_map", "oauth_bundle", "oauth_client"] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

export const CREDENTIAL_SCOPE_TYPES = [
	"mcp",
	"platform",
	"webhook",
	"web_auth",
	"provider",
	"custom",
] as const;
export type CredentialScopeType = (typeof CREDENTIAL_SCOPE_TYPES)[number];

export const CREDENTIAL_STATUSES = ["active", "needs_reauth"] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

export const credentialKindSchema = z.enum(CREDENTIAL_KINDS);
export const credentialScopeTypeSchema = z.enum(CREDENTIAL_SCOPE_TYPES);
export const credentialStatusSchema = z.enum(CREDENTIAL_STATUSES);

/** Fixed-width ISO-8601 UTC timestamp: `YYYY-MM-DDTHH:mm:ss.sssZ` (R-CS3). */
export const FIXED_WIDTH_ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Vault key identifier: `vk_` + 32 lowercase hex characters (R-CS3). */
export const VAULT_KEY_ID_REGEX = /^vk_[0-9a-f]{32}$/;

/** Exact byte length of an active vault key (R-CS3). */
export const VAULT_KEY_BYTES = 32;

// ── Timing constants (RFC §3) ───────────────────────────────────────────────

export const ACCESS_TOKEN_SKEW_MS = 60_000;
export const PROACTIVE_REFRESH_INTERVAL_MS = 30_000;
export const PROACTIVE_REFRESH_LEAD_MS = 300_000;
export const REFRESH_OWNER_FAILOVER_MS = 300_000;
export const CREDENTIAL_REFRESH_TIMEOUT_MS = 30_000;
export const CREDENTIAL_MUTATE_TIMEOUT_MS = 30_000;
export const VAULT_KEY_SYNC_TIMEOUT_MS = 10_000;
export const UNAUTHORIZED_REFRESH_COOLDOWN_MS = 60_000;

// ── Synced row ──────────────────────────────────────────────────────────────

/**
 * `credentials` row (synced, `credential-generation` reducer, R-CS27). Carries
 * ciphertext only; `ciphertext`, `nonce`, and `key_id` are `""` on tombstones.
 */
export interface CredentialRow {
	id: string;
	kind: CredentialKind;
	scope_type: CredentialScopeType;
	scope_id: string;
	ciphertext: string;
	nonce: string;
	key_id: string;
	generation: number;
	updated_by: string;
	refresh_owner: string | null;
	expires_at: string | null;
	status: CredentialStatus;
	last_refreshed_at: string | null;
	last_error: string | null;
	created_at: string;
	modified_at: string;
	deleted: number;
}

export const credentialRowSchema = z.strictObject({
	id: z.string().min(1),
	kind: credentialKindSchema,
	scope_type: credentialScopeTypeSchema,
	scope_id: z.string(),
	ciphertext: z.string(),
	nonce: z.string(),
	key_id: z.string(),
	generation: z.number().int().min(1),
	updated_by: z.string().min(1),
	refresh_owner: z.string().nullable(),
	expires_at: z.string().nullable(),
	status: credentialStatusSchema,
	last_refreshed_at: z.string().nullable(),
	last_error: z.string().nullable(),
	created_at: z.string(),
	modified_at: z.string(),
	deleted: z.number().int().min(0).max(1),
});

/** Non-secret metadata projection returned by every operator surface (R-CS6). */
export type CredentialMetadata = Omit<CredentialRow, "ciphertext" | "nonce" | "deleted">;

export const CREDENTIAL_METADATA_COLUMNS = [
	"id",
	"kind",
	"scope_type",
	"scope_id",
	"key_id",
	"generation",
	"updated_by",
	"refresh_owner",
	"expires_at",
	"status",
	"last_refreshed_at",
	"last_error",
	"created_at",
	"modified_at",
] as const satisfies readonly (keyof CredentialMetadata)[];

// ── Encrypted payloads (plaintext before sealing, RFC §4.2) ─────────────────

export const secretPayloadSchema = z.strictObject({
	kind: z.literal("secret"),
	value: z.string(),
});

export const headerMapPayloadSchema = z.strictObject({
	kind: z.literal("header_map"),
	headers: z.record(z.string(), z.string()),
});

export const oauthClientPayloadSchema = z.strictObject({
	kind: z.literal("oauth_client"),
	client_id: z.string().min(1),
	client_secret: z.string().optional(),
	issuer: z.string().optional(),
	metadata: z.record(z.string(), z.unknown()).optional(),
});

export const oauthBundlePayloadSchema = z.strictObject({
	kind: z.literal("oauth_bundle"),
	access_token: z.string(),
	refresh_token: z.string().optional(),
	scopes: z.string(),
	access_token_expires_at: z.number().int().nonnegative().optional(),
	token_endpoint: z.string().min(1),
	issuer: z.string().optional(),
	client_id: z.string().optional(),
	client_secret_ref: z.string().optional(),
	resource: z.string().optional(),
});

export const credentialPayloadSchema = z.discriminatedUnion("kind", [
	secretPayloadSchema,
	headerMapPayloadSchema,
	oauthClientPayloadSchema,
	oauthBundlePayloadSchema,
]);

export type CredentialPayload = z.infer<typeof credentialPayloadSchema>;
export type OAuthBundlePayload = z.infer<typeof oauthBundlePayloadSchema>;

// ── Vault key ring (`<data_dir>/vault.key`, R-CS3) ──────────────────────────

export const activeVaultKeyEntrySchema = z.strictObject({
	status: z.literal("active"),
	/** base64 of exactly 32 random bytes. */
	key: z.string().refine((value) => isBase64OfLength(value, VAULT_KEY_BYTES), {
		message: "key must be base64 of exactly 32 bytes",
	}),
	created_at: z.string().regex(FIXED_WIDTH_ISO_REGEX),
});

export const prunedVaultKeyEntrySchema = z.strictObject({
	status: z.literal("pruned"),
	created_at: z.string().regex(FIXED_WIDTH_ISO_REGEX),
	pruned_at: z.string().regex(FIXED_WIDTH_ISO_REGEX),
});

export const vaultKeyEntrySchema = z.discriminatedUnion("status", [
	activeVaultKeyEntrySchema,
	prunedVaultKeyEntrySchema,
]);

export type VaultKeyEntry = z.infer<typeof vaultKeyEntrySchema>;

export const vaultKeyRingSchema = z.strictObject({
	keys: z.record(z.string().regex(VAULT_KEY_ID_REGEX), vaultKeyEntrySchema),
});

export interface VaultKeyRing {
	keys: Record<string, VaultKeyEntry>;
}

const BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** True when `value` is canonical base64 decoding to exactly `byteLength` bytes. */
export function isBase64OfLength(value: string, byteLength: number): boolean {
	if (typeof value !== "string" || !BASE64_REGEX.test(value)) return false;
	const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return (value.length / 4) * 3 - padding === byteLength;
}

// ── Relay payloads (RFC §4.3) ───────────────────────────────────────────────

export const credentialRefreshPayloadSchema = z.strictObject({
	credential_id: z.string().min(1),
	observed_generation: z.number().int().min(1),
	reason: z.enum(["expired", "unauthorized"]),
});
export type CredentialRefreshPayload = z.infer<typeof credentialRefreshPayloadSchema>;

export const credentialRefreshResponseSchema = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("refreshed"), row: credentialRowSchema }),
	z.strictObject({
		status: z.literal("needs_reauth"),
		error: z.string(),
		generation: z.number().int().min(1),
	}),
	z.strictObject({ status: z.literal("transient_error"), error: z.string() }),
	z.strictObject({ status: z.literal("not_owner"), current_owner: z.string().nullable() }),
]);
export type CredentialRefreshResponse = z.infer<typeof credentialRefreshResponseSchema>;

export const credentialMutatePayloadSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("re_seal"),
		credential_id: z.string().min(1),
		target_key_id: z.string().regex(VAULT_KEY_ID_REGEX),
	}),
	z.strictObject({
		action: z.literal("set_owner"),
		credential_id: z.string().min(1),
		target_site_id: z.string().min(1),
	}),
	z.strictObject({ action: z.literal("delete"), credential_id: z.string().min(1) }),
	z.strictObject({
		action: z.literal("update_bundle"),
		credential_id: z.string().min(1),
		sealed_payload: z.string().min(1),
		nonce: z.string().min(1),
		key_id: z.string().regex(VAULT_KEY_ID_REGEX),
	}),
]);
export type CredentialMutatePayload = z.infer<typeof credentialMutatePayloadSchema>;

export const credentialMutateResponseSchema = z.discriminatedUnion("status", [
	z.strictObject({ status: z.literal("applied"), row: credentialRowSchema }),
	z.strictObject({ status: z.literal("not_owner"), current_owner: z.string().nullable() }),
	z.strictObject({ status: z.literal("transient_error"), error: z.string() }),
	z.strictObject({ status: z.literal("rejected"), error: z.string() }),
]);
export type CredentialMutateResponse = z.infer<typeof credentialMutateResponseSchema>;

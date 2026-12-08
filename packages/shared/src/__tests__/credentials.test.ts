import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	ACCESS_TOKEN_SKEW_MS,
	CREDENTIAL_MUTATE_TIMEOUT_MS,
	CREDENTIAL_REFRESH_TIMEOUT_MS,
	credentialMutatePayloadSchema,
	credentialMutateResponseSchema,
	credentialPayloadSchema,
	credentialRefreshPayloadSchema,
	credentialRefreshResponseSchema,
	isBase64OfLength,
	PROACTIVE_REFRESH_INTERVAL_MS,
	PROACTIVE_REFRESH_LEAD_MS,
	REFRESH_OWNER_FAILOVER_MS,
	RELAY_KIND_REGISTRY,
	RELAY_REQUEST_KINDS,
	TABLE_REDUCER_MAP,
	UNAUTHORIZED_REFRESH_COOLDOWN_MS,
	VAULT_KEY_ID_REGEX,
	VAULT_KEY_SYNC_TIMEOUT_MS,
	vaultKeyRingSchema,
} from "../index";

const row = {
	id: "mcp:x:oauth",
	kind: "oauth_bundle",
	scope_type: "mcp",
	scope_id: "x",
	ciphertext: "Y3Q=",
	nonce: "bm9uY2U=",
	key_id: `vk_${"0".repeat(32)}`,
	generation: 2,
	updated_by: "site",
	refresh_owner: "site",
	expires_at: null,
	status: "active",
	last_refreshed_at: null,
	last_error: null,
	created_at: "2026-12-01T00:00:00.000Z",
	modified_at: "2026-12-01T00:00:00.000Z",
	deleted: 0,
};

describe("credential store shared contract (#493)", () => {
	it("pins the RFC timing constants", () => {
		expect([
			ACCESS_TOKEN_SKEW_MS,
			PROACTIVE_REFRESH_INTERVAL_MS,
			PROACTIVE_REFRESH_LEAD_MS,
			REFRESH_OWNER_FAILOVER_MS,
			CREDENTIAL_REFRESH_TIMEOUT_MS,
			CREDENTIAL_MUTATE_TIMEOUT_MS,
			VAULT_KEY_SYNC_TIMEOUT_MS,
			UNAUTHORIZED_REFRESH_COOLDOWN_MS,
		]).toEqual([60000, 30000, 300000, 300000, 30000, 30000, 10000, 60000]);
	});

	it("registers the credentials table and request relay kinds", () => {
		expect(TABLE_REDUCER_MAP.credentials).toBe("credential-generation");
		expect(RELAY_KIND_REGISTRY.credential_refresh.dispatch).toBe("async");
		expect(RELAY_KIND_REGISTRY.credential_mutate.dispatch).toBe("async");
		expect(RELAY_REQUEST_KINDS).toContain("credential_refresh");
		expect(RELAY_REQUEST_KINDS).toContain("credential_mutate");
	});

	it("validates key ids and 32-byte base64 key material", () => {
		expect(VAULT_KEY_ID_REGEX.test(`vk_${"f".repeat(32)}`)).toBe(true);
		expect(VAULT_KEY_ID_REGEX.test(`vk_${"f".repeat(31)}`)).toBe(false);
		expect(isBase64OfLength(randomBytes(32).toString("base64"), 32)).toBe(true);
		expect(isBase64OfLength(randomBytes(31).toString("base64"), 32)).toBe(false);
		expect(
			vaultKeyRingSchema.safeParse({
				keys: {
					[`vk_${"f".repeat(32)}`]: {
						status: "active",
						key: "AAAA",
						created_at: "2026-12-01T00:00:00.000Z",
					},
				},
			}).success,
		).toBe(false);
	});

	it("payload schemas are strict discriminated unions", () => {
		expect(credentialPayloadSchema.safeParse({ kind: "secret", value: "x" }).success).toBe(true);
		expect(
			credentialPayloadSchema.safeParse({ kind: "secret", value: "x", extra: 1 }).success,
		).toBe(false);
		expect(
			credentialPayloadSchema.safeParse({
				kind: "oauth_bundle",
				access_token: "a",
				scopes: "",
				token_endpoint: "https://t",
			}).success,
		).toBe(true);
		expect(
			credentialPayloadSchema.safeParse({ kind: "header_map", headers: { a: 1 } }).success,
		).toBe(false);
	});

	it("relay request/response schemas accept the RFC shapes", () => {
		expect(
			credentialRefreshPayloadSchema.safeParse({
				credential_id: "c",
				observed_generation: 1,
				reason: "expired",
			}).success,
		).toBe(true);
		expect(
			credentialRefreshPayloadSchema.safeParse({
				credential_id: "c",
				observed_generation: 0,
				reason: "expired",
			}).success,
		).toBe(false);
		expect(credentialRefreshResponseSchema.safeParse({ status: "refreshed", row }).success).toBe(
			true,
		);
		expect(
			credentialRefreshResponseSchema.safeParse({ status: "not_owner", current_owner: null })
				.success,
		).toBe(true);
		expect(
			credentialRefreshResponseSchema.safeParse({
				status: "refreshed",
				row: { ...row, access_token: "leak" },
			}).success,
		).toBe(false);
		expect(
			credentialMutatePayloadSchema.safeParse({
				action: "update_bundle",
				credential_id: "c",
				sealed_payload: "x",
				nonce: "n",
				key_id: `vk_${"0".repeat(32)}`,
			}).success,
		).toBe(true);
		expect(
			credentialMutatePayloadSchema.safeParse({
				action: "re_seal",
				credential_id: "c",
				target_key_id: "bad",
			}).success,
		).toBe(false);
		expect(
			credentialMutateResponseSchema.safeParse({ status: "rejected", error: "key_in_use" }).success,
		).toBe(true);
		expect(credentialMutateResponseSchema.safeParse({ status: "applied", row }).success).toBe(true);
	});
});

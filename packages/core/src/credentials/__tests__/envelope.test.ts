import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import type { CredentialPayload } from "@bound/shared";
import {
	credentialAad,
	mutateTransitAad,
	openCredentialPayload,
	openMutateTransitPayload,
	projectExpiresAt,
	type SealedCredentialRowLike,
	sealCredentialPayload,
	sealMutateTransitPayload,
} from "../envelope";

const keyId = `vk_${"1".repeat(32)}`;
const otherKeyId = `vk_${"2".repeat(32)}`;
const key = new Uint8Array(randomBytes(32));
const resolver = (id: string) => (id === keyId ? key : null);

const payloads: CredentialPayload[] = [
	{ kind: "secret", value: "s3cr3t" },
	{ kind: "header_map", headers: { Authorization: "Bearer abc", "X-Api-Key": "k" } },
	{ kind: "oauth_client", client_id: "cid", client_secret: "csec", issuer: "https://as.example" },
	{
		kind: "oauth_bundle",
		access_token: "at",
		refresh_token: "rt",
		scopes: "read write",
		access_token_expires_at: Date.parse("2026-12-08T00:00:00.000Z"),
		token_endpoint: "https://as.example/token",
	},
];

function sealedRow(payload: CredentialPayload, generation = 3): SealedCredentialRowLike {
	const identity = {
		id: `cred:${payload.kind}`,
		kind: payload.kind,
		scope_type: "mcp" as const,
		scope_id: "sentry",
		generation,
	};
	return { ...identity, ...sealCredentialPayload(identity, payload, { keyId, key }), deleted: 0 };
}

describe("credential envelope (R-CS2)", () => {
	it("builds the exact AAD byte string", () => {
		const aad = credentialAad(
			{ id: "mcp:x:headers", kind: "header_map", scope_type: "mcp", scope_id: "x", generation: 12 },
			keyId,
		);
		expect(new TextDecoder().decode(aad)).toBe(
			`bound-cred-v1\0mcp:x:headers\0header_map\0mcp\0x\0${keyId}\0012`.replace("\x012", "\x0012"),
		);
		expect(new TextDecoder().decode(mutateTransitAad("id1", keyId))).toBe(
			`bound-cred-mutate-v1\x00id1\x00${keyId}`,
		);
	});

	for (const payload of payloads) {
		it(`round-trips a ${payload.kind} payload with a fresh 24-byte nonce`, () => {
			const a = sealedRow(payload);
			const b = sealedRow(payload);
			expect(Buffer.from(a.nonce, "base64").length).toBe(24);
			expect(a.nonce).not.toBe(b.nonce);
			expect(a.ciphertext).not.toContain("s3cr3t");
			const opened = openCredentialPayload(a, resolver);
			expect(opened.ok && opened.value).toEqual(payload);
		});
	}

	const tamper: Array<[string, (row: SealedCredentialRowLike) => SealedCredentialRowLike]> = [
		[
			"ciphertext",
			(r) => {
				const bytes = Buffer.from(r.ciphertext, "base64");
				bytes[0] ^= 1;
				return { ...r, ciphertext: bytes.toString("base64") };
			},
		],
		[
			"nonce",
			(r) => {
				const bytes = Buffer.from(r.nonce, "base64");
				bytes[0] ^= 1;
				return { ...r, nonce: bytes.toString("base64") };
			},
		],
		["id", (r) => ({ ...r, id: `${r.id}x` })],
		["kind", (r) => ({ ...r, kind: "oauth_client" })],
		["scope_type", (r) => ({ ...r, scope_type: "custom" })],
		["scope_id", (r) => ({ ...r, scope_id: "other" })],
		["generation", (r) => ({ ...r, generation: r.generation + 1 })],
	];
	for (const [field, mutate] of tamper) {
		it(`fails closed when ${field} is mutated`, () => {
			const opened = openCredentialPayload(mutate(sealedRow(payloads[0])), resolver);
			expect(opened.ok).toBe(false);
			if (!opened.ok) expect(["decryption_failed", "invalid_payload"]).toContain(opened.error);
		});
	}

	it("fails closed when key_id is relabeled, even when that key resolves", () => {
		const row = { ...sealedRow(payloads[0]), key_id: otherKeyId };
		const opened = openCredentialPayload(row, () => key);
		expect(opened).toEqual({ ok: false, error: "decryption_failed" });
	});

	it("returns vault_key_unavailable when the key is absent or pruned (R-CS23)", () => {
		expect(openCredentialPayload(sealedRow(payloads[0]), () => null)).toEqual({
			ok: false,
			error: "vault_key_unavailable",
		});
	});

	it("tombstones are exempt and never decrypt (R-CS12)", () => {
		const row = { ...sealedRow(payloads[0]), ciphertext: "", nonce: "", key_id: "", deleted: 1 };
		expect(openCredentialPayload(row, resolver)).toEqual({ ok: false, error: "tombstone" });
	});

	it("rejects a payload whose kind does not match the row kind", () => {
		expect(() =>
			sealCredentialPayload(
				{ id: "x", kind: "secret", scope_type: "custom", scope_id: "x", generation: 1 },
				payloads[1],
				{ keyId, key },
			),
		).toThrow(/does not match/);
	});

	it("projects expires_at from access_token_expires_at (R-CS7)", () => {
		expect(projectExpiresAt(payloads[3])).toBe("2026-12-08T00:00:00.000Z");
		expect(projectExpiresAt(payloads[0])).toBeNull();
	});
});

describe("credential_mutate transit sealing (R-CS11)", () => {
	it("round-trips and binds the credential id and key_id", () => {
		const transit = sealMutateTransitPayload("mcp:x:oauth", payloads[3], { keyId, key });
		const opened = openMutateTransitPayload("mcp:x:oauth", transit, resolver);
		expect(opened.ok && opened.value).toEqual(payloads[3]);
		expect(openMutateTransitPayload("mcp:y:oauth", transit, resolver)).toEqual({
			ok: false,
			error: "decryption_failed",
		});
		expect(
			openMutateTransitPayload("mcp:x:oauth", { ...transit, key_id: otherKeyId }, () => key),
		).toEqual({
			ok: false,
			error: "decryption_failed",
		});
		expect(openMutateTransitPayload("mcp:x:oauth", transit, () => null)).toEqual({
			ok: false,
			error: "vault_key_unavailable",
		});
	});

	it("is not interchangeable with the row envelope", () => {
		const transit = sealMutateTransitPayload("cred:secret", payloads[0], { keyId, key });
		const row: SealedCredentialRowLike = {
			id: "cred:secret",
			kind: "secret",
			scope_type: "mcp",
			scope_id: "sentry",
			generation: 1,
			ciphertext: transit.sealed_payload,
			nonce: transit.nonce,
			key_id: keyId,
			deleted: 0,
		};
		expect(openCredentialPayload(row, resolver).ok).toBe(false);
	});
});

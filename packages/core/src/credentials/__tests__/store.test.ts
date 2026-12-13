import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { type CredentialRow, TypedEventEmitter } from "@bound/shared";
import { setChangelogEventBus } from "../../change-log";
import {
	countLiveCredentials,
	countLiveCredentialsByKeyId,
	findCredentialById,
	listAllCredentialsForKeyRotation,
	listCredentialsMetadata,
	listDueOAuthBundles,
	listLiveCredentials,
} from "../../repositories/credentials";
import { applySchema } from "../../schema";
import { openCredentialPayload, sealCredentialPayload } from "../envelope";
import {
	applyCredentialRowGenerationMonotonic,
	compareCredentialVersion,
	credentialVersionKey,
	deleteCredentialRow,
	putStaticCredential,
	reSealCredentialRowWithCas,
} from "../store";

const SITE = "site-a";
const keyA = { keyId: `vk_${"a".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const keyB = { keyId: `vk_${"b".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const resolve = (id: string) =>
	id === keyA.keyId ? keyA.key : id === keyB.keyId ? keyB.key : null;

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

function changeLogCount(): number {
	return (
		db.query("SELECT COUNT(*) AS c FROM change_log WHERE table_name = 'credentials'").get() as {
			c: number;
		}
	).c;
}

function put(id = "custom:token", value = "v1") {
	return putStaticCredential(
		db,
		SITE,
		{
			id,
			kind: "secret",
			scope_type: "custom",
			scope_id: "token",
			payload: { kind: "secret", value },
		},
		keyA,
	);
}

describe("compareCredentialVersion (R-CS27)", () => {
	it("orders by generation, then modified_at, then updated_by", () => {
		const base = { generation: 2, modified_at: "2026-12-01T00:00:00.000Z", updated_by: "b" };
		expect(
			compareCredentialVersion(
				{ ...base, generation: 3, modified_at: "2000-01-01T00:00:00.000Z" },
				base,
			),
		).toBe(1);
		expect(
			compareCredentialVersion(
				{ ...base, generation: 1, modified_at: "2099-01-01T00:00:00.000Z" },
				base,
			),
		).toBe(-1);
		expect(
			compareCredentialVersion({ ...base, modified_at: "2026-12-02T00:00:00.000Z" }, base),
		).toBe(1);
		expect(compareCredentialVersion({ ...base, updated_by: "a" }, base)).toBe(-1);
		expect(compareCredentialVersion(base, { ...base })).toBe(0);
	});

	it("the version key sorts identically, including multi-digit generations", () => {
		const a = { generation: 9, modified_at: "2026-12-09T00:00:00.000Z", updated_by: "z" };
		const b = { generation: 10, modified_at: "2026-01-01T00:00:00.000Z", updated_by: "a" };
		expect(credentialVersionKey(a) < credentialVersionKey(b)).toBe(true);
		expect(compareCredentialVersion(a, b)).toBe(-1);
	});
});

describe("putStaticCredential / deleteCredentialRow (R-CS11, R-CS12)", () => {
	it("creates at generation 1 through the outbox with ciphertext only", () => {
		// The marker contains characters that cannot occur in a base64 envelope.
		const value = "synthetic:outbox-secret";
		const result = put("custom:token", value);
		expect(result.ok).toBe(true);
		const row = findCredentialById(db, "custom:token") as CredentialRow;
		expect(row.generation).toBe(1);
		expect(row.updated_by).toBe(SITE);
		expect(row.key_id).toBe(keyA.keyId);
		expect(changeLogCount()).toBe(1);
		const logged = db
			.query("SELECT row_data FROM change_log WHERE table_name='credentials'")
			.get() as {
			row_data: string;
		};
		expect(logged.row_data).not.toContain(value);
		const outboxRow: CredentialRow = JSON.parse(logged.row_data);
		expect(outboxRow).toEqual(row);
		const opened = openCredentialPayload(outboxRow, resolve);
		expect(opened.ok && opened.value).toEqual({ kind: "secret", value });
	});

	it("updates advance generation; delete zeroes and increments; re-create writes tombstone+1", () => {
		put();
		put("custom:token", "v2");
		expect(findCredentialById(db, "custom:token")?.generation).toBe(2);
		const deleted = deleteCredentialRow(db, SITE, "custom:token");
		expect(deleted.ok && deleted.value).toMatchObject({
			generation: 3,
			deleted: 1,
			ciphertext: "",
			nonce: "",
			key_id: "",
		});
		expect(deleteCredentialRow(db, SITE, "custom:token").ok).toBe(true); // idempotent
		expect(findCredentialById(db, "custom:token")?.generation).toBe(3);
		put("custom:token", "v3");
		const row = findCredentialById(db, "custom:token") as CredentialRow;
		expect(row.generation).toBe(4);
		expect(row.deleted).toBe(0);
		expect(changeLogCount()).toBe(4);
	});

	it("rejects oauth_bundle, kind mismatch, scope change, and a missing sealing key", () => {
		expect(
			putStaticCredential(
				db,
				SITE,
				{
					id: "x",
					kind: "oauth_bundle" as any,
					scope_type: "mcp",
					scope_id: "x",
					payload: { kind: "secret", value: "" },
				},
				keyA,
			),
		).toEqual({ ok: false, error: "unsupported_kind" });
		put();
		expect(
			putStaticCredential(
				db,
				SITE,
				{
					id: "custom:token",
					kind: "header_map",
					scope_type: "custom",
					scope_id: "token",
					payload: { kind: "header_map", headers: {} },
				},
				keyA,
			),
		).toEqual({ ok: false, error: "kind_mismatch" });
		expect(
			putStaticCredential(
				db,
				SITE,
				{
					id: "custom:token",
					kind: "secret",
					scope_type: "custom",
					scope_id: "other",
					payload: { kind: "secret", value: "x" },
				},
				keyA,
			),
		).toEqual({ ok: false, error: "scope_mismatch" });
		expect(put("y").ok).toBe(true);
		expect(
			putStaticCredential(
				db,
				SITE,
				{
					id: "z",
					kind: "secret",
					scope_type: "custom",
					scope_id: "z",
					payload: { kind: "secret", value: "x" },
				},
				null,
			),
		).toEqual({ ok: false, error: "no_sealing_key" });
		expect(deleteCredentialRow(db, SITE, "missing")).toEqual({ ok: false, error: "not_found" });
	});
});

describe("reSealCredentialRowWithCas (R-CS13)", () => {
	it("re-seals under the new key at generation + 1 and fences a stale expected generation", () => {
		put();
		const stale = reSealCredentialRowWithCas(db, SITE, "custom:token", 7, keyB, resolve);
		expect(stale.status).toBe("generation_conflict");
		const result = reSealCredentialRowWithCas(db, SITE, "custom:token", 1, keyB, resolve, {
			columns: { refresh_owner: "site-b" },
		});
		expect(result.status).toBe("resealed");
		if (result.status !== "resealed") return;
		expect(result.row.generation).toBe(2);
		expect(result.row.key_id).toBe(keyB.keyId);
		expect(result.row.refresh_owner).toBe("site-b");
		const opened = openCredentialPayload(result.row, resolve);
		expect(opened.ok && opened.value).toEqual({ kind: "secret", value: "v1" });
		expect(countLiveCredentialsByKeyId(db, keyA.keyId)).toBe(0);
		expect(countLiveCredentialsByKeyId(db, keyB.keyId)).toBe(1);
	});

	it("reports vault_key_unavailable and tombstone/not_found states", () => {
		put();
		expect(reSealCredentialRowWithCas(db, SITE, "custom:token", 1, keyB, () => null)).toEqual({
			status: "open_failed",
			error: "vault_key_unavailable",
		});
		expect(reSealCredentialRowWithCas(db, SITE, "nope", 1, keyB, resolve)).toEqual({
			status: "not_found",
		});
		deleteCredentialRow(db, SITE, "custom:token");
		expect(reSealCredentialRowWithCas(db, SITE, "custom:token", 2, keyB, resolve)).toEqual({
			status: "tombstone",
		});
	});
});

describe("applyCredentialRowGenerationMonotonic (R-CS19)", () => {
	function ownerRow(generation: number, modified_at: string, updated_by = "owner"): CredentialRow {
		const identity = {
			id: "mcp:x:oauth",
			kind: "oauth_bundle" as const,
			scope_type: "mcp" as const,
			scope_id: "x",
			generation,
		};
		return {
			...identity,
			...sealCredentialPayload(
				identity,
				{
					kind: "oauth_bundle",
					access_token: `at${generation}`,
					scopes: "",
					token_endpoint: "https://as/token",
				},
				keyA,
			),
			updated_by,
			refresh_owner: "owner",
			expires_at: null,
			status: "active",
			last_refreshed_at: null,
			last_error: null,
			created_at: "2026-12-01T00:00:00.000Z",
			modified_at,
			deleted: 0,
		};
	}

	it("applies only strictly newer rows, writes no change_log, and emits changelog:written", () => {
		const bus = new TypedEventEmitter();
		const events: string[] = [];
		bus.on("changelog:written", (e) => events.push(e.tableName));
		expect(
			applyCredentialRowGenerationMonotonic(db, ownerRow(2, "2026-12-02T00:00:00.000Z"), {
				eventBus: bus,
			}).applied,
		).toBe(true);
		expect(
			applyCredentialRowGenerationMonotonic(db, ownerRow(1, "2099-01-01T00:00:00.000Z"), {
				eventBus: bus,
			}).applied,
		).toBe(false);
		expect(
			applyCredentialRowGenerationMonotonic(db, ownerRow(2, "2026-12-02T00:00:00.000Z"), {
				eventBus: bus,
			}).applied,
		).toBe(false);
		expect(
			applyCredentialRowGenerationMonotonic(db, ownerRow(3, "2000-01-01T00:00:00.000Z"), {
				eventBus: bus,
			}).applied,
		).toBe(true);
		expect(findCredentialById(db, "mcp:x:oauth")?.generation).toBe(3);
		expect(changeLogCount()).toBe(0);
		expect(events).toEqual(["credentials", "credentials"]);
	});

	it("repository finders project metadata only and honor due/owner filters", () => {
		setChangelogEventBus(null);
		put();
		applyCredentialRowGenerationMonotonic(db, {
			...ownerRow(1, "2026-12-02T00:00:00.000Z"),
			expires_at: "2026-12-07T00:04:00.000Z",
		});
		const meta = listCredentialsMetadata(db);
		expect(meta.map((m) => m.id)).toEqual(["custom:token", "mcp:x:oauth"]);
		expect(Object.keys(meta[0])).not.toContain("ciphertext");
		expect(Object.keys(meta[0])).not.toContain("nonce");
		expect(listCredentialsMetadata(db, { scopeType: "mcp" }).map((m) => m.id)).toEqual([
			"mcp:x:oauth",
		]);
		expect(listLiveCredentials(db)).toHaveLength(2);
		expect(countLiveCredentials(db)).toBe(2);
		expect(
			listDueOAuthBundles(db, { dueBeforeIso: "2026-12-07T00:05:00.000Z" }).map((r) => r.id),
		).toEqual(["mcp:x:oauth"]);
		expect(listDueOAuthBundles(db, { dueBeforeIso: "2026-12-07T00:03:00.000Z" })).toEqual([]);
		expect(
			listDueOAuthBundles(db, {
				dueBeforeIso: "2027-01-01T00:00:00.000Z",
				ownerSiteIds: ["other"],
			}),
		).toEqual([]);
		expect(
			listDueOAuthBundles(db, { dueBeforeIso: "2027-01-01T00:00:00.000Z", ownerSiteIds: [] }),
		).toEqual([]);
		expect(listAllCredentialsForKeyRotation(db, keyA.keyId)).toEqual([]);
		expect(listAllCredentialsForKeyRotation(db)).toHaveLength(2);
		deleteCredentialRow(db, SITE, "custom:token");
		expect(countLiveCredentials(db)).toBe(1);
		expect(findCredentialById(db, "custom:token")?.deleted).toBe(1);
	});
});

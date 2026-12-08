import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialService } from "@bound/agent";
import {
	applySchema,
	emptyVaultKeyRing,
	findCredentialById,
	mintVaultKey,
	VaultKeyRingManager,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { Hono } from "hono";
import { createCredentialsRoutes } from "../credentials";

const SITE = "hub-site";
const OTHER = "other-site";
const logger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const SECRET = "s3cr3t-value-never-returned";

let tmp: string;
let db: Database;
let vault: VaultKeyRingManager;
let service: CredentialService;
let app: Hono;

function upsertHost(siteId: string, capable = 1): void {
	db.run(
		`INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, credentials_capable)
		 VALUES (?, ?, '1.0.0', ?, 0, ?)`,
		[siteId, siteId, new Date().toISOString(), capable],
	);
}

function request(path: string, method = "GET", body?: unknown): Promise<Response> {
	return Promise.resolve(
		app.request(`/api/credentials${path}`, {
			method,
			...(body !== undefined && {
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		}),
	);
}

function putSecret(id = "custom:a", value = SECRET) {
	return request(`/${encodeURIComponent(id)}`, "PUT", {
		kind: "secret",
		scope_type: "custom",
		scope_id: "a",
		payload: { kind: "secret", value },
	});
}

function putBundle(id = "custom:oauth") {
	return request(`/${encodeURIComponent(id)}`, "PUT", {
		kind: "oauth_bundle",
		scope_type: "custom",
		scope_id: "oauth",
		payload: {
			kind: "oauth_bundle",
			access_token: SECRET,
			refresh_token: `${SECRET}-refresh`,
			scopes: "read",
			token_endpoint: "https://auth.example.com/token",
		},
	});
}

function mount(svc: CredentialService | null): Hono {
	return new Hono().route("/api/credentials", createCredentialsRoutes(db, svc));
}

describe("/api/credentials routes", () => {
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "cred-routes-"));
		db = new Database(":memory:");
		applySchema(db);
		upsertHost(SITE);
		vault = new VaultKeyRingManager(join(tmp, "vault.key"), mintVaultKey(emptyVaultKeyRing()).ring);
		service = new CredentialService({
			db,
			siteId: SITE,
			logger,
			vaultKeyRing: vault,
			isHub: true,
			hubSiteId: () => SITE,
		});
		app = mount(service);
	});

	afterEach(() => {
		db.close();
		cleanupTmpDirSync(tmp);
	});

	it("creates (201), updates (200), and lists metadata with zero plaintext", async () => {
		const created = await putSecret();
		expect(created.status).toBe(201);
		const createdBody = await created.json();
		expect(createdBody).toMatchObject({ id: "custom:a", kind: "secret", generation: 1 });
		expect(createdBody).not.toHaveProperty("ciphertext");
		expect(createdBody).not.toHaveProperty("nonce");

		const updated = await putSecret("custom:a", "rotated-value");
		expect(updated.status).toBe(200);
		expect((await updated.json()).generation).toBe(2);

		const list = await request("");
		expect(list.status).toBe(200);
		const text = await list.text();
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain("rotated-value");
		const body = JSON.parse(text);
		expect(body.vault_ready).toBe(true);
		expect(body.active_key_id).toBe(vault.activeSealingKey()?.keyId);
		expect(body.credentials).toHaveLength(1);
		expect(body.credentials[0]).not.toHaveProperty("ciphertext");
		expect(body.credentials[0]).not.toHaveProperty("nonce");
		expect(text).not.toContain(findCredentialById(db, "custom:a")?.ciphertext ?? "<none>");
	});

	it("filters by scope_type and rejects unknown scope types", async () => {
		await putSecret();
		expect((await (await request("?scope_type=mcp")).json()).credentials).toHaveLength(0);
		expect((await (await request("?scope_type=custom")).json()).credentials).toHaveLength(1);
		expect((await request("?scope_type=bogus")).status).toBe(400);
	});

	it("rejects invalid bodies without echoing secret values", async () => {
		const mismatch = await request("/custom%3Ab", "PUT", {
			kind: "header_map",
			scope_type: "custom",
			scope_id: "b",
			payload: { kind: "secret", value: SECRET },
		});
		expect(mismatch.status).toBe(400);
		expect(await mismatch.text()).not.toContain(SECRET);

		const invalid = await request("/custom%3Ab", "PUT", {
			kind: "secret",
			scope_type: "custom",
			scope_id: "b",
			payload: { kind: "secret", value: 42, extra: SECRET },
		});
		expect(invalid.status).toBe(400);
		expect(await invalid.text()).not.toContain(SECRET);

		const notJson = await app.request("/api/credentials/x", { method: "PUT", body: "{" });
		expect(notJson.status).toBe(400);
	});

	it("deletes a credential and 404s an unknown id", async () => {
		await putSecret();
		const deleted = await request("/custom%3Aa", "DELETE");
		expect(deleted.status).toBe(200);
		expect(await deleted.json()).toMatchObject({ deleted: true });
		expect(findCredentialById(db, "custom:a")).toMatchObject({ deleted: 1, ciphertext: "" });
		expect((await request("/missing", "DELETE")).status).toBe(404);
	});

	it("reassigns refresh_owner to an online credentials-capable host", async () => {
		upsertHost(OTHER);
		expect((await putBundle()).status).toBe(201);
		const moved = await request("/custom%3Aoauth/owner", "POST", { target_site_id: OTHER });
		expect(moved.status).toBe(200);
		expect((await moved.json()).refresh_owner).toBe(OTHER);

		upsertHost("incapable", 0);
		const rejected = await request("/custom%3Aoauth/owner", "POST", {
			target_site_id: "incapable",
		});
		expect(rejected.status).toBe(400);
		expect(await rejected.json()).toMatchObject({
			status: "rejected",
			error: "target_unavailable",
		});
		expect((await request("/custom%3Aoauth/owner", "POST", {})).status).toBe(400);
	});

	it("rotates the key, re-seals live rows, and prunes the retired key", async () => {
		await putSecret();
		const before = vault.activeSealingKey()?.keyId;
		const rotated = await request("/rotate-key", "POST");
		expect(rotated.status).toBe(200);
		const rotateBody = await rotated.json();
		expect(rotateBody.key_id).not.toBe(before);
		expect(rotateBody.re_sealed).toEqual(["custom:a"]);
		expect(rotateBody.failed).toEqual([]);
		expect(JSON.stringify(rotateBody)).not.toContain(SECRET);

		const pruned = await request("/prune-keys", "POST");
		expect(pruned.status).toBe(200);
		expect(await pruned.json()).toEqual({ pruned_key_ids: [before] });
	});

	it("answers 409 key_in_use when a live row still references the key", async () => {
		await putSecret();
		const sealedUnder = vault.activeSealingKey()?.keyId as string;
		vault.rotate();
		const pruned = await request("/prune-keys", "POST", { key_id: sealedUnder });
		expect(pruned.status).toBe(409);
		expect(await pruned.json()).toEqual({ status: "rejected", error: "key_in_use", count: 1 });
		expect((await request("/prune-keys", "POST", { key_id: 7 })).status).toBe(400);
	});

	it("reports owner_sync_pending as 503 on a spoke that has not caught up", async () => {
		const spoke = new CredentialService({
			db,
			siteId: OTHER,
			logger,
			vaultKeyRing: vault,
			isHub: false,
			hubSiteId: () => SITE,
		});
		app = mount(spoke);
		const rotated = await request("/rotate-key", "POST");
		expect(rotated.status).toBe(503);
		expect(await rotated.json()).toEqual({
			status: "transient_error",
			error: "owner_sync_pending",
		});
	});

	it("lists metadata but refuses writes when no credential service is wired", async () => {
		await putSecret();
		app = mount(null);
		const list = await (await request("")).json();
		expect(list).toMatchObject({ vault_ready: false, active_key_id: null });
		expect(list.credentials).toHaveLength(1);
		expect((await putSecret("custom:z")).status).toBe(503);
		expect((await request("/custom%3Aa", "DELETE")).status).toBe(503);
		expect((await request("/rotate-key", "POST")).status).toBe(503);
		expect((await request("/prune-keys", "POST")).status).toBe(503);
		expect((await request("/custom%3Aa/owner", "POST", { target_site_id: OTHER })).status).toBe(
			503,
		);
	});
});

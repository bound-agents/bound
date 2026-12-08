import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { insertRow, softDelete } from "../../change-log";
import { createWebhookBinding } from "../../repositories/create-webhook-binding";
import { findCredentialById } from "../../repositories/credentials";
import { findWebhookByName, listWebhooksWithPlaintextSecret } from "../../repositories/webhooks";
import { applySchema } from "../../schema";
import { openCredentialPayload } from "../envelope";
import {
	deleteWebhookSecret,
	migrateWebhookSecrets,
	resolveWebhookSecret,
	sealWebhookSecret,
	storeWebhookSecret,
	webhookSecretCredentialId,
} from "../webhook-secrets";

const SITE = "site-a";
const key = { keyId: `vk_${"a".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const resolve = (id: string) => (id === key.keyId ? key.key : null);

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

function insertLegacyWebhook(id: string, name: string, secret: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"webhooks",
		{
			id,
			name,
			secret,
			signature_format: "github",
			description: null,
			task_id: `task-${id}`,
			thread_id: `thread-${id}`,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

function webhookSecretColumn(id: string): string {
	return (db.query("SELECT secret FROM webhooks WHERE id = ?").get(id) as { secret: string })
		.secret;
}

function changeLogRowData(): string[] {
	return (db.query("SELECT row_data FROM change_log").all() as { row_data: string }[]).map(
		(r) => r.row_data,
	);
}

describe("webhook secrets in the credential store (R-CS25)", () => {
	it("names the credential webhook:<id>:secret", () => {
		expect(webhookSecretCredentialId("abc")).toBe("webhook:abc:secret");
	});

	it("sealWebhookSecret seals a scoped secret credential and clears the plaintext column", () => {
		insertLegacyWebhook("w1", "hook", "plain-1");
		sealWebhookSecret(db, SITE, "w1", "plain-1", key);
		expect(webhookSecretColumn("w1")).toBe("");
		const row = findCredentialById(db, "webhook:w1:secret");
		expect(row).toMatchObject({
			kind: "secret",
			scope_type: "webhook",
			scope_id: "w1",
			key_id: key.keyId,
		});
		if (!row) throw new Error("credential row missing");
		const opened = openCredentialPayload(row, resolve);
		expect(opened.ok && opened.value).toEqual({ kind: "secret", value: "plain-1" });
		expect(row?.ciphertext).not.toContain("plain-1");
	});

	it("resolveWebhookSecret prefers a non-empty plaintext column, else opens the sealed row", () => {
		insertLegacyWebhook("w1", "hook", "legacy");
		expect(resolveWebhookSecret(db, { id: "w1", secret: "legacy" }, null)).toBe("legacy");
		sealWebhookSecret(db, SITE, "w1", "sealed", key);
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, resolve)).toBe("sealed");
		// A plaintext rotation by a vault-less process is newer than the sealed row.
		expect(resolveWebhookSecret(db, { id: "w1", secret: "rotated" }, resolve)).toBe("rotated");
	});

	it("resolveWebhookSecret fails closed without a readable secret", () => {
		insertLegacyWebhook("w1", "hook", "x");
		sealWebhookSecret(db, SITE, "w1", "sealed", key);
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, null)).toBeNull();
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, () => null)).toBeNull();
		expect(resolveWebhookSecret(db, { id: "missing", secret: "" }, resolve)).toBeNull();
		deleteWebhookSecret(db, SITE, "w1");
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, resolve)).toBeNull();
	});

	it("migrateWebhookSecrets seals every live plaintext row and is idempotent", () => {
		insertLegacyWebhook("w1", "one", "s1");
		insertLegacyWebhook("w2", "two", "s2");
		insertLegacyWebhook("w3", "gone", "s3");
		softDelete(db, "webhooks", "w3", SITE);
		expect(migrateWebhookSecrets(db, SITE, key)).toBe(2);
		expect(listWebhooksWithPlaintextSecret(db)).toEqual([]);
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, resolve)).toBe("s1");
		expect(resolveWebhookSecret(db, { id: "w2", secret: "" }, resolve)).toBe("s2");
		expect(findCredentialById(db, "webhook:w3:secret")).toBeNull();
		expect(migrateWebhookSecrets(db, SITE, key)).toBe(0);
		expect(findCredentialById(db, "webhook:w1:secret")?.generation).toBe(1);
	});

	it("migrateWebhookSecrets skips when no sealing key is available", () => {
		insertLegacyWebhook("w1", "one", "s1");
		expect(migrateWebhookSecrets(db, SITE, null)).toBe(0);
		expect(webhookSecretColumn("w1")).toBe("s1");
	});

	it("re-sealing after a plaintext rotation advances the credential generation", () => {
		insertLegacyWebhook("w1", "one", "s1");
		migrateWebhookSecrets(db, SITE, key);
		storeWebhookSecret(db, SITE, "w1", "s2", null);
		expect(webhookSecretColumn("w1")).toBe("s2");
		expect(migrateWebhookSecrets(db, SITE, key)).toBe(1);
		expect(findCredentialById(db, "webhook:w1:secret")?.generation).toBe(2);
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, resolve)).toBe("s2");
	});

	it("storeWebhookSecret seals when a key is available", () => {
		insertLegacyWebhook("w1", "one", "s1");
		storeWebhookSecret(db, SITE, "w1", "s2", key);
		expect(webhookSecretColumn("w1")).toBe("");
		expect(resolveWebhookSecret(db, { id: "w1", secret: "" }, resolve)).toBe("s2");
	});

	it("createWebhookBinding with a sealing key never writes the plaintext secret to webhooks or change_log", () => {
		const { webhookId, secret } = createWebhookBinding(db, SITE, {
			name: "sealed-hook",
			signatureFormat: "github",
			description: null,
			prompt: null,
			modelHint: null,
			noHistory: 0,
			sealingKey: key,
		});
		const webhook = findWebhookByName(db, "sealed-hook");
		expect(webhook?.secret).toBe("");
		expect(resolveWebhookSecret(db, { id: webhookId, secret: "" }, resolve)).toBe(secret);
		expect(changeLogRowData().some((r) => r.includes(secret))).toBe(false);
	});

	it("createWebhookBinding without a sealing key stores plaintext for the migration sweep", () => {
		const { webhookId, secret } = createWebhookBinding(db, SITE, {
			name: "plain-hook",
			signatureFormat: "github",
			description: null,
			prompt: null,
			modelHint: null,
			noHistory: 0,
		});
		expect(webhookSecretColumn(webhookId)).toBe(secret);
		expect(findCredentialById(db, webhookSecretCredentialId(webhookId))).toBeNull();
	});

	it("re-creating a deleted webhook un-tombstones its credential at N + 1", () => {
		const input = {
			name: "again",
			signatureFormat: "github" as const,
			description: null,
			prompt: null,
			modelHint: null,
			noHistory: 0 as const,
			sealingKey: key,
		};
		const first = createWebhookBinding(db, SITE, input);
		softDelete(db, "webhooks", first.webhookId, SITE);
		deleteWebhookSecret(db, SITE, first.webhookId);
		expect(findCredentialById(db, webhookSecretCredentialId(first.webhookId))?.deleted).toBe(1);
		const second = createWebhookBinding(db, SITE, input);
		expect(second.webhookId).toBe(first.webhookId);
		const row = findCredentialById(db, webhookSecretCredentialId(second.webhookId));
		expect(row?.deleted).toBe(0);
		expect(row?.generation).toBe(3);
		expect(resolveWebhookSecret(db, { id: second.webhookId, secret: "" }, resolve)).toBe(
			second.secret,
		);
	});

	it("deleteWebhookSecret is a no-op when no sealed row exists", () => {
		expect(() => deleteWebhookSecret(db, SITE, "never")).not.toThrow();
	});
});

import Database from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import {
	applySchema,
	createWebhookBinding,
	findCredentialById,
	migrateWebhookSecrets,
	webhookSecretCredentialId,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { handleWebhookRequest } from "../webhook-handler.js";

const key = { keyId: `vk_${"c".repeat(32)}`, key: new Uint8Array(randomBytes(32)) };
const resolveVaultKey = (id: string) => (id === key.keyId ? key.key : null);

function signedRequest(name: string, secret: string, body = '{"action":"opened"}'): Request {
	const raw = Buffer.from(body);
	const hmac = createHmac("sha256", secret).update(raw).digest("hex");
	return new Request(`http://localhost:3000/webhook/${name}`, {
		method: "POST",
		headers: { "X-Hub-Signature-256": `sha256=${hmac}`, "Content-Type": "application/json" },
		body: raw,
	});
}

describe("handleWebhookRequest with sealed secrets (R-CS25)", () => {
	let db: Database;
	let siteId: string;
	let eventBus: TypedEventEmitter;

	beforeEach(() => {
		db = new Database(":memory:");
		siteId = randomUUID();
		eventBus = new TypedEventEmitter();
		applySchema(db);
	});

	function create(name: string, sealed: boolean) {
		return createWebhookBinding(db, siteId, {
			name,
			signatureFormat: "github",
			description: null,
			prompt: null,
			modelHint: null,
			noHistory: 0,
			sealingKey: sealed ? key : null,
		});
	}

	test("verifies a delivery against the sealed credential", async () => {
		const { secret } = create("sealed", true);
		const res = await handleWebhookRequest(signedRequest("sealed", secret), "sealed", {
			db,
			siteId,
			eventBus,
			resolveVaultKey,
		});
		expect(res.status).toBe(202);
	});

	test("rejects a wrong signature against the sealed credential", async () => {
		create("sealed", true);
		const res = await handleWebhookRequest(signedRequest("sealed", "wrong"), "sealed", {
			db,
			siteId,
			eventBus,
			resolveVaultKey,
		});
		expect(res.status).toBe(404);
	});

	test("fails closed with 404 when this host cannot open the sealed secret", async () => {
		const { secret } = create("sealed", true);
		for (const deps of [{}, { resolveVaultKey: () => null }]) {
			const res = await handleWebhookRequest(signedRequest("sealed", secret), "sealed", {
				db,
				siteId,
				eventBus,
				...deps,
			});
			expect(res.status).toBe(404);
		}
	});

	test("a legacy plaintext secret still verifies before and after migration", async () => {
		const { webhookId, secret } = create("legacy", false);
		const before = await handleWebhookRequest(signedRequest("legacy", secret), "legacy", {
			db,
			siteId,
			eventBus,
		});
		expect(before.status).toBe(202);

		expect(migrateWebhookSecrets(db, siteId, key)).toBe(1);
		expect(findCredentialById(db, webhookSecretCredentialId(webhookId))).not.toBeNull();
		const after = await handleWebhookRequest(
			signedRequest("legacy", secret, '{"action":"closed"}'),
			"legacy",
			{ db, siteId, eventBus, resolveVaultKey },
		);
		expect(after.status).toBe(202);
	});
});

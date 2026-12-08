/**
 * Webhook HMAC secrets as replicated credentials (R-CS25). A webhook's secret
 * lives in the sealed `credentials` row `webhook:<webhook id>:secret` (kind
 * `secret`, scope `webhook`); `webhooks.secret` holds `""` once sealed.
 *
 * A non-empty `webhooks.secret` is plaintext that has not been sealed yet:
 * written by a pre-R-CS25 build, or by a process without the vault key
 * (`boundctl` never opens `vault.key`). Every seal clears the column in the
 * same transaction, so a non-empty column is always newer than the sealed row
 * and wins on read until the daemon's migration sweep seals it.
 */
import type { Database } from "bun:sqlite";
import { updateRow, withTx } from "../change-log";
import { findCredentialById } from "../repositories/credentials";
import { listWebhooksWithPlaintextSecret } from "../repositories/webhooks";
import { openCredentialPayload, type SealingKey, type VaultKeyResolver } from "./envelope";
import { deleteCredentialRow, putStaticCredential } from "./store";

export function webhookSecretCredentialId(webhookId: string): string {
	return `webhook:${webhookId}:secret`;
}

/**
 * Seal `secret` into the webhook's credential row (generation-advancing
 * upsert) and clear the plaintext column, in one outbox transaction. A caller
 * that already wrote the webhook row with `secret = ""` passes
 * `clearPlaintext: false` to skip the redundant column write.
 */
export function sealWebhookSecret(
	db: Database,
	siteId: string,
	webhookId: string,
	secret: string,
	sealingKey: SealingKey,
	options: { clearPlaintext?: boolean } = {},
): void {
	withTx(db, () => {
		const written = putStaticCredential(
			db,
			siteId,
			{
				id: webhookSecretCredentialId(webhookId),
				kind: "secret",
				scope_type: "webhook",
				scope_id: webhookId,
				payload: { kind: "secret", value: secret },
			},
			sealingKey,
		);
		if (!written.ok) {
			throw new Error(`cannot seal webhook ${webhookId} secret: ${written.error}`);
		}
		if (options.clearPlaintext !== false) {
			updateRow(db, "webhooks", webhookId, { secret: "" }, siteId);
		}
	});
}

/**
 * Persist a new secret for `webhookId`: sealed when a key is available, else
 * plaintext pending the daemon's migration sweep.
 */
export function storeWebhookSecret(
	db: Database,
	siteId: string,
	webhookId: string,
	secret: string,
	sealingKey: SealingKey | null,
): void {
	if (sealingKey) sealWebhookSecret(db, siteId, webhookId, secret, sealingKey);
	else updateRow(db, "webhooks", webhookId, { secret }, siteId);
}

/**
 * The HMAC secret to verify deliveries against, or null when none is
 * readable (no plaintext, and the sealed row is absent, tombstoned, or sealed
 * under a key this host does not hold). Null must fail verification closed.
 */
export function resolveWebhookSecret(
	db: Database,
	webhook: { id: string; secret: string },
	resolveKey: VaultKeyResolver | null,
): string | null {
	if (webhook.secret !== "") return webhook.secret;
	if (!resolveKey) return null;
	const row = findCredentialById(db, webhookSecretCredentialId(webhook.id));
	if (!row) return null;
	const opened = openCredentialPayload(row, resolveKey);
	if (!opened.ok || opened.value.kind !== "secret") return null;
	return opened.value.value;
}

/** Tombstone the webhook's sealed secret (R-CS12); a missing row is a no-op. */
export function deleteWebhookSecret(db: Database, siteId: string, webhookId: string): void {
	deleteCredentialRow(db, siteId, webhookSecretCredentialId(webhookId));
}

/**
 * Seal every live plaintext `webhooks.secret` (R-CS25). Idempotent: a sealed
 * webhook has `secret = ""` and is skipped. Returns the number migrated.
 */
export function migrateWebhookSecrets(
	db: Database,
	siteId: string,
	sealingKey: SealingKey | null,
): number {
	if (!sealingKey) return 0;
	let migrated = 0;
	for (const webhook of listWebhooksWithPlaintextSecret(db)) {
		sealWebhookSecret(db, siteId, webhook.id, webhook.secret, sealingKey);
		migrated++;
	}
	return migrated;
}

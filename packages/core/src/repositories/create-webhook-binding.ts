import type { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import {
	BOUND_NAMESPACE,
	deterministicUUID,
	type SignatureFormat,
	SYSTEM_TASK_OWNER,
} from "@bound/shared";
import { insertRow, updateRow, withTx } from "../change-log";
import type { SealingKey } from "../credentials/envelope";
import { sealWebhookSecret } from "../credentials/webhook-secrets";
import { findWebhookDeletedFlagById } from "./webhooks";

export interface CreateWebhookBindingInput {
	name: string;
	signatureFormat: SignatureFormat;
	description: string | null;
	prompt: string | null;
	modelHint: string | null;
	noHistory: 0 | 1;
	/**
	 * Active vault sealing key (R-CS25). When present the secret is sealed into
	 * `credentials` and `webhooks.secret` stays `""`; when absent (e.g.
	 * `boundctl`, which never opens `vault.key`) it is written in plaintext for
	 * the daemon's migration sweep to seal.
	 */
	sealingKey?: SealingKey | null;
}

export interface CreatedWebhookBinding {
	webhookId: string;
	taskId: string;
	threadId: string;
	secret: string;
}

/** Creates the persisted delivery binding after caller-owned policy checks. */
export function createWebhookBinding(
	db: Database,
	siteId: string,
	input: CreateWebhookBindingInput,
): CreatedWebhookBinding {
	const { name, signatureFormat, description, prompt, modelHint, noHistory } = input;
	const secret = randomBytes(32).toString("hex");
	const now = new Date().toISOString();
	const threadId = randomUUID();
	insertRow(
		db,
		"threads",
		{
			id: threadId,
			user_id: "system",
			interface: "webhook",
			host_origin: siteId,
			color: 0,
			title: `Webhook: ${name}`,
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			summary_coverage: null,
			model_hint: modelHint,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);
	const taskId = randomUUID();
	insertRow(
		db,
		"tasks",
		{
			id: taskId,
			type: "event",
			status: "pending",
			trigger_spec: `webhook:${name}`,
			payload: null,
			created_at: now,
			created_by: siteId,
			thread_id: threadId,
			origin_thread_id: null,
			owner_user_id: SYSTEM_TASK_OWNER,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: null,
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: modelHint,
			no_history: noHistory,
			inject_mode: "results",
			depends_on: null,
			require_success: 0,
			alert_threshold: 3,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			heartbeat_at: null,
			result: null,
			error: null,
			system_prompt_addition: prompt,
			modified_at: now,
			deleted: 0,
			external_wake: null,
		},
		siteId,
	);
	const webhookId = deterministicUUID(BOUND_NAMESPACE, `webhook:${name}`);
	const row = {
		name,
		secret: input.sealingKey ? "" : secret,
		signature_format: signatureFormat,
		description,
		task_id: taskId,
		thread_id: threadId,
		created_at: now,
		deleted: 0,
		modified_at: now,
	};
	const { sealingKey } = input;
	if (!sealingKey) {
		if (findWebhookDeletedFlagById(db, webhookId))
			updateRow(db, "webhooks", webhookId, row, siteId);
		else insertRow(db, "webhooks", { id: webhookId, ...row }, siteId);
	} else {
		// The `secret = ""` webhook row and its sealed credential commit together,
		// so a failed seal never leaves a binding with no readable secret.
		withTx(db, () => {
			if (findWebhookDeletedFlagById(db, webhookId)) {
				updateRow(db, "webhooks", webhookId, row, siteId);
			} else {
				insertRow(db, "webhooks", { id: webhookId, ...row }, siteId);
			}
			sealWebhookSecret(db, siteId, webhookId, secret, sealingKey, { clearPlaintext: false });
		});
	}
	return { webhookId, taskId, threadId, secret };
}

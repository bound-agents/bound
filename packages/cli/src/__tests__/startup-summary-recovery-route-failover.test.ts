/**
 * #1073 (reopened): the startup summary catch-up walks the routes of one logical
 * model when a route refuses before any output, records each outcome in route
 * health so later threads skip the refused route, and ends with one warning only
 * when every route of the model refused. The relayed case drives the real
 * createRelayBackend and relay stream, answered by a fake serving host.
 *
 * Extraction makes two calls per thread with new input (summary, then memories).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applyMetricsSchema, applySchema, createDatabase, insertRow } from "@bound/core";
import type { BackendConfig, ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter, makeRouteId } from "@bound/llm";
import { relaySchema, TypedEventEmitter } from "@bound/shared";
import { startStartupSummaryRecovery } from "../commands/start/inference";

const SITE = "local-site";
const REMOTE_SITE = "remote-site";
const MODEL = "claude-x";
const REFUSAL = "data retention mode 'default' is not available for this model";
const ROUTE_MAIN = `${REMOTE_SITE}:bedrock:bedrock-main-${MODEL}`;
const ROUTE_SHARE = `${REMOTE_SITE}:bedrock:bedrock-share-${MODEL}`;

const CAPS = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};
const USAGE = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

class SummaryLLM implements LLMBackend {
	calls = 0;
	async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: "a recovered summary" };
		yield { type: "done" as const, usage: USAGE };
	}
	capabilities() {
		return CAPS;
	}
}

/** The live Bedrock refusal: a 400 before any output, on this account only. */
class RetentionRefusalLLM extends SummaryLLM {
	override async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		throw new LLMError(`ValidationException: ${REFUSAL}`, "bedrock", 400);
		// biome-ignore lint/correctness/noUnreachable: generator shape
		yield { type: "text" as const, content: "" };
	}
}

let db: Database;
let logs: Array<{ level: string; msg: string }>;
let eventBus: TypedEventEmitter;
const responders: Array<ReturnType<typeof setInterval>> = [];

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	logs = [];
	eventBus = new TypedEventEmitter();
});

afterEach(() => {
	for (const handle of responders.splice(0)) clearInterval(handle);
	try {
		db.close();
	} catch {}
});

function appContext(): AppContext {
	const mk = (level: string) => (msg: string) => logs.push({ level, msg });
	const relay = relaySchema.parse({ first_token_timeout_ms: 1_500, inference_timeout_ms: 3_000 });
	return {
		db,
		siteId: SITE,
		hostName: "local-host",
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} },
		eventBus,
		optionalConfig: { sync: { ok: true, value: { relay } } },
	} as unknown as AppContext;
}

/** One router whose backends all serve `logical` unless given their own. */
function router(backends: Array<[string, LLMBackend, string?]>): ModelRouter {
	return new ModelRouter(
		new Map<string, LLMBackend>(backends.map(([id, backend]) => [id, backend])),
		backends[0][0],
		undefined,
		new Map<string, BackendConfig>(
			backends.map(([id, , logical]) => [
				id,
				{ id, provider: "bedrock", model: id, logicalModel: logical ?? MODEL },
			]),
		),
		undefined,
		Date.now,
		new Map(
			backends.map(([id]) => [
				id,
				{ routeId: makeRouteId(SITE, "bedrock", id), reasoningOrigin: `${SITE}:bedrock` },
			]),
		),
	);
}

function setDefaultRole(model: string): void {
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('routing.model_roles', ?, ?, 0)",
		[JSON.stringify({ default: model }), new Date().toISOString()],
	);
}

function addRemoteHost(routes: string[]): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO hosts (site_id, host_name, models, work_spool_capable, online_at, modified_at, deleted) VALUES (?, ?, ?, 1, ?, ?, 0)",
		[
			REMOTE_SITE,
			"remote-host",
			JSON.stringify(
				routes.map((routeId) => ({
					id: MODEL,
					logical_model: MODEL,
					route_id: routeId,
					capabilities: CAPS,
				})),
			),
			now,
			now,
		],
	);
	insertRow(
		db,
		"model_routing_rules",
		{
			logical_model: MODEL,
			route_order: JSON.stringify(routes),
			fallback_policy: null,
			deleted: 0,
			modified_at: now,
		},
		SITE,
	);
}

type Answer = { kind: "error" | "stream_end"; payload: unknown };

/** Play the serving host: answer each inference request by the route it names. */
function serve(answers: Record<string, () => Answer>): void {
	const answered = new Set<string>();
	responders.push(
		setInterval(() => {
			let rows: Array<{ stream_id: string; payload: string }>;
			try {
				rows = db
					.query(
						"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?",
					)
					.all(REMOTE_SITE) as Array<{ stream_id: string; payload: string }>;
			} catch {
				return;
			}
			for (const row of rows) {
				if (answered.has(row.stream_id)) continue;
				const answer = answers[JSON.parse(row.payload).route_id as string];
				if (!answer) continue;
				answered.add(row.stream_id);
				const { kind, payload } = answer();
				const now = new Date();
				db.prepare(
					`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
					 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
				).run(
					randomUUID(),
					SITE,
					kind,
					JSON.stringify(payload),
					`stream:${row.stream_id}:${kind}:${randomUUID()}`,
					now.toISOString(),
					new Date(now.getTime() + 300_000).toISOString(),
					now.toISOString(),
					row.stream_id,
					REMOTE_SITE,
				);
				eventBus.emit("relay:inbox", { stream_id: row.stream_id, kind });
			}
		}, 10),
	);
}

const refused = (): Answer => ({
	kind: "error",
	payload: {
		error: `ValidationException: ${REFUSAL}`,
		retriable: false,
		provider: "bedrock",
		status_code: 400,
	},
});
const summarized = (): Answer => ({
	kind: "stream_end",
	payload: {
		seq: 0,
		chunks: [
			{ type: "text", content: "a recovered summary" },
			{ type: "done", usage: USAGE },
		],
	},
});

function requestsTo(routeId: string): number {
	return (
		db
			.query("SELECT payload FROM durable_work WHERE kind = 'inference' AND target_site_id = ?")
			.all(REMOTE_SITE) as Array<{ payload: string }>
	).filter((row) => JSON.parse(row.payload).route_id === routeId).length;
}

function seedThread(id: string): void {
	const at = "2026-12-30T08:00:00.000Z";
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, summary)
		 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, NULL)`,
		[id, SITE, at, at, at],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'user', 'please do the thing', ?, ?, 0)`,
		[`${id}-u`, id, at, SITE],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'assistant', 'done', ?, ?, 0)`,
		[`${id}-a`, id, "2026-12-30T08:00:01.000Z", SITE],
	);
}

function summaryOf(id: string): string | null {
	return (
		db.query("SELECT summary FROM threads WHERE id = ?").get(id) as { summary: string | null }
	).summary;
}

const warnings = () => logs.filter((l) => l.level === "warn").map((l) => l.msg);

describe("startup summary catch-up fails over within one model (#1073)", () => {
	it("moves to the next local route of the model when the first refuses", async () => {
		for (let i = 0; i < 3; i++) seedThread(`t${i}`);
		const main = new RetentionRefusalLLM();
		const share = new SummaryLLM();
		const other = new SummaryLLM();
		const r = router([
			[`bedrock-main-${MODEL}`, main],
			[`bedrock-share-${MODEL}`, share],
			["other-model", other, "other-model"],
		]);
		setDefaultRole(MODEL);

		const recovery = startStartupSummaryRecovery(appContext(), r, {
			pollIntervalMs: 5,
			readyTimeoutMs: 2_000,
		});
		await recovery.done;

		expect(main.calls).toBe(1);
		expect(share.calls).toBe(6);
		expect(other.calls).toBe(0);
		for (let i = 0; i < 3; i++) expect(summaryOf(`t${i}`)).toBe("a recovered summary");
		expect(r.getRouteHealthState(`bedrock-main-${MODEL}`)).toMatchObject({
			status: "backoff",
			last_error_kind: "model_unavailable",
		});
		expect(warnings()).toEqual([]);
	});

	it("ends with one warning when every route of the model refuses", async () => {
		for (let i = 0; i < 4; i++) seedThread(`t${i}`);
		const main = new RetentionRefusalLLM();
		const share = new RetentionRefusalLLM();
		const other = new SummaryLLM();
		const r = router([
			[`bedrock-main-${MODEL}`, main],
			[`bedrock-share-${MODEL}`, share],
			["other-model", other, "other-model"],
		]);
		setDefaultRole(MODEL);

		const started = performance.now();
		const recovery = startStartupSummaryRecovery(appContext(), r, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		await recovery.done;

		expect(performance.now() - started).toBeLessThan(2_000);
		expect(main.calls).toBe(1);
		expect(share.calls).toBe(1);
		expect(other.calls).toBe(0);
		const warns = warnings();
		expect(warns).toHaveLength(1);
		expect(warns[0]).toContain(MODEL);
		expect(warns[0]).toContain("model_unavailable");
		expect(summaryOf("t0")).toBeNull();
	});

	it("moves to the serving host's next route over the real relay when the first refuses", async () => {
		for (let i = 0; i < 2; i++) seedThread(`t${i}`);
		const own = new SummaryLLM();
		const r = router([["own-model", own, "own-model"]]);
		setDefaultRole(MODEL);
		addRemoteHost([ROUTE_MAIN, ROUTE_SHARE]);
		serve({ [ROUTE_MAIN]: refused, [ROUTE_SHARE]: summarized });

		const recovery = startStartupSummaryRecovery(appContext(), r, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		await recovery.done;

		expect(own.calls).toBe(0);
		for (let i = 0; i < 2; i++) expect(summaryOf(`t${i}`)).toBe("a recovered summary");
		// Route health keeps every later call off the refused route.
		expect(requestsTo(ROUTE_MAIN)).toBe(1);
		expect(requestsTo(ROUTE_SHARE)).toBe(4);
		expect(r.getRouteHealthState(ROUTE_MAIN)).toMatchObject({
			status: "backoff",
			last_error_kind: "model_unavailable",
		});
		expect(warnings()).toEqual([]);
	}, 20_000);

	it("ends with one warning when every relayed route refuses", async () => {
		for (let i = 0; i < 3; i++) seedThread(`t${i}`);
		const own = new SummaryLLM();
		const r = router([["own-model", own, "own-model"]]);
		setDefaultRole(MODEL);
		addRemoteHost([ROUTE_MAIN, ROUTE_SHARE]);
		serve({ [ROUTE_MAIN]: refused, [ROUTE_SHARE]: refused });

		const recovery = startStartupSummaryRecovery(appContext(), r, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		await recovery.done;

		expect(own.calls).toBe(0);
		expect(requestsTo(ROUTE_MAIN)).toBe(1);
		expect(requestsTo(ROUTE_SHARE)).toBe(1);
		expect(warnings()).toHaveLength(1);
		expect(summaryOf("t0")).toBeNull();
	}, 20_000);
});

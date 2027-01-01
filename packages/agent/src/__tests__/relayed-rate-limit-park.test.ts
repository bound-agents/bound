import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { LLMError, LLMRefusalError } from "@bound/llm";
import { errorPayloadSchema, TypedEventEmitter } from "@bound/shared";
import { Subject } from "rxjs";
import { mapError } from "../../../llm/src/bridge/errors";
import { decideRateLimitPark } from "../rate-limit-park";
import { llmErrorRelayMetadata } from "../relay-processor";
import { createRelayStream$, remoteInferenceError } from "../relay-stream$";

// Executor → relay → requester regression for advisory d8a14727: a usage-limit
// LLMError raised on the executing host must arrive on the requesting host with
// its statusCode / retryAfterMs / resetsAt intact, so decideRateLimitPark sees
// the real reset instead of reporting "the provider did not report a reset time".

const mockLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const REMOTE = "spoke-1";

function createTestDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		`INSERT INTO hosts (site_id, host_name, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, 1, 0)`,
		[REMOTE, `${REMOTE}.local`, new Date().toISOString(), new Date().toISOString()],
	);
	return db;
}

function streamIdOf(db: Database): string {
	const row = db
		.prepare(
			"SELECT stream_id FROM durable_work WHERE stream_id IS NOT NULL AND kind = 'inference' ORDER BY created_at DESC LIMIT 1",
		)
		.get() as { stream_id: string } | null;
	if (!row) throw new Error("no inference request row");
	return row.stream_id;
}

/** The exact error payload the executor's relay-processor writes for `err`. */
function executorErrorPayload(err: unknown): string {
	return JSON.stringify({ error: String(err), retriable: true, ...llmErrorRelayMetadata(err) });
}

async function relayError(db: Database, payload: string): Promise<Error> {
	const eventBus = new TypedEventEmitter();
	const stream$ = createRelayStream$(
		{ db, eventBus, siteId: "hub", logger: mockLogger },
		{
			model: "glm-test",
			segments: [{ kind: "inline", message: { role: "user", content: "hello" } }],
			nowMs: 0,
		} as never,
		[
			{
				site_id: REMOTE,
				host_name: `${REMOTE}.local`,
				sync_url: null,
				online_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
			},
		] as never,
		new Subject<void>(),
		undefined,
		{ perHostTimeoutMs: 5000, pollIntervalMs: 20 },
	);
	const received = new Promise<Error>((resolve, reject) => {
		stream$.subscribe({
			error: (err) => resolve(err as Error),
			complete: () => reject(new Error("stream completed without the relayed error")),
		});
	});
	await new Promise((r) => setTimeout(r, 20));
	const streamId = streamIdOf(db);
	db.prepare(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
		 VALUES (?, 'hub', 'error', ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
	).run(
		"error-entry",
		payload,
		`stream:${streamId}:error:0`,
		new Date().toISOString(),
		new Date(Date.now() + 300_000).toISOString(),
		new Date().toISOString(),
		streamId,
		REMOTE,
	);
	eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });
	return received;
}

describe("relayed inference errors keep LLMError metadata (advisory d8a14727)", () => {
	let db: Database;
	afterEach(() => {
		try {
			db.close();
		} catch {
			/* already closed */
		}
	});

	it("a 429 with a 45m reset survives the relay and parks", async () => {
		db = createTestDb();
		const now = Date.now();
		const resetsAt = now + 45 * 60_000;
		const executorErr = new LLMError(
			"OpenCode Go usage limit reached (5h, resets in 45m)",
			"opencode-go",
			429,
			undefined,
			45 * 60_000,
			resetsAt,
		);

		const relayed = await relayError(db, executorErrorPayload(executorErr));

		expect(relayed).toBeInstanceOf(LLMError);
		const llm = relayed as LLMError;
		expect(llm.provider).toBe("opencode-go");
		expect(llm.statusCode).toBe(429);
		expect(llm.retryAfterMs).toBe(45 * 60_000);
		expect(llm.resetsAt).toBe(resetsAt);
		expect(llm.message).toContain("usage limit reached");

		const decision = decideRateLimitPark(relayed, now);
		expect(decision).toEqual({ kind: "park", resetsAt, waitMs: resetsAt - now });
	});

	it("a 25h reset reports beyond_cap, not unknown_reset", async () => {
		db = createTestDb();
		const now = Date.now();
		const resetsAt = now + 25 * 60 * 60_000;
		const executorErr = new LLMError(
			"OpenCode Go usage limit reached (weekly, resets in 1d 1h)",
			"opencode-go",
			429,
			undefined,
			undefined,
			resetsAt,
		);

		const relayed = await relayError(db, executorErrorPayload(executorErr));

		expect((relayed as LLMError).resetsAt).toBe(resetsAt);
		expect(decideRateLimitPark(relayed, now)).toEqual({
			kind: "terminal",
			reason: "beyond_cap",
			resetsAt,
		});
	});

	it("an OpenAI 400 refusal arrives as a refusal, not a plain 400 (#1067)", async () => {
		db = createTestDb();
		const executorErr = mapError(
			Object.assign(new Error("Bad Request"), {
				statusCode: 400,
				responseBody: JSON.stringify({
					error: { message: "This content was flagged for possible cybersecurity risk." },
				}),
			}),
			"chatgpt-oauth",
		);
		expect(executorErr).toBeInstanceOf(LLMRefusalError);

		const relayed = await relayError(db, executorErrorPayload(executorErr));

		expect(relayed).toBeInstanceOf(LLMRefusalError);
		const refusal = relayed as LLMRefusalError;
		expect(refusal.statusCode).toBe(400);
		expect(refusal.provider).toBe("chatgpt-oauth");
		expect(refusal.outcome).toEqual({
			kind: "model-declined",
			vendor: "openai",
			category: "cyber",
			raw_reason: "flagged",
			explanation: "This content was flagged for possible cybersecurity risk.",
			substitutable: true,
		});
	});
});

describe("relayed error payload compatibility", () => {
	it("a peer that sends no metadata yields a plain Error", () => {
		const parsed = errorPayloadSchema.parse({ error: "boom", retriable: true });
		const err = remoteInferenceError(parsed);
		expect(err).not.toBeInstanceOf(LLMError);
		expect(err.message).toBe("boom");
	});

	it("non-LLMError executor failures carry no metadata", () => {
		expect(llmErrorRelayMetadata(new Error("plain"))).toEqual({});
		expect(llmErrorRelayMetadata("string")).toEqual({});
	});

	it("drops non-finite metadata instead of serializing null", () => {
		const err = new LLMError("x", "p", 429, undefined, Number.NaN, Number.POSITIVE_INFINITY);
		expect(llmErrorRelayMetadata(err)).toEqual({ provider: "p", status_code: 429 });
	});
});

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applySchema,
	claimLocalDurableWork,
	DEFERRED_ACK_KINDS,
	resetProcessingDurableWork,
	setDurableWorkEventBus,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import { splitInferenceRequest } from "../inference-request-parts";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const SITE = "target-site";

/** Backend whose stream yields nothing until `release()` or an abort. */
class GatedBackend implements LLMBackend {
	public calls = 0;
	private releaseFn: (() => void) | null = null;

	release(): void {
		this.releaseFn?.();
	}

	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		await new Promise<void>((resolve, reject) => {
			this.releaseFn = resolve;
			params.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
				once: true,
			});
		});
		yield { type: "text", content: "hello" };
		yield {
			type: "done",
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}

	capabilities() {
		return {
			streaming: true,
			tool_use: false,
			system_prompt: false,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

const logger = (): Logger => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} });

let db: Database;
beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
});
afterEach(() => {
	try {
		db.close();
	} catch {
		// already closed
	}
});

function insertInference(id: string, streamId: string): void {
	const now = new Date().toISOString();
	const payload = JSON.stringify({
		threadId: "thread-1",
		model: "test-model",
		segments: [{ kind: "inline", message: { role: "user", content: "hi" } }],
		nowMs: 0,
	});
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, stream_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, 'inference', ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			payload,
			`inference-stream:${streamId}`,
			streamId,
			now,
			new Date(Date.now() + 60_000).toISOString(),
			SITE,
			now,
		],
	);
}

const claimState = (id: string) =>
	(db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as { claim_state: string })
		.claim_state;

const responses = (streamId: string, kind: string) =>
	db
		.query("SELECT payload FROM durable_work WHERE stream_id = ? AND kind = ?")
		.all(streamId, kind) as Array<{ payload: string }>;

// A new process sees claims from the old process as strictly older than its boot.
// Make the ordering explicit even when backend admission and startup share a millisecond.
function ageClaimedInference(streamId: string): void {
	db.run(
		"UPDATE durable_work SET claimed_at = ? WHERE stream_id = ? AND claim_state = 'processing'",
		[new Date(Date.now() - 1_000).toISOString(), streamId],
	);
}

function processorFor(backend: LLMBackend): RelayProcessor {
	const router = new ModelRouter(new Map([["test-model", backend]]), "test-model");
	return new RelayProcessor(db, SITE, new Map(), router, logger(), new TypedEventEmitter());
}

describe("RelayProcessor - deferred inference acknowledgement", () => {
	it("keeps the request claimed while the stream runs and consumes it after stream_end", async () => {
		const backend = new GatedBackend();
		const id = randomUUID();
		const streamId = randomUUID();
		insertInference(id, streamId);
		const handle = processorFor(backend).start(10);
		try {
			await waitFor(() => backend.calls === 1, { message: "backend not invoked" });
			// Several lane ticks pass while the stream is open; the lane is not
			// blocked and the row is not acknowledged.
			await new Promise((r) => setTimeout(r, 60));
			expect(claimState(id)).toBe("processing");
			backend.release();
			await waitFor(() => responses(streamId, "stream_end").length === 1, {
				message: "stream did not end",
			});
			await waitFor(() => claimState(id) === "consumed", { message: "request not consumed" });
		} finally {
			handle.stop();
		}
	});

	it("does not block the inference lane on a running stream", async () => {
		const first = new GatedBackend();
		const id1 = randomUUID();
		const id2 = randomUUID();
		insertInference(id1, randomUUID());
		insertInference(id2, randomUUID());
		const handle = processorFor(first).start(10);
		try {
			await waitFor(() => first.calls === 2, {
				message: "second request waited behind the first stream",
			});
			expect(claimState(id1)).toBe("processing");
			expect(claimState(id2)).toBe("processing");
		} finally {
			handle.stop();
		}
	});

	it("answers a request with a retriable error after a restart between acknowledgement and first chunk", async () => {
		const backend = new GatedBackend();
		const id = randomUUID();
		const streamId = randomUUID();
		insertInference(id, streamId);
		// First executor claims the request and launches a stream that never
		// produces a chunk; the process then dies (no stop(), no terminal write).
		const crashed = processorFor(backend).start(10);
		await waitFor(() => backend.calls === 1, { message: "backend not invoked" });
		expect(claimState(id)).toBe("processing");
		expect(
			responses(streamId, "stream_chunk").filter((r) => !r.payload.includes('"chunks":[]')),
		).toHaveLength(0);
		ageClaimedInference(streamId);

		// Boot recovery leaves the claimed inference row alone.
		resetProcessingDurableWork(db, SITE, DEFERRED_ACK_KINDS);
		expect(claimState(id)).toBe("processing");

		// The restarted executor answers the request instead of re-running it.
		const restartedBackend = new GatedBackend();
		const restarted = processorFor(restartedBackend).start(10);
		try {
			const errors = responses(streamId, "error");
			expect(errors).toHaveLength(1);
			const payload = JSON.parse(errors[0].payload) as { error: string; retriable: boolean };
			expect(payload.retriable).toBe(true);
			expect(payload.error).toContain("executor restarted");
			expect(claimState(id)).toBe("consumed");
			await new Promise((r) => setTimeout(r, 60));
			expect(restartedBackend.calls).toBe(0);
			expect(responses(streamId, "stream_end")).toHaveLength(0);
		} finally {
			restarted.stop();
			crashed.stop();
		}
		// The dead executor's late shutdown write cannot add a second response.
		expect(responses(streamId, "error")).toHaveLength(1);
	});

	it("multipart: keeps the launching part claimed and answers it after a restart before first chunk", async () => {
		const backend = new GatedBackend();
		const requestId = randomUUID();
		const streamId = randomUUID();
		const serialized = JSON.stringify({
			threadId: "thread-1",
			model: "test-model",
			segments: [{ kind: "inline", message: { role: "user", content: "x".repeat(3000) } }],
			nowMs: 0,
		});
		const parts = splitInferenceRequest(serialized, requestId, 512);
		expect(parts.length).toBeGreaterThan(1);
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		for (const part of parts) {
			const now = new Date().toISOString();
			db.run(
				`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, stream_id, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at)
				 VALUES (?, ?, 'inference_part', ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
				[
					randomUUID(),
					SITE,
					requestId,
					`inference-part:${requestId}:${part.index}`,
					streamId,
					JSON.stringify(part),
					expiresAt,
					SITE,
					now,
					now,
				],
			);
		}
		const states = () =>
			(
				db
					.query(
						"SELECT claim_state FROM durable_work WHERE stream_id = ? AND kind = 'inference_part'",
					)
					.all(streamId) as Array<{ claim_state: string }>
			).map((r) => r.claim_state);

		const crashed = processorFor(backend).start(10);
		await waitFor(() => backend.calls === 1, { message: "multipart backend not invoked" });
		const launched = states();
		expect(launched.filter((s) => s === "processing")).toHaveLength(1);
		expect(launched.filter((s) => s === "consumed")).toHaveLength(parts.length - 1);
		const retained = db
			.query(
				"SELECT claim_token, retained_claim_token FROM durable_work WHERE stream_id = ? AND kind = 'inference_part' AND claim_state = 'processing'",
			)
			.get(streamId) as { claim_token: string; retained_claim_token: string | null } | null;
		if (!retained?.claim_token) throw new Error("expected retained multipart claim");
		expect(retained.retained_claim_token).toBe(retained.claim_token);
		ageClaimedInference(streamId);

		resetProcessingDurableWork(db, SITE, DEFERRED_ACK_KINDS);
		const restartedBackend = new GatedBackend();
		const restarted = processorFor(restartedBackend).start(10);
		try {
			const errors = db
				.query("SELECT payload FROM durable_work WHERE kind = 'error' AND ref_id = ?")
				.all(requestId) as Array<{ payload: string }>;
			expect(errors).toHaveLength(1);
			expect(JSON.parse(errors[0].payload).retriable).toBe(true);
			expect(states().every((s) => s === "consumed")).toBe(true);
			await new Promise((r) => setTimeout(r, 60));
			expect(restartedBackend.calls).toBe(0);
		} finally {
			restarted.stop();
			crashed.stop();
		}
	});

	function insertParts(requestId: string, streamId: string): number {
		const serialized = JSON.stringify({
			threadId: "thread-1",
			model: "test-model",
			segments: [{ kind: "inline", message: { role: "user", content: "x".repeat(3000) } }],
			nowMs: 0,
		});
		const parts = splitInferenceRequest(serialized, requestId, 512);
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		for (const part of parts) {
			const now = new Date().toISOString();
			db.run(
				`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, stream_id, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at)
				 VALUES (?, ?, 'inference_part', ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?)`,
				[
					randomUUID(),
					SITE,
					requestId,
					`inference-part:${requestId}:${part.index}`,
					streamId,
					JSON.stringify(part),
					expiresAt,
					SITE,
					now,
					now,
				],
			);
		}
		return parts.length;
	}

	const partStates = (streamId: string) =>
		(
			db
				.query(
					"SELECT claim_state FROM durable_work WHERE stream_id = ? AND kind = 'inference_part'",
				)
				.all(streamId) as Array<{ claim_state: string }>
		).map((r) => r.claim_state);

	it("multipart: answers a claim with unknown launch state after a restart instead of reassembling", async () => {
		const requestId = randomUUID();
		const streamId = randomUUID();
		const partCount = insertParts(requestId, streamId);
		expect(partCount).toBeGreaterThan(1);
		// A build that recorded neither the dispatch nor the retained generation
		// claimed this fragment, then the host upgraded: launch state is unknown.
		const claimed = claimLocalDurableWork(db, SITE, "inference_part");
		if (!claimed) throw new Error("expected claim");
		db.run(
			"UPDATE durable_work SET dispatch_claim_token = NULL, retained_claim_token = NULL WHERE id = ?",
			[claimed.id],
		);
		ageClaimedInference(streamId);
		resetProcessingDurableWork(db, SITE, DEFERRED_ACK_KINDS);

		const backend = new GatedBackend();
		const restarted = processorFor(backend).start(10);
		try {
			const errors = db
				.query("SELECT payload FROM durable_work WHERE kind = 'error' AND ref_id = ?")
				.all(requestId) as Array<{ payload: string }>;
			expect(errors).toHaveLength(1);
			const payload = JSON.parse(errors[0].payload) as { error: string; retriable: boolean };
			expect(payload.retriable).toBe(true);
			expect(payload.error).toContain("executor restarted");
			expect(claimState(claimed.id)).toBe("consumed");
			await new Promise((r) => setTimeout(r, 80));
			expect(backend.calls).toBe(0);
		} finally {
			restarted.stop();
		}
	});

	it("multipart: rolls back the restart error and acknowledgement if sibling retirement is interrupted", () => {
		const requestId = randomUUID();
		const streamId = randomUUID();
		const partCount = insertParts(requestId, streamId);
		const claimed = claimLocalDurableWork(db, SITE, "inference_part");
		if (!claimed) throw new Error("expected claim");
		db.run("UPDATE durable_work SET retained_claim_token = claim_token WHERE id = ?", [claimed.id]);
		ageClaimedInference(streamId);
		db.exec(`CREATE TEMP TRIGGER interrupt_sibling_retirement
			BEFORE UPDATE OF claim_state ON durable_work
			WHEN OLD.kind = 'inference_part' AND OLD.claim_state = 'pending'
			BEGIN SELECT RAISE(ABORT, 'interrupted sibling retirement'); END`);

		const bus = new TypedEventEmitter();
		const observations: Array<{ inTransaction: boolean; states: string[] }> = [];
		bus.on("durable_work:written", () => {
			observations.push({ inTransaction: db.inTransaction, states: partStates(streamId) });
		});
		setDurableWorkEventBus(bus);
		try {
			const backend = new GatedBackend();
			processorFor(backend).start(10).stop();
			expect(responses(streamId, "error")).toHaveLength(0);
			expect(claimState(claimed.id)).toBe("processing");
			expect(partStates(streamId).filter((state) => state === "pending")).toHaveLength(
				partCount - 1,
			);
			expect(observations).toHaveLength(0);

			db.exec("DROP TRIGGER interrupt_sibling_retirement");
			processorFor(backend).start(10).stop();
			expect(responses(streamId, "error")).toHaveLength(1);
			expect(observations).toEqual([
				{ inTransaction: false, states: Array(partCount).fill("consumed") },
			]);
			processorFor(backend).start(10).stop();
			expect(responses(streamId, "error")).toHaveLength(1);
			expect(observations).toHaveLength(1);
			expect(backend.calls).toBe(0);
		} finally {
			setDurableWorkEventBus(null);
		}
	});

	it("multipart: a cancel acknowledged before a crash still suppresses the launch after restart", async () => {
		const requestId = randomUUID();
		const streamId = randomUUID();
		const now = new Date().toISOString();
		const cancelId = randomUUID();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at)
			 VALUES (?, ?, 'cancel', ?, ?, '{}', ?, ?, ?, 'pending', 0, ?)`,
			[
				cancelId,
				SITE,
				requestId,
				`cancel:${cancelId}`,
				new Date(Date.now() + 60_000).toISOString(),
				SITE,
				now,
				now,
			],
		);
		// The first process acknowledges the cancel, holding it only in memory, then dies.
		const crashedBackend = new GatedBackend();
		const crashed = processorFor(crashedBackend).start(10);
		await waitFor(() => claimState(cancelId) === "consumed", { message: "cancel not consumed" });
		crashed.stop();

		// The parts land; one was claimed for dispatch before the crash and is
		// released for reassembly on restart.
		insertParts(requestId, streamId);
		const abandoned = claimLocalDurableWork(db, SITE, "inference_part");
		if (!abandoned) throw new Error("expected dispatch claim");
		ageClaimedInference(streamId);
		resetProcessingDurableWork(db, SITE, DEFERRED_ACK_KINDS);

		const backend = new GatedBackend();
		const restarted = processorFor(backend).start(10);
		try {
			await waitFor(() => partStates(streamId).every((s) => s === "consumed"), {
				message: "cancelled parts not retired",
			});
			await new Promise((r) => setTimeout(r, 80));
			expect(backend.calls).toBe(0);
			expect(responses(streamId, "stream_end")).toHaveLength(0);
		} finally {
			restarted.stop();
		}
	});

	it("single-row: a cancel acknowledged before a crash still suppresses the launch after restart", async () => {
		const id = randomUUID();
		const streamId = randomUUID();
		const now = new Date().toISOString();
		const cancelId = randomUUID();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, ref_id, idempotency_key, payload, expires_at, source_site, received_at, claim_state, attempt_count, created_at, consumed_at)
			 VALUES (?, ?, 'cancel', ?, ?, '{}', ?, ?, ?, 'consumed', 1, ?, ?)`,
			[
				cancelId,
				SITE,
				id,
				`cancel:${cancelId}`,
				new Date(Date.now() + 60_000).toISOString(),
				SITE,
				now,
				now,
				now,
			],
		);
		insertInference(id, streamId);
		const backend = new GatedBackend();
		const restarted = processorFor(backend).start(10);
		try {
			await waitFor(() => claimState(id) === "consumed", { message: "request not retired" });
			await new Promise((r) => setTimeout(r, 60));
			expect(backend.calls).toBe(0);
		} finally {
			restarted.stop();
		}
	});
});

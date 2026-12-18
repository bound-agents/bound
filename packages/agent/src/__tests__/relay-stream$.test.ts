import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertDurableWork } from "@bound/core";
import type { StreamChunk } from "@bound/llm";
import { isRouteFailure, isTransientLLMError } from "@bound/loop";
import { setTraceExporter, TypedEventEmitter } from "@bound/shared";
import { lastValueFrom, Subject, tap } from "rxjs";
import { createRelayStream$, getRelayAttemptInfo } from "../relay-stream$";

const mockLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

function createTestDb(): { db: Database } {
	// In-memory: every test passes `db` directly and never reopens it from a path.
	// A file-backed DB per test cost seconds per test on Windows (NTFS + Defender + WAL).
	const db = new Database(":memory:");
	applySchema(db);
	// Post-N+1: routeRelayRequest requires the target (and, for a spoke, the hub
	// hop) to advertise work_spool_capable, else it returns a typed routing error
	// with no legacy fallback. Register the hosts these tests relay to as capable
	// so the durable spool route is taken.
	for (const siteId of ["spoke-1", "spoke-2", "spoke-3"]) {
		db.run(
			`INSERT INTO hosts (site_id, host_name, online_at, modified_at, work_spool_capable, deleted)
			 VALUES (?, ?, ?, ?, 1, 0)
			 ON CONFLICT(site_id) DO UPDATE SET work_spool_capable = 1, deleted = 0`,
			[siteId, `${siteId}.local`, new Date().toISOString(), new Date().toISOString()],
		);
	}
	return { db };
}

function cleanup(db: Database): void {
	try {
		db.close();
	} catch (_e) {
		/* already closed */
	}
}

function getStreamIdFromOutbox(db: Database): string {
	// Scope to producer-written inference REQUEST rows: response rows (chunks/end)
	// share the same stream_id but arrive later, so an unscoped newest-row read
	// would return a heartbeat chunk's stream instead of the latest request's.
	const row = db
		.prepare(
			"SELECT stream_id FROM durable_work WHERE stream_id IS NOT NULL AND kind = 'inference' ORDER BY created_at DESC LIMIT 1",
		)
		.get() as { stream_id: string } | null;
	if (!row) throw new Error("No durable_work inference entry with a stream_id found");
	return row.stream_id;
}

// Post-N+1: stream responses ride the durable_work spool. A chunk/end response
// is a durable row targeted at self, keyed stream:<streamId>:<seq>, that the
// reducer's union-aware consumer claims and folds. This helper writes such a
// row directly to exercise the consumer without a live target host.
function insertRelayInboxEntry(
	db: Database,
	opts: {
		id: string;
		sourceSiteId: string;
		kind: string;
		streamId: string;
		payload: string;
	},
) {
	// Derive a stable seq from the payload so redelivered rows dedupe on the
	// (kind, idempotency_key) fence, matching production's stream:<id>:<seq> key.
	let seq = 0;
	try {
		seq = (JSON.parse(opts.payload) as { seq?: number }).seq ?? 0;
	} catch {
		/* non-JSON payload: seq stays 0 */
	}
	db.prepare(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, received_at, stream_id, source_site)
		 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
	).run(
		opts.id,
		"hub",
		opts.kind,
		opts.payload,
		`stream:${opts.streamId}:${opts.kind}:${seq}`,
		new Date().toISOString(),
		new Date(Date.now() + 300_000).toISOString(),
		new Date().toISOString(),
		opts.streamId,
		opts.sourceSiteId,
	);
}

const eligibleHostFixture = (siteId: string, hostName: string) => ({
	site_id: siteId,
	host_name: hostName,
	sync_url: null,
	online_at: new Date().toISOString(),
	modified_at: new Date().toISOString(),
});

/**
 * Poll until `predicate` is true or the timeout elapses. Used in timing tests
 * to wait for an asynchronous condition (e.g. a relay timeout's downstream
 * outbox write) deterministically, rather than sleeping a fixed wall-clock
 * interval. A fixed sleep assumes the condition completes within a fixed
 * budget, which races on a loaded CI runner; polling proceeds the moment the
 * condition holds and only fails if it never does.
 */
async function pollUntil(
	predicate: () => boolean,
	opts: { timeoutMs: number; intervalMs: number },
): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > opts.timeoutMs) {
			throw new Error(`pollUntil timed out after ${opts.timeoutMs}ms`);
		}
		await new Promise((r) => setTimeout(r, opts.intervalMs));
	}
}

const payloadFixture = {
	model: "test-model",
	segments: [{ role: "user" as const, content: "hello" }].map((m) => ({
		kind: "inline" as const,
		message: m,
	})),
	nowMs: 0,
};

describe("createRelayStream$", () => {
	let db: Database;

	afterEach(async () => {
		cleanup(db);
	});

	it("AC1.1: Sequential chunks emitted immediately", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		for (let seq = 0; seq < 3; seq++) {
			insertRelayInboxEntry(db, {
				id: `entry-${seq}`,
				sourceSiteId: remoteHost,
				kind: "stream_chunk",
				streamId,
				payload: JSON.stringify({
					seq,
					chunks: [{ type: "text_delta", text: String.fromCharCode(97 + seq) }],
				}),
			});
		}

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 2, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		expect(chunks.length).toBe(3);
		expect(chunks[0]).toEqual({ type: "text_delta", text: "a" });
		expect(chunks[1]).toEqual({ type: "text_delta", text: "b" });
		expect(chunks[2]).toEqual({ type: "text_delta", text: "c" });
	});

	it("AC1.2: Out-of-order chunks reordered correctly", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		const sequences = [0, 2, 1];
		for (const seq of sequences) {
			insertRelayInboxEntry(db, {
				id: `entry-${seq}`,
				sourceSiteId: remoteHost,
				kind: "stream_chunk",
				streamId,
				payload: JSON.stringify({
					seq,
					chunks: [{ type: "text_delta", text: String.fromCharCode(97 + seq) }],
				}),
			});
		}

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 2, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		expect(chunks.length).toBe(3);
		expect(chunks[0]).toEqual({ type: "text_delta", text: "a" });
		expect(chunks[1]).toEqual({ type: "text_delta", text: "b" });
		expect(chunks[2]).toEqual({ type: "text_delta", text: "c" });
	});

	it("AC1.3: Normal completion on stream_end", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";
		let completed = false;

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$, { defaultValue: undefined }).then(() => {
			completed = true;
		});

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		insertRelayInboxEntry(db, {
			id: "entry-0",
			sourceSiteId: remoteHost,
			kind: "stream_chunk",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "a" }] }),
		});

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;
		expect(completed).toBe(true);
	});

	it("AC1.9: Metadata capture on first chunk", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const metadataRef: { hostName?: string; firstChunkLatencyMs?: number } = {};
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			metadataRef,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$, { defaultValue: undefined });

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		insertRelayInboxEntry(db, {
			id: "entry-0",
			sourceSiteId: remoteHost,
			kind: "stream_chunk",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "a" }] }),
		});

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		expect(metadataRef.hostName).toBe("spoke-1.local");
		expect(typeof metadataRef.firstChunkLatencyMs).toBe("number");
		expect(metadataRef.firstChunkLatencyMs).toBeGreaterThanOrEqual(0);
	});

	it("AC1.10: Two-host failover when first host times out, second succeeds", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHosts = ["spoke-1", "spoke-2"];

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[
				eligibleHostFixture(remoteHosts[0], "spoke-1.local"),
				eligibleHostFixture(remoteHosts[1], "spoke-2.local"),
			] as any,
			aborted$,
			undefined,
			// spoke-1's inactivity timer (perHostTimeoutMs) must expire to force the
			// failover, so keep it short. But once we switch to spoke-2 the test still
			// has to observe the second inference row, build the reply, and let the
			// reducer consume it — none of which is bounded by a tight deadline on a
			// loaded runner. firstTokenTimeoutMs is what actually fires the failover
			// after spoke-1 produces nothing; give the per-host inactivity clock ample
			// headroom so spoke-2's reply is never raced by its own timer.
			{ perHostTimeoutMs: 1000, firstTokenTimeoutMs: 300, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});

		await subscribed;

		// Capture spoke-1's inference stream id so the second-row query can exclude it.
		const firstStreamId = getStreamIdFromOutbox(db);

		// spoke-1 never produces a first token; its firstTokenTimeoutMs expires and
		// the stream fails over to spoke-2, writing a SECOND 'inference' durable_work
		// row (plus a 'cancel' row for spoke-1). Poll for that second inference row
		// instead of sleeping. This test covers failover semantics, not a scheduling
		// deadline, so the poll budget is generous.
		await pollUntil(
			() =>
				(
					db.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'").get() as {
						cnt: number;
					}
				).cnt >= 2,
			{ timeoutMs: 5000, intervalMs: 25 },
		);

		// Select the SECOND inference row explicitly. The prior query was
		// `ORDER BY created_at DESC LIMIT 1` with no kind filter, which was flaky:
		// the spoke-1 failover writes a 'cancel' row (stream_id = NULL) at nearly the
		// same instant as spoke-2's inference row, created_at is ISO millisecond
		// precision, and on a loaded runner the two land in the same millisecond. The
		// tie made DESC return an arbitrary row; when it returned the cancel row,
		// stream_id was NULL, the `=== firstStreamId` guard did not catch it (NULL !==
		// a UUID), and the reply was inserted against a dead stream id — spoke-2 then
		// timed out and the whole stream errored `all 2 eligible host(s) timed out`.
		// Fix: filter to kind = 'inference' AND a different stream_id, and order on
		// rowid (strictly monotonic, no millisecond ties).
		const secondEntry = db
			.prepare(
				"SELECT stream_id FROM durable_work WHERE kind = 'inference' AND stream_id != ? ORDER BY rowid DESC LIMIT 1",
			)
			.get(firstStreamId) as { stream_id: string } | null;
		if (!secondEntry || secondEntry.stream_id === firstStreamId) {
			throw new Error("Second outbox entry not found");
		}
		const secondStreamId = secondEntry.stream_id;

		// Verify we have exactly 2 inference outbox entries (plus a cancel for first host timeout)
		const inferenceOutbox = db
			.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'")
			.get() as { cnt: number };
		expect(inferenceOutbox.cnt).toBe(2);

		// Now insert response for second host (first host has timed out and won't be responded to)
		insertRelayInboxEntry(db, {
			id: "entry-0",
			sourceSiteId: remoteHosts[1],
			kind: "stream_chunk",
			streamId: secondStreamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "success" }] }),
		});

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHosts[1],
			kind: "stream_end",
			streamId: secondStreamId,
			payload: JSON.stringify({ seq: 0, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: secondStreamId, kind: "stream_chunk" as const });

		await done;

		expect(chunks.length).toBe(1);
		expect(chunks[0]).toEqual({ type: "text_delta", text: "success" });
	});

	it("AC1.11: Single host timeout errors with correct message", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 150, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		let error: Error | null = null;
		const done = lastValueFrom(stream$, { defaultValue: undefined })
			.then(() => undefined)
			.catch((err) => {
				error = err;
			});

		await subscribed;
		const _streamId = getStreamIdFromOutbox(db);

		// Wait for timeout
		await new Promise<void>((resolve) => setTimeout(resolve, 250));

		// Don't insert any responses - just let it timeout
		await done;

		expect(error).toBeDefined();
		expect(error?.message).toContain(`1 route attempt(s) across 1 distinct host(s) timed out`);
		expect(error?.message).toContain(_streamId);
	});

	it("AC1.12: Host returning error propagates error message", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		let error: Error | null = null;
		const done = lastValueFrom(stream$, { defaultValue: undefined })
			.then(() => undefined)
			.catch((err) => {
				error = err;
			});

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		// Insert error entry
		insertRelayInboxEntry(db, {
			id: "error-entry",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "Model not found", retriable: false }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });

		await done;

		expect(error).toBeDefined();
		expect(error?.message).toContain("Model not found");
	});

	it("fails over at the first-token deadline despite heartbeats and empty text", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const hosts = [
			eligibleHostFixture("spoke-1", "spoke-1.local"),
			eligibleHostFixture("spoke-2", "spoke-2.local"),
		] as any;
		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			hosts,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 500, firstTokenTimeoutMs: 80, pollIntervalMs: 10 },
		);
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		const firstStreamId = getStreamIdFromOutbox(db);
		const keepAlive = (seq: number) => {
			insertRelayInboxEntry(db, {
				id: `heartbeat-${seq}`,
				sourceSiteId: "spoke-1",
				kind: "stream_chunk",
				streamId: firstStreamId,
				payload: JSON.stringify({
					seq,
					chunks: seq % 2 === 0 ? [{ type: "text", content: "" }] : [],
				}),
			});
			eventBus.emit("relay:inbox", { stream_id: firstStreamId, kind: "stream_chunk" as const });
		};
		keepAlive(0);
		let seq = 1;
		const heartbeatTimer = setInterval(() => keepAlive(seq++), 20);
		try {
			await pollUntil(
				() =>
					db
						.query<{ count: number }, []>(
							"SELECT COUNT(*) AS count FROM durable_work WHERE kind = 'inference'",
						)
						.get()?.count === 2,
				{ timeoutMs: 300, intervalMs: 5 },
			);
		} catch (error) {
			aborted$.next();
			await done;
			throw error;
		} finally {
			clearInterval(heartbeatTimer);
		}
		const secondStreamId = getStreamIdFromOutbox(db);
		insertRelayInboxEntry(db, {
			id: "real-0",
			sourceSiteId: "spoke-2",
			kind: "stream_chunk",
			streamId: secondStreamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "fallback" }] }),
		});
		insertRelayInboxEntry(db, {
			id: "end-1",
			sourceSiteId: "spoke-2",
			kind: "stream_end",
			streamId: secondStreamId,
			payload: JSON.stringify({ seq: 1, chunks: [] }),
		});
		eventBus.emit("relay:inbox", { stream_id: secondStreamId, kind: "stream_chunk" as const });
		await done;
		expect(chunks).toEqual([{ type: "text_delta", text: "fallback" }]);
	});

	it("AC1.4: Only first host is tried when it succeeds immediately", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		const subscribed = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});

		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});

		await subscribed;
		const streamId = getStreamIdFromOutbox(db);

		// Insert successful response from the host
		insertRelayInboxEntry(db, {
			id: "entry-0",
			sourceSiteId: remoteHost,
			kind: "stream_chunk",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "success" }] }),
		});

		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [] }),
		});

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		// Verify response was delivered
		expect(chunks.length).toBe(1);
		expect(chunks[0]).toEqual({ type: "text_delta", text: "success" });

		// Verify exactly one inference outbox entry was created when host succeeds
		const outbox = db
			.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'")
			.get() as { cnt: number };
		expect(outbox.cnt).toBe(1);
	});

	it("#494: host 0 completing on stream_end never dispatches to host 1", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[
				eligibleHostFixture("spoke-1", "spoke-1.local"),
				eligibleHostFixture("spoke-2", "spoke-2.local"),
				eligibleHostFixture("spoke-3", "spoke-3.local"),
			] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, firstTokenTimeoutMs: 5000, pollIntervalMs: 20 },
		);

		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const streamId = getStreamIdFromOutbox(db);

		insertRelayInboxEntry(db, {
			id: "entry-0",
			sourceSiteId: "spoke-1",
			kind: "stream_chunk",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "host0" }] }),
		});
		insertRelayInboxEntry(db, {
			id: "stream-end",
			sourceSiteId: "spoke-1",
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 1, chunks: [] }),
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;
		// Give a wrongly-advancing failover time to dispatch to the next host.
		await new Promise((resolve) => setTimeout(resolve, 100));

		expect(chunks).toEqual([{ type: "text_delta", text: "host0" }]);
		const requests = db
			.prepare("SELECT target_site_id FROM durable_work WHERE kind IN ('inference', 'cancel')")
			.all() as Array<{ target_site_id: string }>;
		expect(requests.map((row) => row.target_site_id)).toEqual(["spoke-1"]);
	});

	it("#494: abort during host 0 does not advance to host 1", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[
				eligibleHostFixture("spoke-1", "spoke-1.local"),
				eligibleHostFixture("spoke-2", "spoke-2.local"),
			] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, firstTokenTimeoutMs: 5000, pollIntervalMs: 20 },
		);

		const done = lastValueFrom(stream$, { defaultValue: undefined });
		await new Promise((resolve) => setTimeout(resolve, 20));
		aborted$.next();
		await done;
		await new Promise((resolve) => setTimeout(resolve, 50));

		const rows = db
			.prepare("SELECT kind, target_site_id FROM durable_work ORDER BY rowid")
			.all() as Array<{ kind: string; target_site_id: string }>;
		expect(rows).toEqual([
			{ kind: "inference", target_site_id: "spoke-1" },
			{ kind: "cancel", target_site_id: "spoke-1" },
		]);
	});

	it("#494: zero eligible hosts errors immediately", async () => {
		({ db } = createTestDb());
		const stream$ = createRelayStream$(
			{ db, eventBus: new TypedEventEmitter(), siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[],
			new Subject<void>(),
		);
		await expect(lastValueFrom(stream$, { defaultValue: undefined })).rejects.toThrow(
			"no eligible routes",
		);
	});

	it("splits an oversized inference request into relay-safe parts", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";
		const maxPayloadBytes = 512;
		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger, maxPayloadBytes },
			{
				...payloadFixture,
				segments: [
					{ kind: "inline" as const, message: { role: "user", content: "電".repeat(4000) } },
				],
			} as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 100, firstTokenTimeoutMs: 100, pollIntervalMs: 20 },
		);
		await lastValueFrom(stream$, { defaultValue: undefined }).catch(() => undefined);
		const rows = db
			.prepare(
				"SELECT kind, ref_id, stream_id, payload FROM durable_work WHERE kind = 'inference_part'",
			)
			.all() as Array<{ kind: string; ref_id: string; stream_id: string; payload: string }>;
		expect(rows.length).toBeGreaterThan(1);
		expect(new Set(rows.map((row) => row.ref_id)).size).toBe(1);
		expect(new Set(rows.map((row) => row.stream_id)).size).toBe(1);
		for (const row of rows) {
			expect(new TextEncoder().encode(row.payload).byteLength).toBeLessThanOrEqual(maxPayloadBytes);
		}
		expect(
			(
				db.prepare("SELECT COUNT(*) AS count FROM durable_work WHERE kind = 'inference'").get() as {
					count: number;
				}
			).count,
		).toBe(0);
	});

	it("stamps every part of one oversized request with the same expires_at", async () => {
		// The receiver's handleInferencePart rejects a sibling whose envelope
		// (source_site, stream_id, expires_at) differs from the triggering part. Inserting
		// ~2 MiB parts takes milliseconds each, so a per-part clock read drifts expires_at.
		// Tick the wall clock forward on every read to make that drift deterministic.
		({ db } = createTestDb());
		const RealDate = Date;
		let tick = 0;
		class TickingDate extends RealDate {
			constructor(...args: unknown[]) {
				if (args.length === 0) super(RealDate.now() + tick++);
				else super(...(args as [string]));
			}
		}
		globalThis.Date = TickingDate as DateConstructor;
		try {
			const eventBus = new TypedEventEmitter();
			const aborted$ = new Subject<void>();
			const stream$ = createRelayStream$(
				{ db, eventBus, siteId: "hub", logger: mockLogger, maxPayloadBytes: 512 },
				{
					...payloadFixture,
					segments: [
						{ kind: "inline" as const, message: { role: "user", content: "電".repeat(4000) } },
					],
				} as any,
				[eligibleHostFixture("spoke-1", "spoke-1.local")] as any,
				aborted$,
				undefined,
				{ perHostTimeoutMs: 100, firstTokenTimeoutMs: 100, pollIntervalMs: 20 },
			);
			await lastValueFrom(stream$, { defaultValue: undefined }).catch(() => undefined);
		} finally {
			globalThis.Date = RealDate;
		}
		const rows = db
			.prepare(
				"SELECT expires_at, source_site, stream_id FROM durable_work WHERE kind = 'inference_part' AND claim_state != 'dead_letter'",
			)
			.all() as Array<{ expires_at: string; source_site: string; stream_id: string }>;
		expect(rows.length).toBeGreaterThan(1);
		expect(new Set(rows.map((row) => row.expires_at)).size).toBe(1);
		expect(new Set(rows.map((row) => row.source_site)).size).toBe(1);
		expect(new Set(rows.map((row) => row.stream_id)).size).toBe(1);
	});
});
describe("createRelayStream$ — host-scoped error failover (#510/#511)", () => {
	let db: Database;
	afterEach(() => cleanup(db));

	async function secondStreamIdAfter(database: Database, firstStreamId: string): Promise<string> {
		await pollUntil(
			() =>
				(
					database
						.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'")
						.get() as { cnt: number }
				).cnt >= 2,
			{ timeoutMs: 5000, intervalMs: 25 },
		);
		const row = database
			.prepare(
				"SELECT stream_id FROM durable_work WHERE kind = 'inference' AND stream_id != ? ORDER BY rowid DESC LIMIT 1",
			)
			.get(firstStreamId) as { stream_id: string } | null;
		if (!row) throw new Error("second inference row not found");
		return row.stream_id;
	}

	async function runFailover(
		errorPayload: Record<string, unknown>,
		opts: { chunkBeforeError?: boolean; hosts?: number; expectFailover?: boolean } = {},
	): Promise<{ chunks: StreamChunk[]; error: Error | null; inferenceRows: number }> {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const hostIds = ["spoke-1", "spoke-2"].slice(0, opts.hosts ?? 2);
		const chunks: StreamChunk[] = [];
		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			hostIds.map((id) => eligibleHostFixture(id, `${id}.local`)) as any,
			new Subject<void>(),
			undefined,
			{ perHostTimeoutMs: 10_000, firstTokenTimeoutMs: 10_000, pollIntervalMs: 25 },
		);
		let error: Error | null = null;
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		}).catch((err) => {
			error = err;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const firstStreamId = getStreamIdFromOutbox(db);
		if (opts.chunkBeforeError) {
			insertRelayInboxEntry(db, {
				id: "first-chunk",
				sourceSiteId: hostIds[0],
				kind: "stream_chunk",
				streamId: firstStreamId,
				payload: JSON.stringify({ seq: 0, chunks: [{ type: "text", content: "partial" }] }),
			});
			eventBus.emit("relay:inbox", { stream_id: firstStreamId, kind: "stream_chunk" as const });
			await pollUntil(() => chunks.length > 0, { timeoutMs: 5000, intervalMs: 10 });
		}
		insertRelayInboxEntry(db, {
			id: "first-error",
			sourceSiteId: hostIds[0],
			kind: "error",
			streamId: firstStreamId,
			payload: JSON.stringify(errorPayload),
		});
		eventBus.emit("relay:inbox", { stream_id: firstStreamId, kind: "error" as const });

		if (hostIds.length > 1 && !opts.chunkBeforeError && opts.expectFailover !== false) {
			const secondStreamId = await secondStreamIdAfter(db, firstStreamId);
			insertRelayInboxEntry(db, {
				id: "second-end",
				sourceSiteId: hostIds[1],
				kind: "stream_end",
				streamId: secondStreamId,
				payload: JSON.stringify({ seq: 0, chunks: [{ type: "text", content: "from spoke-2" }] }),
			});
			eventBus.emit("relay:inbox", { stream_id: secondStreamId, kind: "stream_end" as const });
		}
		await done;
		const inferenceRows = (
			db.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'").get() as {
				cnt: number;
			}
		).cnt;
		return { chunks, error, inferenceRows };
	}

	it("fails over to the next host on a retriable executor-shutdown error", async () => {
		const result = await runFailover({ error: "executor shutting down", retriable: true });
		expect(result.error).toBeNull();
		expect(result.inferenceRows).toBe(2);
		expect(result.chunks).toEqual([{ type: "text", content: "from spoke-2" }]);
	});

	it("fails over to the next host on 'Model not available on this host' (host-scoped miss)", async () => {
		const result = await runFailover({
			error: "Model not available on this host: test-model",
			retriable: false,
		});
		expect(result.error).toBeNull();
		expect(result.inferenceRows).toBe(2);
		expect(result.chunks).toEqual([{ type: "text", content: "from spoke-2" }]);
	});

	it("surfaces the host-scoped error itself when no further host remains", async () => {
		const result = await runFailover(
			{ error: "Model not available on this host: test-model", retriable: false },
			{ hosts: 1 },
		);
		expect(result.error?.message).toBe("Model not available on this host: test-model");
		expect(result.inferenceRows).toBe(1);
	});

	it("does not fail over once a chunk from the failing host reached downstream", async () => {
		const result = await runFailover(
			{ error: "executor shutting down", retriable: true },
			{ chunkBeforeError: true },
		);
		expect(result.error?.message).toBe("executor shutting down");
		expect(result.inferenceRows).toBe(1);
		expect(result.chunks).toEqual([{ type: "text", content: "partial" }]);
	});

	it("does not fail over on a provider error carrying typed metadata", async () => {
		const result = await runFailover(
			{ error: "rate limited", retriable: true, provider: "bedrock", status_code: 429 },
			{ expectFailover: false },
		);
		// The provider error ends the turn on host 0; host 1 is never contacted.
		expect(result.error?.message).toBe("rate limited");
		expect(result.inferenceRows).toBe(1);
	});

	it("does not retry or fail over on a non-retriable modality mismatch", async () => {
		const result = await runFailover(
			{
				error: 'Model "fetch failed" on this host is not a chat model',
				retriable: false,
				code: "inference_modality_mismatch",
			},
			{ expectFailover: false },
		);
		expect(result.error?.message).toContain("not a chat model");
		expect(result.inferenceRows).toBe(1);
		expect(isRouteFailure(result.error)).toBe(false);
		expect(isTransientLLMError(result.error)).toBe(false);
	});

	it("attaches the delivered flag and attempted route keys to a post-output error", async () => {
		const result = await runFailover(
			{ error: "executor shutting down", retriable: true },
			{ chunkBeforeError: true },
		);
		const info = getRelayAttemptInfo(result.error);
		expect(info?.delivered).toBe(true);
		// Only host 0 was dispatched to; host 1 stays untried.
		expect(info?.attemptedRouteKeys).toEqual(["site:spoke-1"]);
	});

	it("correlates two timed-out routes on one host by distinct stream IDs", async () => {
		({ db } = createTestDb());
		const enqueueLogs: unknown[] = [];
		const logger = {
			...mockLogger,
			info: (message: string, fields: unknown) => {
				if (message === "RELAY_STREAM: request enqueued") enqueueLogs.push(fields);
			},
		};
		const stream$ = createRelayStream$(
			{ db, eventBus: new TypedEventEmitter(), siteId: "hub", logger },
			payloadFixture as any,
			[
				{ ...eligibleHostFixture("spoke-1", "spoke-1.local"), routeId: "spoke-1:p:m" },
				{ ...eligibleHostFixture("spoke-1", "spoke-1.local"), routeId: "spoke-1:q:m" },
			] as any,
			new Subject<void>(),
			undefined,
			{
				perHostTimeoutMs: 1000,
				firstTokenTimeoutMs: 60,
				pollIntervalMs: 20,
				taskId: "task-id",
				wakeupMessageId: "wakeup-id",
			},
		);
		let error: unknown = null;
		await lastValueFrom(stream$, { defaultValue: undefined }).catch((err) => {
			error = err;
		});
		const streams = db
			.query<{ stream_id: string; payload: string }, []>(
				"SELECT stream_id, payload FROM durable_work WHERE kind = 'inference'",
			)
			.all();
		expect(new Set(streams.map((row) => row.stream_id)).size).toBe(2);
		expect(streams.map(({ payload }) => JSON.parse(payload).route_id).sort()).toEqual([
			"spoke-1:p:m",
			"spoke-1:q:m",
		]);
		expect((error as Error).message).toContain(
			"2 route attempt(s) across 1 distinct host(s) timed out",
		);
		for (const { stream_id } of streams) {
			expect((error as Error).message).toContain(stream_id);
			expect(enqueueLogs).toContainEqual(
				expect.objectContaining({
					streamId: stream_id,
					targetSiteId: "spoke-1",
					taskId: "task-id",
					wakeupMessageId: "wakeup-id",
				}),
			);
		}
		const info = getRelayAttemptInfo(error);
		expect(info).toMatchObject({
			attemptedRouteKeys: ["spoke-1:p:m", "spoke-1:q:m"],
			delivered: false,
			exhausted: true,
		});
		// Each timed-out route keeps its own stream, stage, and transport class.
		expect(info?.outcomes.map((o) => [o.routeKey, o.stage, o.errorKind, o.delivered])).toEqual([
			["spoke-1:p:m", "before-response", "transport", false],
			["spoke-1:q:m", "before-response", "transport", false],
		]);
		expect(new Set(info?.outcomes.map((o) => o.streamId)).size).toBe(2);
	});

	it("does not advance to another host when a host times out after delivering output", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const chunks: StreamChunk[] = [];
		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[
				eligibleHostFixture("spoke-1", "spoke-1.local"),
				eligibleHostFixture("spoke-2", "spoke-2.local"),
			] as any,
			new Subject<void>(),
			undefined,
			{ perHostTimeoutMs: 150, firstTokenTimeoutMs: 5000, pollIntervalMs: 20 },
		);
		let error: unknown = null;
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		}).catch((err) => {
			error = err;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const firstStreamId = getStreamIdFromOutbox(db);
		insertRelayInboxEntry(db, {
			id: "first-chunk",
			sourceSiteId: "spoke-1",
			kind: "stream_chunk",
			streamId: firstStreamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text", content: "partial" }] }),
		});
		eventBus.emit("relay:inbox", { stream_id: firstStreamId, kind: "stream_chunk" as const });
		// spoke-1 then goes silent past the per-chunk inactivity deadline.
		await done;
		const inferenceRows = (
			db.prepare("SELECT COUNT(*) as cnt FROM durable_work WHERE kind = 'inference'").get() as {
				cnt: number;
			}
		).cnt;
		expect(chunks).toEqual([{ type: "text", content: "partial" }]);
		expect(inferenceRows).toBe(1);
		expect((error as Error).message).toContain("after streaming output");
		expect((error as Error).message).toContain(firstStreamId);
		expect(getRelayAttemptInfo(error)).toMatchObject({
			attemptedRouteKeys: ["site:spoke-1"],
			delivered: true,
			exhausted: false,
		});
		expect(getRelayAttemptInfo(error)?.outcomes).toMatchObject([
			{ routeKey: "site:spoke-1", stage: "after-output", delivered: true },
		]);
	});
});

describe("createRelayStream$ — 4D-D durable chunk union", () => {
	let db: Database;

	afterEach(async () => {
		cleanup(db);
	});

	// The reducer reads the UNION of legacy relay_inbox chunk rows and pending
	// durable chunk rows targeted at self for its stream_id, folding both through
	// the same seq-dedup loop and consuming durable rows exactly-once.
	function insertDurableChunk(
		database: Database,
		opts: {
			id: string;
			kind: string;
			streamId: string;
			target: string;
			source: string;
			seq: number;
			chunks: unknown[];
		},
	): void {
		const now = new Date().toISOString();
		database
			.prepare(
				`
				INSERT INTO durable_work
				(id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, stream_id, source_site)
				VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
			`,
			)
			.run(
				opts.id,
				opts.target,
				opts.kind,
				JSON.stringify({ seq: opts.seq, chunks: opts.chunks }),
				`stream:${opts.streamId}:${opts.seq}`,
				now,
				opts.streamId,
				opts.source,
			);
	}

	it("folds durable chunk rows through seq-dedup and consumes them, completing on durable stream_end", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";
		const siteId = "hub";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId, logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		await new Promise((resolve) => setTimeout(resolve, 20));
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		const streamId = getStreamIdFromOutbox(db);

		for (let seq = 0; seq < 3; seq++) {
			insertDurableChunk(db, {
				id: `dur-chunk-${seq}`,
				kind: "stream_chunk",
				streamId,
				target: siteId,
				source: remoteHost,
				seq,
				chunks: [{ type: "text_delta", text: String.fromCharCode(97 + seq) }],
			});
		}
		insertDurableChunk(db, {
			id: "dur-stream-end",
			kind: "stream_end",
			streamId,
			target: siteId,
			source: remoteHost,
			seq: 3,
			chunks: [],
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		expect(chunks.map((c) => (c as { text: string }).text)).toEqual(["a", "b", "c"]);
		const leftover = db
			.prepare(
				"SELECT COUNT(*) AS count FROM durable_work WHERE stream_id = ? AND kind IN ('stream_chunk', 'stream_end') AND claim_state != 'consumed'",
			)
			.get(streamId) as { count: number };
		expect(leftover.count).toBe(0);
	});

	it("a redelivered durable chunk (same seq) does not duplicate output", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";
		const siteId = "hub";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId, logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		await new Promise((resolve) => setTimeout(resolve, 20));
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		const streamId = getStreamIdFromOutbox(db);

		// seq 0 folded and consumed. Model a redelivered transfer via insertDurableWork
		// (the receiver's INSERT OR IGNORE), which is fenced by (kind, idempotency_key):
		// only one row for stream:<id>:0 ever exists, so the consumer emits "a" once.
		insertDurableChunk(db, {
			id: "dur-chunk-0",
			kind: "stream_chunk",
			streamId,
			target: siteId,
			source: remoteHost,
			seq: 0,
			chunks: [{ type: "text_delta", text: "a" }],
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });
		await new Promise((resolve) => setTimeout(resolve, 120));

		// A redelivered transfer of the SAME logical chunk: fresh id, identical
		// (kind, idempotency_key). insertDurableWork's INSERT OR IGNORE fences it.
		const redelivered = insertDurableWork(db, {
			id: "dur-chunk-0-redelivered",
			target_site_id: siteId,
			kind: "stream_chunk",
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "a" }] }),
			idempotency_key: `stream:${streamId}:0`,
			stream_id: streamId,
			source_site: remoteHost,
		});
		expect(redelivered).toBe(false); // fence held — no second row for seq 0
		insertDurableChunk(db, {
			id: "dur-stream-end",
			kind: "stream_end",
			streamId,
			target: siteId,
			source: remoteHost,
			seq: 1,
			chunks: [],
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		expect(chunks.map((c) => (c as { text: string }).text)).toEqual(["a"]);
	});

	it("a chunk crash before ack boot-resets the row; re-fold yields no duplicates and no gaps", async () => {
		// OBJECTION 2 crash-window: the required order is claim → deliver → ack. A chunk
		// row is CLAIMED while folding, but its ack is deferred until AFTER its content is
		// emitted downstream. This test drives the recovery property directly: emit seq 0
		// and 1, simulate a crash before their acks (boot-reset processing → pending), then
		// re-fold. seq-dedup (nextExpectedSeq guard) must suppress the replayed seqs, so
		// downstream output has NO duplicates and NO gaps.
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";
		const siteId = "hub";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId, logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		await new Promise((resolve) => setTimeout(resolve, 20));
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		const streamId = getStreamIdFromOutbox(db);

		// Deliver seq 0 and seq 1; the reducer folds, emits, and (post-emission) acks.
		for (let seq = 0; seq < 2; seq++) {
			insertDurableChunk(db, {
				id: `dur-recover-${seq}`,
				kind: "stream_chunk",
				streamId,
				target: siteId,
				source: remoteHost,
				seq,
				chunks: [{ type: "text_delta", text: String.fromCharCode(97 + seq) }],
			});
		}
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });
		// Wait until both seqs have been emitted downstream.
		await pollUntil(() => chunks.length >= 2, { timeoutMs: 2000, intervalMs: 20 });

		// CRASH WINDOW: model a crash between emission and ack. The pipeline acks each
		// seq to 'consumed' only AFTER emitting it downstream; a crash in that window
		// leaves the ack unwritten. Boot recovery would find the row still claimable and
		// re-present it. We model that directly: force the two already-emitted rows back
		// to 'pending' (the state a lost ack + boot reset yields) and re-fire the poll.
		// If the consumer re-emitted them, output would gain duplicates. It must not:
		// nextExpectedSeq has already advanced past seq 0 and 1, so seq-dedup suppresses
		// the replay and simply re-settles the rows.
		db.run(
			"UPDATE durable_work SET claim_state = 'pending', claim_token = NULL, claimed_at = NULL, consumed_at = NULL WHERE stream_id = ? AND claim_state = 'consumed'",
			[streamId],
		);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });
		await new Promise((resolve) => setTimeout(resolve, 150));

		// Now deliver the terminator at seq 2 to complete the stream.
		insertDurableChunk(db, {
			id: "dur-recover-end",
			kind: "stream_end",
			streamId,
			target: siteId,
			source: remoteHost,
			seq: 2,
			chunks: [],
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		// No duplicates and no gaps: exactly ["a", "b"], each once, in order.
		expect(chunks.map((c) => (c as { text: string }).text)).toEqual(["a", "b"]);
		// All rows retired (replayed copies were folded-and-settled without re-emission).
		const leftover = db
			.prepare(
				"SELECT COUNT(*) AS count FROM durable_work WHERE stream_id = ? AND kind IN ('stream_chunk', 'stream_end') AND claim_state != 'consumed'",
			)
			.get(streamId) as { count: number };
		expect(leftover.count).toBe(0);
	});

	it("a stream_chunk and a stream_end at the SAME seq coexist as distinct durable rows and the stream completes", async () => {
		// OBJECTION 3 coexistence: keys are stream:<id>:<seq> for BOTH stream_chunk and
		// stream_end. They do not collide because the unique index is (kind,
		// idempotency_key) and the kinds differ. Prove both rows persist at the same seq
		// and the terminator is not dropped (dropping it would hang the await path).
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const chunks: StreamChunk[] = [];
		const remoteHost = "spoke-1";
		const siteId = "hub";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId, logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 50 },
		);

		await new Promise((resolve) => setTimeout(resolve, 20));
		const done = lastValueFrom(stream$.pipe(tap((chunk) => chunks.push(chunk))), {
			defaultValue: undefined,
		});
		const streamId = getStreamIdFromOutbox(db);

		// A content chunk at seq 0 and a terminator at seq 0 exist SIMULTANEOUSLY as
		// distinct rows. insertDurableWork's fence is on (kind, idempotency_key), so a
		// stream_chunk and a stream_end sharing stream:<id>:0 are two accepted rows.
		const chunkWritten = insertDurableWork(db, {
			id: "coexist-chunk-0",
			target_site_id: siteId,
			kind: "stream_chunk",
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text_delta", text: "a" }] }),
			idempotency_key: `stream:${streamId}:0`,
			stream_id: streamId,
			source_site: remoteHost,
		});
		const endWritten = insertDurableWork(db, {
			id: "coexist-end-0",
			target_site_id: siteId,
			kind: "stream_end",
			payload: JSON.stringify({ seq: 0, chunks: [] }),
			idempotency_key: `stream:${streamId}:0`,
			stream_id: streamId,
			source_site: remoteHost,
		});
		expect(chunkWritten).toBe(true);
		expect(endWritten).toBe(true); // same seq, different kind → NOT fenced

		// Both rows are durable at the same seq before the consumer folds them.
		const bothRows = db
			.prepare(
				"SELECT COUNT(*) AS count FROM durable_work WHERE stream_id = ? AND idempotency_key = ?",
			)
			.get(streamId, `stream:${streamId}:0`) as { count: number };
		expect(bothRows.count).toBe(2);

		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_chunk" as const });

		await done;

		// The content chunk emitted once; the terminator drove completion (await did not hang).
		expect(chunks.map((c) => (c as { text: string }).text)).toEqual(["a"]);
	});
});

describe("createRelayStream$ — remote error settlement (#310)", () => {
	let db: Database;

	afterEach(async () => {
		cleanup(db);
	});

	function rowState(database: Database, id: string) {
		return database
			.prepare("SELECT claim_state, consumed_at, claim_token FROM durable_work WHERE id = ?")
			.get(id) as { claim_state: string; consumed_at: string | null; claim_token: string | null };
	}

	it("propagates the original remote error AND acknowledges the claimed error response", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 20 },
		);

		let error: Error | null = null;
		// Observe the error row's state at the moment the error reaches the subscriber:
		// delivery must precede the ack (claim → deliver → ack).
		let stateAtDelivery: string | null = null;
		const done = new Promise<void>((resolve) => {
			stream$.subscribe({
				error: (err) => {
					error = err;
					stateAtDelivery = rowState(db, "error-entry").claim_state;
					resolve();
				},
				complete: () => resolve(),
			});
		});

		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);
		insertRelayInboxEntry(db, {
			id: "error-entry",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "synthetic remote error", retriable: true }),
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });

		await done;

		expect((error as Error | null)?.message).toBe("synthetic remote error");
		expect(stateAtDelivery as string | null).toBe("processing");
		const row = rowState(db, "error-entry");
		expect(row.claim_state).toBe("consumed");
		expect(row.consumed_at).not.toBeNull();
		expect(row.claim_token).toBeNull();
	});

	it("an aborted stream does not acknowledge an error response it never delivered", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 20 },
		);

		let error: unknown = null;
		const done = lastValueFrom(stream$, { defaultValue: undefined }).catch((err) => {
			error = err;
		});
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		aborted$.next();
		await done;

		insertRelayInboxEntry(db, {
			id: "late-error",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "cancelled by requester", retriable: false }),
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });
		await new Promise((r) => setTimeout(r, 80));

		expect(error).toBeNull();
		const row = rowState(db, "late-error");
		expect(row.claim_state).toBe("pending");
		expect(row.consumed_at).toBeNull();
	});

	it("an unsubscribed stream does not acknowledge an error response it never delivered", async () => {
		({ db } = createTestDb());
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const remoteHost = "spoke-1";

		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 20 },
		);

		let error: unknown = null;
		const subscription = stream$.subscribe({
			error: (err) => {
				error = err;
			},
		});
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);
		subscription.unsubscribe();

		insertRelayInboxEntry(db, {
			id: "orphan-error",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "nobody is listening", retriable: true }),
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });
		await new Promise((r) => setTimeout(r, 80));

		expect(error).toBeNull();
		const row = rowState(db, "orphan-error");
		expect(row.claim_state).toBe("pending");
		expect(row.consumed_at).toBeNull();
	});
});

describe("createRelayStream$ — late trace_data drain (#309)", () => {
	let db: Database;
	let exported: string[];

	beforeEach(() => {
		exported = [];
		setTraceExporter({
			export: (spans: Array<{ name: string }>, cb: (r: { code: number }) => void) => {
				for (const span of spans) exported.push(span.name);
				cb({ code: 0 });
			},
			shutdown: async () => {},
		} as never);
	});

	afterEach(async () => {
		setTraceExporter(null);
		cleanup(db);
	});

	const remoteHost = "spoke-1";

	function spanFixture(name: string) {
		return {
			traceId: "0af7651916cd43dd8448eb211c80319c",
			spanId: "b7ad6b7169203331",
			parentSpanId: undefined,
			name,
			kind: 0,
			startTimeUnixNano: "1000000000",
			endTimeUnixNano: "2000000000",
			attributes: {},
			status: { code: 0 },
			events: [],
		};
	}

	function rowState(database: Database, id: string) {
		return database
			.prepare("SELECT claim_state, consumed_at, claim_token FROM durable_work WHERE id = ?")
			.get(id) as { claim_state: string; consumed_at: string | null; claim_token: string | null };
	}

	function startStream(lateTraceDrainMs: number) {
		const eventBus = new TypedEventEmitter();
		const aborted$ = new Subject<void>();
		const stream$ = createRelayStream$(
			{ db, eventBus, siteId: "hub", logger: mockLogger },
			payloadFixture as any,
			[eligibleHostFixture(remoteHost, "spoke-1.local")] as any,
			aborted$,
			undefined,
			{ perHostTimeoutMs: 5000, pollIntervalMs: 20, lateTraceDrainMs },
		);
		return { eventBus, aborted$, stream$ };
	}

	function insertTrace(streamId: string, id: string, spans: unknown[]) {
		insertRelayInboxEntry(db, {
			id,
			sourceSiteId: remoteHost,
			kind: "trace_data",
			streamId,
			payload: JSON.stringify(spans),
		});
	}

	function insertEnd(streamId: string) {
		insertRelayInboxEntry(db, {
			id: "end",
			sourceSiteId: remoteHost,
			kind: "stream_end",
			streamId,
			payload: JSON.stringify({ seq: 0, chunks: [{ type: "text", content: "hi" }] }),
		});
	}

	it("re-exports a trace batch that arrives before the terminal row", async () => {
		({ db } = createTestDb());
		const { eventBus, stream$ } = startStream(5_000);
		const done = lastValueFrom(stream$, { defaultValue: undefined });
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		insertTrace(streamId, "trace-early", [spanFixture("relay.early")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "trace_data" as const });
		await pollUntil(() => rowState(db, "trace-early").claim_state === "consumed", {
			timeoutMs: 2000,
			intervalMs: 10,
		});
		insertEnd(streamId);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_end" as const });
		await done;

		expect(exported).toEqual(["relay.early"]);
		expect(rowState(db, "end").claim_state).toBe("consumed");
	});

	it("consumes and re-exports a trace batch published after stream_end without delaying completion", async () => {
		({ db } = createTestDb());
		const { eventBus, stream$ } = startStream(5_000);
		const done = lastValueFrom(stream$, { defaultValue: undefined });
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		const started = Date.now();
		insertEnd(streamId);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_end" as const });
		await done;
		// Completion is not held open for the 5s drain window.
		expect(Date.now() - started).toBeLessThan(1_000);

		insertTrace(streamId, "trace-late", [spanFixture("relay.late")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "trace_data" as const });
		await pollUntil(() => rowState(db, "trace-late").claim_state === "consumed", {
			timeoutMs: 2000,
			intervalMs: 10,
		});

		const row = rowState(db, "trace-late");
		expect(row.consumed_at).not.toBeNull();
		expect(row.claim_token).toBeNull();
		expect(exported).toEqual(["relay.late"]);
	});

	it("stops draining after the bounded window when no trace batch arrives", async () => {
		({ db } = createTestDb());
		const { eventBus, stream$ } = startStream(60);
		const done = lastValueFrom(stream$, { defaultValue: undefined });
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		insertEnd(streamId);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "stream_end" as const });
		await done;
		await new Promise((r) => setTimeout(r, 150));

		// Past the window: a straggler is left for expiry, not claimed.
		insertTrace(streamId, "trace-too-late", [spanFixture("relay.too-late")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "trace_data" as const });
		await new Promise((r) => setTimeout(r, 80));

		expect(rowState(db, "trace-too-late").claim_state).toBe("pending");
		expect(exported).toEqual([]);
	});

	it("drains a trace batch published after a remote error", async () => {
		({ db } = createTestDb());
		const { eventBus, stream$ } = startStream(5_000);
		let error: Error | null = null;
		const done = lastValueFrom(stream$, { defaultValue: undefined }).catch((err) => {
			error = err;
		});
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		insertRelayInboxEntry(db, {
			id: "error-entry",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "provider exploded", retriable: true }),
		});
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });
		await done;
		expect((error as Error | null)?.message).toBe("provider exploded");

		insertTrace(streamId, "trace-after-error", [spanFixture("relay.after-error")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "trace_data" as const });
		await pollUntil(() => rowState(db, "trace-after-error").claim_state === "consumed", {
			timeoutMs: 2000,
			intervalMs: 10,
		});
		expect(exported).toEqual(["relay.after-error"]);
	});

	it("re-exports and consumes a trace batch claimed in the same tick as a remote error", async () => {
		({ db } = createTestDb());
		const { eventBus, stream$ } = startStream(5_000);
		let error: Error | null = null;
		const done = lastValueFrom(stream$, { defaultValue: undefined }).catch((err) => {
			error = err;
		});
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		// Both rows land before one poll tick, so a single tick claims both.
		insertRelayInboxEntry(db, {
			id: "error-entry",
			sourceSiteId: remoteHost,
			kind: "error",
			streamId,
			payload: JSON.stringify({ error: "provider exploded", retriable: true }),
		});
		insertTrace(streamId, "trace-same-tick", [spanFixture("relay.same-tick")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "error" as const });
		await done;
		expect((error as Error | null)?.message).toBe("provider exploded");

		await pollUntil(() => rowState(db, "trace-same-tick").claim_state === "consumed", {
			timeoutMs: 2000,
			intervalMs: 10,
		});
		const row = rowState(db, "trace-same-tick");
		expect(row.consumed_at).not.toBeNull();
		expect(row.claim_token).toBeNull();
		expect(rowState(db, "error-entry").claim_state).toBe("consumed");
		expect(exported).toEqual(["relay.same-tick"]);
	});

	it("does not drain trace batches for a cancelled stream", async () => {
		({ db } = createTestDb());
		const { eventBus, aborted$, stream$ } = startStream(5_000);
		const done = lastValueFrom(stream$, { defaultValue: undefined });
		await new Promise((r) => setTimeout(r, 20));
		const streamId = getStreamIdFromOutbox(db);

		aborted$.next();
		await done;

		insertTrace(streamId, "trace-cancelled", [spanFixture("relay.cancelled")]);
		eventBus.emit("relay:inbox", { stream_id: streamId, kind: "trace_data" as const });
		await new Promise((r) => setTimeout(r, 100));

		expect(rowState(db, "trace-cancelled").claim_state).toBe("pending");
		expect(exported).toEqual([]);
	});
});

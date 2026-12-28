import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertDurableWork } from "@bound/core";
import {
	RELAY_CLIENT_PENDING_KEY,
	reconcileRelayedClientResults,
	relayClientPendingContent,
} from "../relay-client-reconcile";

// #788: a producer loop that gave up on a relayed client call leaves one
// placeholder row. A verdict that lands later settles that row in place; an
// unknown outcome stays indeterminate. Nothing is replayed or appended.

const SITE = "producer-site";
const THREAD = "t-788";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

function placeholder(callId: string, awaitId: string): void {
	const now = new Date().toISOString();
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata) VALUES (?, ?, 'tool_result', ?, NULL, ?, ?, ?, ?, 0, 1, ?)",
		[
			`row-${callId}`,
			THREAD,
			relayClientPendingContent("boundless_bash"),
			callId,
			now,
			now,
			SITE,
			JSON.stringify({
				target_host: "bound@MSI",
				[RELAY_CLIENT_PENDING_KEY]: { await_id: awaitId },
			}),
		],
	);
}

function lateResponse(awaitId: string, kind: "client_result" | "error", payload: object): void {
	insertDurableWork(db, {
		id: `resp-${awaitId}`,
		target_site_id: SITE,
		kind,
		payload: JSON.stringify(payload),
		idempotency_key: `response:${awaitId}`,
		expires_at: new Date(Date.now() + 60_000).toISOString(),
		ref_id: awaitId,
		source_site: "session-site",
	});
}

function rows(callId: string) {
	return db
		.query(
			"SELECT id, content, exit_code, metadata FROM messages WHERE thread_id = ? AND tool_name = ? AND role = 'tool_result' AND deleted = 0",
		)
		.all(THREAD, callId) as Array<{
		id: string;
		content: string;
		exit_code: number;
		metadata: string;
	}>;
}

function pendingResponses(): number {
	return (
		db.query("SELECT COUNT(*) AS n FROM durable_work WHERE claim_state = 'pending'").get() as {
			n: number;
		}
	).n;
}

describe("reconcileRelayedClientResults (#788)", () => {
	it("settles a late success in place and consumes the spool row", () => {
		placeholder("call-ok", "req-ok");
		lateResponse("req-ok", "client_result", {
			call_id: "call-ok",
			content: "WROTE-FILE",
			is_error: false,
		});
		expect(reconcileRelayedClientResults(db, SITE, THREAD)).toBe(1);
		const settled = rows("call-ok");
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({ id: "row-call-ok", content: "WROTE-FILE", exit_code: 0 });
		const meta = JSON.parse(settled[0].metadata) as Record<string, unknown>;
		expect(meta[RELAY_CLIENT_PENDING_KEY]).toBeUndefined();
		expect(meta.target_host).toBe("bound@MSI");
		expect(pendingResponses()).toBe(0);
		// Idempotent: a second scan finds nothing left to settle.
		expect(reconcileRelayedClientResults(db, SITE, THREAD)).toBe(0);
	});

	it("settles a late client error and a late relay error as known failures", () => {
		placeholder("call-err", "req-err");
		lateResponse("req-err", "client_result", {
			call_id: "call-err",
			content: "permission denied",
			is_error: true,
		});
		placeholder("call-relay", "req-relay");
		lateResponse("req-relay", "error", { error: "Timed out waiting", retriable: true });
		expect(reconcileRelayedClientResults(db, SITE)).toBe(2);
		expect(rows("call-err")).toEqual([
			expect.objectContaining({ content: "permission denied", exit_code: 1 }),
		]);
		expect(rows("call-relay")).toEqual([
			expect.objectContaining({ content: "Error: Timed out waiting", exit_code: 1 }),
		]);
		expect(pendingResponses()).toBe(0);
	});

	it("settles from the session host's synced row when the spool has no response", () => {
		placeholder("call-sync", "req-sync");
		const later = new Date(Date.now() + 1000).toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata) VALUES ('session-row', ?, 'tool_result', 'SYNCED-BYTES', NULL, 'call-sync', ?, ?, 'MSI', 0, 0, NULL)",
			[THREAD, later, later],
		);
		expect(reconcileRelayedClientResults(db, SITE, THREAD)).toBe(1);
		expect(rows("call-sync").find((r) => r.id === "row-call-sync")).toMatchObject({
			content: "SYNCED-BYTES",
			exit_code: 0,
		});
	});

	it("leaves a call with no response indeterminate", () => {
		placeholder("call-none", "req-none");
		expect(reconcileRelayedClientResults(db, SITE, THREAD)).toBe(0);
		const [row] = rows("call-none");
		expect(row.content).toContain("outcome is unknown");
		expect(row.exit_code).toBe(1);
		expect(JSON.parse(row.metadata)[RELAY_CLIENT_PENDING_KEY]).toEqual({ await_id: "req-none" });
	});

	it("settles only the call that the synced row names when calls share an ID (#1021)", () => {
		for (const call of ["A", "B"]) {
			placeholder(call, `req-${call}`);
			db.run(
				"UPDATE messages SET tool_name = 'shared', metadata = json_set(metadata, '$.call_message', ?) WHERE id = ?",
				[call, `row-${call}`],
			);
		}
		const later = new Date(Date.now() + 1000).toISOString();
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata) VALUES ('session-row', ?, 'tool_result', 'ANSWER-A', 'shared', ?, ?, 'MSI', 0, 0, '{\"call_message\":\"A\"}')",
			[THREAD, later, later],
		);
		reconcileRelayedClientResults(db, SITE, THREAD);
		const content = (id: string) => rows("shared").find((r) => r.id === id)?.content;
		expect(content("row-A")).toBe("ANSWER-A");
		expect(content("row-B")).toContain("outcome is unknown");
	});
});

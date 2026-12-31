import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../schema";
import { hasForegroundAuxParentResult, listUnsettledForegroundAuxSeeds } from "../messages";

const SITE = "site-a";

function thread(db: Database, id: string, agentId: string | null, deleted = 0) {
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted, agent_id, parent_thread_id)
		 VALUES (?, 'u', 'web', 'h', 0, 't', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?, ?, NULL)`,
		[id, deleted, agentId],
	);
}

function message(
	db: Database,
	row: {
		id: string;
		thread: string;
		role: string;
		at: string;
		metadata?: unknown;
		host?: string;
		toolName?: string | null;
		deleted?: number;
	},
) {
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted, exit_code, metadata)
		 VALUES (?, ?, ?, 'x', NULL, ?, ?, ?, ?, ?, NULL, ?)`,
		[
			row.id,
			row.thread,
			row.role,
			row.toolName ?? null,
			row.at,
			row.at,
			row.host ?? SITE,
			row.deleted ?? 0,
			row.metadata === undefined ? null : JSON.stringify(row.metadata),
		],
	);
}

const fg = (callId: string) => ({
	foreground_parent: { thread_id: "parent", call_id: callId, agent_name: "worker" },
});

/** EXPLAIN QUERY PLAN details for every statement `fn` prepares. */
function plansOf(db: Database, fn: () => void): string[] {
	const issued: string[] = [];
	const original = db.query.bind(db);
	db.query = ((text: string) => {
		issued.push(text);
		return original(text);
	}) as typeof db.query;
	try {
		fn();
	} finally {
		db.query = original;
	}
	return issued.flatMap((text) => {
		const params = Array.from({ length: (text.match(/\?/g) ?? []).length }, () => "x");
		return (
			db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...params) as Array<{ detail: string }>
		).map((row) => row.detail);
	});
}

describe("foreground aux seeds (#1082)", () => {
	let db: Database;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		thread(db, "parent", null);
	});
	afterEach(() => db.close());

	it("lists only open foreground seeds this site wrote, oldest first", () => {
		thread(db, "a2", "agent");
		thread(db, "a1", "agent");
		thread(db, "bg", "agent");
		thread(db, "settled", "agent");
		thread(db, "peer", "agent");
		thread(db, "gone", "agent", 1);
		thread(db, "main", null);
		message(db, {
			id: "s2",
			thread: "a2",
			role: "user",
			at: "2026-01-02T00:00:00.000Z",
			metadata: fg("c2"),
		});
		message(db, {
			id: "s1",
			thread: "a1",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: { ...fg("c1"), foreground_report: { content: "done", is_error: false } },
		});
		// A later user message on the same thread is not the seed.
		message(db, {
			id: "s1b",
			thread: "a1",
			role: "user",
			at: "2026-01-03T00:00:00.000Z",
			metadata: fg("cx"),
		});
		message(db, {
			id: "sbg",
			thread: "bg",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: { ...fg("c3"), background_parent: { thread_id: "parent", call_id: "c3" } },
		});
		message(db, {
			id: "sset",
			thread: "settled",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: { ...fg("c4"), foreground_settled: true },
		});
		message(db, {
			id: "speer",
			thread: "peer",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: fg("c5"),
			host: "site-b",
		});
		message(db, {
			id: "sgone",
			thread: "gone",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: fg("c6"),
		});
		message(db, {
			id: "smain",
			thread: "main",
			role: "user",
			at: "2026-01-01T00:00:00.000Z",
			metadata: fg("c7"),
		});

		const seeds = listUnsettledForegroundAuxSeeds(db, SITE);
		expect(seeds.map((s) => s.seedMessageId)).toEqual(["s1", "s2"]);
		expect(seeds[0]).toEqual({
			seedMessageId: "s1",
			auxThreadId: "a1",
			parentThreadId: "parent",
			parentCallId: "c1",
			agentName: "worker",
			seededAt: "2026-01-01T00:00:00.000Z",
			report: { content: "done", isError: false },
		});
		expect(seeds[1]?.report).toBeUndefined();
	});

	it("reads malformed seed metadata as no errand", () => {
		thread(db, "a", "agent");
		db.run(
			`INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata)
			 VALUES ('s', 'a', 'user', 'x', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?, 0, '{"foreground_parent": oops')`,
			[SITE],
		);
		expect(listUnsettledForegroundAuxSeeds(db, SITE)).toEqual([]);
	});

	it("drives the listing from threads and never scans messages", () => {
		const details = plansOf(db, () => listUnsettledForegroundAuxSeeds(db, SITE));
		expect(details.some((d) => /^SCAN m\b/.test(d) || /^SCAN messages\b/.test(d))).toBe(false);
		expect(
			details.some((d) => /^SEARCH m USING (COVERING )?INDEX \w+ \(thread_id=\?/.test(d)),
		).toBe(true);
		expect(details.some((d) => d.includes("CORRELATED SCALAR SUBQUERY"))).toBe(true);
	});

	describe("hasForegroundAuxParentResult", () => {
		const seed = {
			parentThreadId: "parent",
			parentCallId: "call-1",
			auxThreadId: "aux-1",
			seededAt: "2026-01-02T00:00:00.000Z",
		};
		const result = (over: Partial<Parameters<typeof message>[1]>) =>
			message(db, {
				id: "r",
				thread: "parent",
				role: "tool_result",
				at: "2026-01-02T00:00:01.000Z",
				toolName: "call-1",
				...over,
			});

		it("is false with no result", () => {
			expect(hasForegroundAuxParentResult(db, seed)).toBe(false);
		});
		it("counts a result for the call without aux_thread", () => {
			result({});
			expect(hasForegroundAuxParentResult(db, seed)).toBe(true);
		});
		it("counts a purged result", () => {
			result({ deleted: 1 });
			expect(hasForegroundAuxParentResult(db, seed)).toBe(true);
		});
		it("counts a result naming the aux thread under another call id", () => {
			result({ toolName: "other", metadata: { aux_thread: "aux-1" } });
			expect(hasForegroundAuxParentResult(db, seed)).toBe(true);
		});
		it("ignores a result stored before the seed", () => {
			result({ at: "2026-01-01T00:00:00.000Z" });
			expect(hasForegroundAuxParentResult(db, seed)).toBe(false);
		});
		it("searches the parent's rows by thread and time", () => {
			const details = plansOf(db, () => hasForegroundAuxParentResult(db, seed));
			expect(details.some((d) => d.startsWith("SCAN"))).toBe(false);
			expect(
				details.some((d) =>
					/^SEARCH messages USING INDEX \w+ \(thread_id=\? AND created_at>\?\)/.test(d),
				),
			).toBe(true);
		});
	});
});

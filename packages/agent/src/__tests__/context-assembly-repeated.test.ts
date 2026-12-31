/** #1085: the parts report the summary of older messages and the repeated keys (R-ET94, R-ET106). */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { decideResume, ledgerFromRender } from "../agy-session/ledger";
import { assembleContext, frozenClock, repeatedSourceKey } from "../context-assembly";
import { buildTaskWakeupContent } from "../task-wakeup";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const THREAD = "thread-rep";
const USER = "user-rep";
const iso = (o: number) => new Date(NOW + o).toISOString();

let dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs = [];
});

function seed(summary: string | null): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	dbs.push(db);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
		[USER, iso(-86_400_000), iso(-86_400_000)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, ?, ?, 0)",
		[THREAD, USER, summary, summary ? iso(-3_000_000) : null, iso(-86_400_000), iso(0), iso(0)],
	);
	db.run(
		"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-pin', 'pin-key', 'PINNED-BODY', 'pinned', 'test', ?, ?, 0)",
		[iso(-90_000_000), iso(-90_000_000)],
	);
	return db;
}

function msg(db: Database, id: string, role: string, content: string, o: number) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, iso(o), iso(o)],
	);
}

const assemble = (db: Database, extra: Partial<Parameters<typeof assembleContext>[0]> = {}) =>
	assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "h",
		siteId: "site",
		clock: frozenClock(NOW),
		withParts: true,
		...extra,
	});

describe("repeated keys and summary part (#1085)", () => {
	it("lists a pinned memory the stable part shows", () => {
		const db = seed(null);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db);
		expect(r.systemPrompt).toContain("PINNED-BODY");
		expect(r.parts?.repeated).toEqual({ known: true, keys: ["memory:mem-pin"] });
		expect(r.parts?.summaryIndex).toBeUndefined();
	});

	it("marks the message carrying the thread summary and lists the thread", () => {
		const db = seed("SUMMARY-TEXT of older messages.");
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "last", "user", "latest", -1000);
		const r = assemble(db, { truncationTargetTokens: 14_000 });
		const parts = r.parts;
		if (!parts) throw new Error("parts missing");
		expect(parts.summaryIndex).toBeDefined();
		expect(String(parts.history[parts.summaryIndex ?? -1]?.content)).toContain("SUMMARY-TEXT");
		const others = parts.history.filter((_, i) => i !== parts.summaryIndex);
		expect(JSON.stringify(others)).not.toContain("SUMMARY-TEXT");
		expect(parts.repeated.known && parts.repeated.keys).toContain(`thread:${THREAD}`);
	});

	it("refuses resume when any listed source is redacted", () => {
		const db = seed("SUMMARY-TEXT");
		msg(db, "m1", "user", "hello", -60_000);
		const parts = assemble(db).parts;
		if (!parts) throw new Error("parts missing");
		const keys = parts.repeated.known ? parts.repeated.keys : [];
		const ledger = ledgerFromRender({
			sessionId: "s",
			sources: parts.historySources,
			repeated: parts.repeated,
			credentialId: "c",
			fileReadScope: "f",
			identityHash: "i",
		});
		const state = (redacted: string[]) => ({
			runUsesHistory: true,
			session: { ledger, onThisHost: true, lastTurnCompleted: true },
			otherRouteServedSince: false,
			identityHash: "i",
			credentialId: "c",
			fileReadScope: "f",
			currentHashes: new Map(parts.historySources.map((s) => [s.id, s.contentHash])),
			purges: [],
			redactedKeys: new Set(redacted),
		});
		expect(decideResume(state([]))).toEqual({ resume: true, sessionId: "s" });
		expect(keys.length).toBeGreaterThan(0);
		for (const k of keys)
			expect(decideResume(state([k]))).toEqual({ resume: false, reason: "repeated-redacted" });
	});

	it("reports repeated unknown when a heartbeat wakeup copy is in the history", () => {
		const db = seed(null);
		const wake = buildTaskWakeupContent(
			{
				id: "task-hb",
				type: "heartbeat",
				run: 1,
				fired: iso(-120_000),
				previousRun: null,
				previousStatus: "none",
				originThread: null,
			},
			"## Standing Instructions\nHB-INSTRUCTIONS",
			[],
		);
		msg(db, "wake", "developer", wake, -120_000);
		msg(db, "m1", "assistant", "ok", -60_000);
		const r = assemble(db, { taskType: "heartbeat", taskId: "task-hb" });
		expect(JSON.stringify(r.messages)).toContain("HB-INSTRUCTIONS");
		expect(r.parts?.repeated).toEqual({ known: false });
	});

	it("keys match the ledger key builder", () => {
		expect(repeatedSourceKey("thread", "x")).toBe("thread:x");
		expect(repeatedSourceKey("memory", "y")).toBe("memory:y");
	});

	function seedStale(db: Database) {
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-sum', '_summary:topic', 'MARK-SUMMARY-MEM', 'summary', 'test', ?, ?, 0)",
			[iso(-600_000), iso(-600_000)],
		);
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-child', 'topic:child', 'MARK-CHILD-MEM', 'detail', 'test', ?, ?, 0)",
			[iso(-30_000), iso(-30_000)],
		);
		db.run(
			"INSERT INTO memory_edges (id, source_key, target_key, relation, weight, created_at, modified_at, deleted) VALUES ('e1', '_summary:topic', 'topic:child', 'summarizes', 1, ?, ?, 0)",
			[iso(-30_000), iso(-30_000)],
		);
	}

	it("lists a stale child a heartbeat tail shows", () => {
		const db = seed(null);
		seedStale(db);
		msg(db, "m1", "user", "hello", -60_000);
		const r = assemble(db, { taskType: "heartbeat" });
		const text = `${r.systemPrompt}${JSON.stringify(r.messages)}`;
		expect(text).toContain("MARK-CHILD-MEM");
		const rep = r.parts?.repeated;
		expect(rep?.known && rep.keys).toContain("memory:mem-child");
	});

	it("guard: every live memory, summary and title the context repeats is listed", () => {
		const db = seed("MARK-OWN-SUMMARY");
		seedStale(db);
		db.run("UPDATE semantic_memory SET value = 'MARK-PIN' WHERE id = 'mem-pin'");
		db.run("UPDATE threads SET title = 'MARK-OWN-TITLE' WHERE id = ?", [THREAD]);
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES ('sib', ?, 'web', 'local', 0, 'MARK-SIB-TITLE', 'MARK-SIB-SUMMARY', ?, ?, ?, ?, 0)",
			[USER, iso(-20_000), iso(-86_400_000), iso(-10_000), iso(-10_000)],
		);
		for (let i = 0; i < 40; i++)
			msg(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		msg(db, "last", "user", "latest", -1000);
		const sourceOf: Record<string, string> = {
			"MARK-PIN": "memory:mem-pin",
			"MARK-SUMMARY-MEM": "memory:mem-sum",
			"MARK-CHILD-MEM": "memory:mem-child",
			"MARK-OWN-SUMMARY": `thread:${THREAD}`,
			"MARK-SIB-TITLE": "thread:sib",
			"MARK-SIB-SUMMARY": "thread:sib",
		};
		let seen = 0;
		for (const taskType of [undefined, "heartbeat"]) {
			const r = assemble(db, { truncationTargetTokens: 14_000, ...(taskType ? { taskType } : {}) });
			const text = `${r.systemPrompt}${JSON.stringify(r.messages)}`;
			const rep = r.parts?.repeated;
			if (!rep) throw new Error("parts missing");
			if (!rep.known) continue;
			for (const [marker, key] of Object.entries(sourceOf)) {
				if (!text.includes(marker)) continue;
				seen++;
				expect({ marker, listed: rep.keys.includes(key) }).toEqual({ marker, listed: true });
			}
		}
		// The fixture must exercise the guard: pinned, own summary and stale child show.
		expect(seen).toBeGreaterThanOrEqual(3);
	});
});

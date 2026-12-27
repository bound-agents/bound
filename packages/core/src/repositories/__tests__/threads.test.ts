import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { Thread } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete } from "../../index";
import { listCrossThreadSummaries } from "../queries/cross-thread-summaries";
import {
	findLatestThreadColorForInterfaces,
	findLiveThreadById,
	findLiveThreadIdById,
	findThreadAgentIdById,
	findThreadById,
	findThreadCreatedAtById,
	findThreadIdById,
	findThreadModelHintById,
	findThreadParentIdById,
	findThreadSummaryById,
	findThreadSummaryStateById,
	findThreadTitleById,
	findThreadUserAndInterfaceById,
	listChildThreadsByParentId,
	readRedactionMark,
} from "../threads";

const SITE_ID = "site-test";

function makeThread(overrides: Partial<Thread> = {}): Thread {
	return {
		id: "thread-1",
		user_id: "user-1",
		interface: "web",
		host_origin: "host-a",
		color: 0,
		title: null,
		summary: null,
		summary_through: null,
		summary_model_id: null,
		extracted_through: null,
		created_at: "2026-01-01T00:00:00.000Z",
		last_message_at: "2026-01-01T00:00:00.000Z",
		modified_at: "2026-01-01T00:00:00.000Z",
		deleted: 0,
		model_hint: null,
		...overrides,
	};
}

function seedThread(db: Database, overrides: Partial<Thread> = {}): Thread {
	const row = makeThread(overrides);
	insertRow(db, "threads", row, SITE_ID);
	return row;
}

describe("threads repository", () => {
	let db: Database;

	beforeEach(() => {
		db = createCoreTestDb({ metrics: true });
	});

	afterEach(() => {
		db.close();
	});

	// --- simple by-id finders: happy + miss ---

	describe("findThreadById", () => {
		it("returns the full row for a live thread", () => {
			seedThread(db, { id: "t-a", user_id: "u-1", title: "Hello" });
			const got = findThreadById(db, "t-a");
			expect(got).not.toBeNull();
			expect(got?.id).toBe("t-a");
			expect(got?.user_id).toBe("u-1");
			expect(got?.title).toBe("Hello");
		});

		it("returns a soft-deleted row too (no deleted filter)", () => {
			seedThread(db, { id: "t-del" });
			softDelete(db, "threads", "t-del", SITE_ID);
			const got = findThreadById(db, "t-del");
			expect(got).not.toBeNull();
			expect(got?.deleted).toBe(1);
		});

		it("returns null for an absent id", () => {
			expect(findThreadById(db, "missing")).toBeNull();
		});
	});

	describe("findThreadTitleById", () => {
		it("returns the title for an existing thread", () => {
			seedThread(db, { id: "t-title", title: "My Title" });
			expect(findThreadTitleById(db, "t-title")).toEqual({ title: "My Title" });
		});

		it("returns null for an absent id", () => {
			expect(findThreadTitleById(db, "nope")).toBeNull();
		});
	});

	describe("findThreadCreatedAtById", () => {
		it("returns created_at for an existing thread", () => {
			seedThread(db, { id: "t-cre", created_at: "2026-02-02T03:04:05.000Z" });
			expect(findThreadCreatedAtById(db, "t-cre")).toEqual({
				created_at: "2026-02-02T03:04:05.000Z",
			});
		});

		it("returns null for an absent id", () => {
			expect(findThreadCreatedAtById(db, "nope")).toBeNull();
		});
	});

	describe("findThreadModelHintById", () => {
		it("returns the model_hint value", () => {
			seedThread(db, { id: "t-mh", model_hint: "opus" });
			expect(findThreadModelHintById(db, "t-mh")).toEqual({ model_hint: "opus" });
		});

		it("returns a null model_hint when unset", () => {
			seedThread(db, { id: "t-mh-null", model_hint: null });
			expect(findThreadModelHintById(db, "t-mh-null")).toEqual({ model_hint: null });
		});

		it("returns null for an absent id", () => {
			expect(findThreadModelHintById(db, "nope")).toBeNull();
		});
	});

	describe("findThreadUserAndInterfaceById", () => {
		it("returns user_id and interface", () => {
			seedThread(db, { id: "t-ui", user_id: "u-9", interface: "discord" });
			expect(findThreadUserAndInterfaceById(db, "t-ui")).toEqual({
				user_id: "u-9",
				interface: "discord",
			});
		});

		it("ignores the deleted flag (returns soft-deleted row)", () => {
			seedThread(db, { id: "t-ui-del", user_id: "u-x", interface: "web" });
			softDelete(db, "threads", "t-ui-del", SITE_ID);
			expect(findThreadUserAndInterfaceById(db, "t-ui-del")).toEqual({
				user_id: "u-x",
				interface: "web",
			});
		});

		it("returns null for an absent id", () => {
			expect(findThreadUserAndInterfaceById(db, "nope")).toBeNull();
		});
	});

	describe("findThreadSummaryById", () => {
		it("returns the summary", () => {
			seedThread(db, { id: "t-sum", summary: "a recap" });
			expect(findThreadSummaryById(db, "t-sum")).toEqual({ summary: "a recap" });
		});

		it("returns null for an absent id", () => {
			expect(findThreadSummaryById(db, "nope")).toBeNull();
		});
	});

	describe("findThreadSummaryStateById", () => {
		it("returns summary and summary_through", () => {
			seedThread(db, {
				id: "t-ss",
				summary: "recap",
				summary_through: "2026-01-05T00:00:00.000Z",
			});
			expect(findThreadSummaryStateById(db, "t-ss")).toEqual({
				summary: "recap",
				summary_through: "2026-01-05T00:00:00.000Z",
				summary_coverage: null,
				last_message_at: "2026-01-01T00:00:00.000Z",
			});
		});

		it("returns null for an absent id", () => {
			expect(findThreadSummaryStateById(db, "nope")).toBeNull();
		});
	});

	describe("summaries of messages redacted since (#909)", () => {
		const THROUGH = "2026-01-05T00:00:00.000Z";
		const seedMessage = (id: string, content: string, created_at = THROUGH) =>
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 't', 'user', ?, ?, ?, 'h', 0)",
				[id, content, created_at, created_at],
			);
		const siblings = () => listCrossThreadSummaries(db, "user-1", "reader", THROUGH);

		it("hides one with no record of the redaction, and one with an unreadable record", () => {
			seedThread(db, { id: "t", summary: "recap", summary_through: THROUGH });
			seedMessage("m", "secret");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: "recap" });
			expect(siblings()).toHaveLength(1);

			db.run("UPDATE messages SET content = '[redacted]'");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: null });
			expect(siblings()).toEqual([]);
			expect(findThreadSummaryStateById(db, "t")).toMatchObject({
				summary: null,
				summary_through: null,
				summary_coverage: null,
			});
			db.run("UPDATE threads SET summary_coverage = 'not json'");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: null });
		});

		it("keeps one written after the redaction, until another covered message is redacted", () => {
			seedMessage("m", "[redacted]");
			seedMessage("n", "secret");
			seedMessage("later", "[redacted]", "2026-01-06T00:00:00.000Z");
			seedThread(db, {
				id: "t",
				summary: "recap",
				summary_through: THROUGH,
				summary_coverage: JSON.stringify({
					throughCreatedAt: THROUGH,
					redactions: readRedactionMark(db, "t", THROUGH),
				}),
			});
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: "recap" });
			expect(siblings()).toHaveLength(1);
			db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'n'");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: null });
			expect(siblings()).toEqual([]);
		});

		it("keeps one that reflects more redactions than have arrived here", () => {
			seedMessage("m", "[redacted]");
			seedMessage("n", "[redacted]");
			const both = readRedactionMark(db, "t", THROUGH);
			seedThread(db, {
				id: "t",
				summary: "recap",
				summary_through: THROUGH,
				summary_coverage: JSON.stringify({ throughCreatedAt: THROUGH, redactions: both }),
			});
			db.run("UPDATE messages SET content = 'not arrived' WHERE id = 'n'");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: "recap" });
			// A summary extending that one keeps what it reflected.
			expect(readRedactionMark(db, "t", THROUGH, both)).toBe(both);
		});

		it("records a very long list as one digest, which must match exactly", () => {
			for (let i = 0; i < 257; i++) seedMessage(`m${i}`, "[redacted]");
			seedMessage("n", "secret");
			const mark = readRedactionMark(db, "t", THROUGH);
			expect(mark?.length).toBe(33);
			seedThread(db, {
				id: "t",
				summary: "recap",
				summary_through: THROUGH,
				summary_coverage: JSON.stringify({ throughCreatedAt: THROUGH, redactions: mark }),
			});
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: "recap" });
			db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'n'");
			expect(findThreadSummaryById(db, "t")).toEqual({ summary: null });
		});

		it("checks through the partial index, not the thread's messages", () => {
			const query = spyOn(db, "query");
			readRedactionMark(db, "t", THROUGH);
			const sql = String(query.mock.calls[0]?.[0]);
			query.mockRestore();
			const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("t", THROUGH) as Array<{
				detail: string;
			}>;
			expect(plan.map((step) => step.detail).join("\n")).toContain("idx_messages_redacted");
		});
	});

	// --- deleted-filter OMISSION variants ---
	// The four (id-based) probes come in deleted-omission and live-only pairs.

	describe("deleted-filter omission: findThreadIdById vs findLiveThreadIdById", () => {
		it("findThreadIdById returns the tombstoned row; the live sibling does not", () => {
			seedThread(db, { id: "t-live" });
			seedThread(db, { id: "t-dead" });
			softDelete(db, "threads", "t-dead", SITE_ID);

			// omission finder: ignores deleted flag
			expect(findThreadIdById(db, "t-dead")).toEqual({ id: "t-dead" });
			expect(findThreadIdById(db, "t-live")).toEqual({ id: "t-live" });

			// live-only sibling: tombstone is invisible
			expect(findLiveThreadIdById(db, "t-dead")).toBeNull();
			expect(findLiveThreadIdById(db, "t-live")).toEqual({ id: "t-live" });
		});

		it("both return null for an absent id", () => {
			expect(findThreadIdById(db, "nope")).toBeNull();
			expect(findLiveThreadIdById(db, "nope")).toBeNull();
		});
	});

	describe("deleted-filter omission: findThreadById vs findLiveThreadById", () => {
		it("findLiveThreadById hides the tombstone while findThreadById surfaces it", () => {
			seedThread(db, { id: "t2-dead" });
			softDelete(db, "threads", "t2-dead", SITE_ID);

			expect(findThreadById(db, "t2-dead")?.deleted).toBe(1);
			expect(findLiveThreadById(db, "t2-dead")).toBeNull();
		});

		it("findLiveThreadById returns a live row", () => {
			seedThread(db, { id: "t2-live", title: "x" });
			expect(findLiveThreadById(db, "t2-live")?.id).toBe("t2-live");
		});
	});

	// --- findLatestThreadColorForInterfaces: dynamic IN + ORDER BY + LIMIT 1 ---

	describe("findLatestThreadColorForInterfaces", () => {
		it("returns the color of the most-recently-created live thread on an allowed interface", () => {
			seedThread(db, {
				id: "c-old",
				interface: "web",
				color: 1,
				created_at: "2026-01-01T00:00:00.000Z",
			});
			seedThread(db, {
				id: "c-new",
				interface: "boundless",
				color: 2,
				created_at: "2026-03-01T00:00:00.000Z",
			});
			// newer, but on interfaces outside the allowlist — must be skipped
			for (const [i, iface] of ["aux", "scheduler", "rss", "discord"].entries()) {
				seedThread(db, {
					id: `c-sys-${iface}`,
					interface: iface,
					color: 0,
					created_at: `2026-04-0${i + 1}T00:00:00.000Z`,
				});
			}
			expect(findLatestThreadColorForInterfaces(db, ["web", "boundless"])).toEqual({
				color: 2,
			});
		});

		it("excludes soft-deleted threads even on allowed interfaces", () => {
			seedThread(db, {
				id: "c-livecolor",
				interface: "web",
				color: 5,
				created_at: "2026-01-01T00:00:00.000Z",
			});
			seedThread(db, {
				id: "c-deadcolor",
				interface: "web",
				color: 7,
				created_at: "2026-09-01T00:00:00.000Z",
			});
			softDelete(db, "threads", "c-deadcolor", SITE_ID);
			expect(findLatestThreadColorForInterfaces(db, ["web"])).toEqual({ color: 5 });
		});

		it("empty allowlist matches nothing", () => {
			seedThread(db, { id: "e-web", interface: "web", color: 3 });
			expect(findLatestThreadColorForInterfaces(db, [])).toBeNull();
		});

		it("single-element allowlist", () => {
			seedThread(db, {
				id: "s-keep",
				interface: "web",
				color: 8,
				created_at: "2026-01-01T00:00:00.000Z",
			});
			seedThread(db, {
				id: "s-drop",
				interface: "boundless",
				color: 9,
				created_at: "2026-02-01T00:00:00.000Z",
			});
			expect(findLatestThreadColorForInterfaces(db, ["web"])).toEqual({ color: 8 });
		});

		it("returns null when no live thread on an allowed interface exists", () => {
			seedThread(db, { id: "only-aux", interface: "aux", color: 1 });
			expect(findLatestThreadColorForInterfaces(db, ["web"])).toBeNull();
		});

		it("returns null on an empty table", () => {
			expect(findLatestThreadColorForInterfaces(db, ["web"])).toBeNull();
		});
	});
	// #201 — the aux ancestry link. The WS layer walks it to route a client tool
	// called from an aux thread to the DISPATCHING thread's session, since nothing
	// ever subscribes to an aux thread.
	describe("findThreadParentIdById", () => {
		it("returns the parent id for a child (aux) thread", () => {
			seedThread(db, { id: "parent" });
			seedThread(db, { id: "child", parent_thread_id: "parent", interface: "aux" });
			expect(findThreadParentIdById(db, "child")).toEqual({ parent_thread_id: "parent" });
		});

		// Ordinary threads must resolve to a null parent so the WS fallback is a
		// no-op for every non-child thread rather than widening delivery.
		it("returns a null parent for an ordinary thread", () => {
			seedThread(db, { id: "solo" });
			expect(findThreadParentIdById(db, "solo")).toEqual({ parent_thread_id: null });
		});

		it("returns null for an unknown thread", () => {
			expect(findThreadParentIdById(db, "nope")).toBeNull();
		});

		// An aux can still run after its thread is archived, and its client calls need
		// the parent's session (#968).
		it("still names the parent of an archived thread", () => {
			seedThread(db, { id: "gone", parent_thread_id: "parent" });
			softDelete(db, "threads", "gone", SITE_ID);
			expect(findThreadParentIdById(db, "gone")).toEqual({ parent_thread_id: "parent" });
		});
	});
	// #201 — the aux-thread discriminator. The generic dispatcher consults this to
	// refuse claiming an aux thread: it builds a MainAgentLoop, which on an aux
	// thread would drop the persona, the agent_id memory scoping, and the
	// EXCLUDED_TOOLS capability boundary.
	describe("findThreadAgentIdById", () => {
		it("returns the owning identity for an aux thread", () => {
			seedThread(db, { id: "aux-1", interface: "aux", agent_id: "agent-abc" });
			expect(findThreadAgentIdById(db, "aux-1")).toEqual({ agent_id: "agent-abc" });
		});

		// Main-agent threads must report null so the dispatcher keeps serving them.
		it("returns a null agent_id for a main-agent thread", () => {
			seedThread(db, { id: "main-1" });
			expect(findThreadAgentIdById(db, "main-1")).toEqual({ agent_id: null });
		});

		// Keyed on agent_id, never the interface tag — `interface` is descriptive
		// only, so an aux-tagged thread without an identity is still dispatchable.
		it("does not infer an identity from the interface tag alone", () => {
			seedThread(db, { id: "tagged-only", interface: "aux" });
			expect(findThreadAgentIdById(db, "tagged-only")).toEqual({ agent_id: null });
		});

		it("returns null for an unknown thread", () => {
			expect(findThreadAgentIdById(db, "nope")).toBeNull();
		});

		// Queued work outlives an archive, and the dispatcher must still see an aux (#968).
		it("still names the identity of an archived thread", () => {
			seedThread(db, { id: "gone", agent_id: "agent-abc" });
			softDelete(db, "threads", "gone", SITE_ID);
			expect(findThreadAgentIdById(db, "gone")).toEqual({ agent_id: "agent-abc" });
		});
	});

	describe("listChildThreadsByParentId", () => {
		it("lists live children oldest first with the aux identity name", () => {
			seedThread(db, { id: "parent" });
			insertRow(
				db,
				"agents",
				{
					id: "agent-1",
					name: "skeptic",
					persona: "p",
					tools: null,
					model_hint: null,
					retired_at: null,
					created_by_thread: null,
					created_at: "2026-01-01T00:00:00.000Z",
					modified_at: "2026-01-01T00:00:00.000Z",
					deleted: 0,
				},
				SITE_ID,
			);
			seedThread(db, {
				id: "child-b",
				parent_thread_id: "parent",
				agent_id: "agent-1",
				title: "aux: skeptic",
				created_at: "2026-01-01T00:02:00.000Z",
				last_message_at: "2026-01-01T00:03:00.000Z",
			});
			seedThread(db, {
				id: "child-a",
				parent_thread_id: "parent",
				created_at: "2026-01-01T00:01:00.000Z",
			});
			seedThread(db, { id: "gone", parent_thread_id: "parent" });
			softDelete(db, "threads", "gone", SITE_ID);
			seedThread(db, { id: "other", parent_thread_id: "someone-else" });

			expect(listChildThreadsByParentId(db, "parent")).toEqual([
				{
					id: "child-a",
					title: null,
					agent_id: null,
					agent_name: null,
					created_at: "2026-01-01T00:01:00.000Z",
					last_message_at: "2026-01-01T00:00:00.000Z",
				},
				{
					id: "child-b",
					title: "aux: skeptic",
					agent_id: "agent-1",
					agent_name: "skeptic",
					created_at: "2026-01-01T00:02:00.000Z",
					last_message_at: "2026-01-01T00:03:00.000Z",
				},
			]);
		});

		it("returns an empty list for a thread with no children", () => {
			expect(listChildThreadsByParentId(db, "nobody")).toEqual([]);
		});
	});
});

/**
 * #909: text derived from a redacted message must not reach the model or seed
 * the next summary, on this host or on one that applies the redaction later.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	ensureDeferredIndexes,
	insertMessageRow,
	insertRow,
	updateRow,
	withoutOutdatedSummary,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { buildOffloadMessage, offloadToolResultPath } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { assembleContext, frozenClock } from "../context-assembly";
import { clearStaleSummaries, clearStaleSummary, redactMessage, redactThread } from "../redaction";
import { arePromptSourcesCurrent, StableSubsectionCache } from "../stable-prefix/cache";
import { extractSummaryAndMemories } from "../summary-extraction";
import { generateThreadTitle } from "../title-generation";
import { clearStaleSummaryV0349 } from "./v0349-stale-summary";

const SECRET = "hunter2-swordfish";
const T0 = Date.UTC(2026, 0, 1);
const at = (sec: number): string => new Date(T0 + sec * 1000).toISOString();

/** Answers summary, fact and title calls from `reply`, recording each prompt. */
class FakeLLM implements LLMBackend {
	prompts: string[] = [];
	constructor(private reply: (prompt: string) => string | Promise<string>) {}
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		const prompt = String(params.messages[0]?.content ?? "");
		this.prompts.push(prompt);
		yield { type: "text", content: await this.reply(prompt) };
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
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

/** Repeats the secret whenever its prompt carries it. */
const parrot = () =>
	new FakeLLM((prompt) => (prompt.includes(SECRET) ? `- recap ${SECRET}` : "- clean recap"));

function gate(): { opened: Promise<void>; open: () => void } {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

function makeDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function addThread(db: Database, id: string, site = "A", title: string | null = null): void {
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u1",
			interface: "web",
			host_origin: site,
			color: 0,
			title,
			created_at: at(0),
			last_message_at: at(0),
			modified_at: at(0),
			deleted: 0,
		} as never,
		site,
	);
}

function addMessage(
	db: Database,
	thread: string,
	id: string,
	role: string,
	content: string,
	sec: number,
	extra: Record<string, unknown> = {},
): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: thread,
			role,
			content,
			model_id: null,
			tool_name: null,
			created_at: at(sec),
			modified_at: at(sec),
			host_origin: "A",
			deleted: 0,
			...extra,
		} as never,
		"A",
	);
}

function threadRow(db: Database, id: string) {
	return db
		.query(
			"SELECT title, summary, summary_through, summary_model_id, summary_coverage FROM threads WHERE id = ?",
		)
		.get(id) as Record<string, string | null>;
}

function liveMemoryText(db: Database): string {
	return JSON.stringify(db.query("SELECT key, value FROM semantic_memory WHERE deleted = 0").all());
}

/** Ship every change `from` has recorded; reducers ignore what `to` already holds. */
function sync(from: Database, to: Database): void {
	for (const entry of from.query("SELECT * FROM change_log ORDER BY hlc").all())
		applyLWWReducer(to, entry as never);
}

/** What sync stores when it drops the outdated summary of `t1` (#914). */
function dropSummary(db: Database): void {
	const stored = db.query("SELECT * FROM threads WHERE id = 't1'").get() as Record<string, unknown>;
	const dropped = withoutOutdatedSummary(db, stored);
	if (!dropped) throw new Error("The summary is not outdated");
	const { id: _, modified_at, ...columns } = dropped;
	updateRow(db, "threads", "t1", columns as never, "B", { modifiedAt: String(modified_at) });
}

/** Title, fact and summary from a host that had not seen `m1` redacted; sync then drops the summary. */
function receiveOutdatedText(db: Database, through = at(2)): void {
	const coverage = { v: 1, status: "ok", throughCreatedAt: through, throughId: "m2" };
	updateRow(
		db,
		"threads",
		"t1",
		{
			title: `About ${SECRET}`,
			summary: `recap ${SECRET}`,
			summary_through: through,
			summary_coverage: JSON.stringify(coverage),
		},
		"B",
		{ supersede: true },
	);
	const now = new Date().toISOString();
	insertRow(
		db,
		"semantic_memory",
		{
			id: "fact",
			key: "thread_t1_fact_0",
			value: `fact ${SECRET}`,
			source: "t1",
			created_at: now,
			modified_at: now,
			tier: "default",
			deleted: 0,
		} as never,
		"B",
	);
	// Drop it as a host that knows the redaction does, even when this one does not.
	const { content } = db.query("SELECT content FROM messages WHERE id = 'm1'").get() as {
		content: string;
	};
	db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'm1'");
	dropSummary(db);
	db.run("UPDATE messages SET content = ? WHERE id = 'm1'", [content]);
}

/** The redaction alone, as sync delivers it. */
const receiveRedaction = (db: Database, id = "m1") =>
	updateRow(db, "messages", id, { content: "[redacted]" }, "B");

function expectTextGone(db: Database): void {
	expect(threadRow(db, "t1").title).toBeNull();
	expect(liveMemoryText(db)).not.toContain(SECRET);
}

const run = (db: Database, thread: string, llm: LLMBackend, site = "A") =>
	extractSummaryAndMemories(db, thread, llm, site);

function promptOf(result: ReturnType<typeof assembleContext>): string {
	return result.systemPrompt + JSON.stringify(result.messages);
}

let db: Database;

beforeEach(() => {
	db = makeDb();
	insertRow(
		db,
		"users",
		{ id: "u1", display_name: "U", first_seen_at: at(0), modified_at: at(0), deleted: 0 } as never,
		"A",
	);
	addThread(db, "t1");
	addMessage(db, "t1", "m1", "user", `the password is ${SECRET}`, 1);
	addMessage(db, "t1", "m2", "assistant", "noted", 2);
});

afterEach(() => db.close());

const kinds = [
	["one message", () => redactMessage(db, "m1", "A")],
	["the whole thread", () => redactThread(db, "t1", "A")],
] as const;

for (const [kind, redact] of kinds) {
	describe(`redacting ${kind}`, () => {
		it("clears the summary built from it, with its coverage, through the outbox", async () => {
			await run(db, "t1", parrot());
			expect(threadRow(db, "t1").summary).toContain(SECRET);

			expect(redact().ok).toBe(true);

			expect(threadRow(db, "t1")).toMatchObject({
				summary: null,
				summary_through: null,
				summary_model_id: null,
				summary_coverage: null,
			});
			const last = db
				.query(
					"SELECT row_data FROM change_log WHERE table_name = 'threads' ORDER BY hlc DESC LIMIT 1",
				)
				.get() as { row_data: string };
			expect(JSON.parse(last.row_data).summary).toBeNull();
		});

		it("rebuilds the next summary from current rows only", async () => {
			await run(db, "t1", parrot());
			redact();
			addMessage(db, "t1", "m3", "user", "carry on", 3);
			const next = parrot();
			await run(db, "t1", next);
			expect(next.prompts[0]).not.toContain(SECRET);
			expect(next.prompts[0]).toContain("carry on");
			expect(next.prompts[0]).toContain("[assistant]");
			expect(threadRow(db, "t1").summary).toBe("- clean recap");
		});

		it("keeps it out of the thread's own compressed history", async () => {
			for (let i = 0; i < 80; i++)
				addMessage(
					db,
					"t1",
					`n${i}`,
					i % 2 ? "assistant" : "user",
					`note ${i} `.repeat(60),
					10 + i,
				);
			db.run("UPDATE threads SET summary = ?, summary_through = ? WHERE id = 't1'", [
				`recap ${SECRET}`,
				at(5),
			]);
			const assemble = () =>
				promptOf(
					assembleContext({
						db,
						threadId: "t1",
						userId: "u1",
						contextWindow: 12_000,
						clock: frozenClock(T0 + 200_000),
					}),
				);
			expect(assemble()).toContain(SECRET);
			redact();
			expect(assemble()).not.toContain(SECRET);
		});

		it("keeps it out of another thread's view, including a frozen sibling seed", async () => {
			await run(db, "t1", parrot());
			addThread(db, "other");
			addMessage(db, "other", "o1", "user", "hello", 4);
			const cache = new StableSubsectionCache();
			const view = (withCache: boolean) =>
				promptOf(
					assembleContext({
						db,
						threadId: "other",
						userId: "u1",
						clock: frozenClock(T0 + 60_000),
						...(withCache ? { stableSubsectionCache: cache } : {}),
					}),
				);
			expect(view(true)).toContain(SECRET);
			redact();
			expect(view(false)).not.toContain(SECRET);
			expect(view(true)).not.toContain(SECRET);
		});

		it("discards a summary job that was running", async () => {
			const g = gate();
			const pending = run(
				db,
				"t1",
				new FakeLLM(async () => {
					await g.opened;
					return `recap ${SECRET}`;
				}),
			);
			redact();
			g.open();
			await pending;
			expect(threadRow(db, "t1").summary).toBeNull();
			expect(liveMemoryText(db)).not.toContain(SECRET);
		});

		it("does not let a failing job restore the cleared cursor", async () => {
			await run(db, "t1", parrot());
			addMessage(db, "t1", "m3", "user", "carry on", 3);
			const g = gate();
			const pending = run(
				db,
				"t1",
				new FakeLLM(async () => {
					await g.opened;
					throw new Error("relay down");
				}),
			);
			redact();
			g.open();
			expect((await pending).ok).toBe(false);
			const next = parrot();
			await run(db, "t1", next);
			expect(next.prompts[0]).toContain("[assistant]");
		});

		it("removes facts taken from the summary", async () => {
			await run(db, "t1", parrot());
			expect(liveMemoryText(db)).toContain(SECRET);
			redact();
			expect(liveMemoryText(db)).not.toContain(SECRET);
		});

		it("discards facts still being written", async () => {
			const g = gate();
			const reached = gate();
			const pending = run(
				db,
				"t1",
				new FakeLLM(async (prompt) => {
					if (!prompt.includes("up to 3 key things")) return `recap ${SECRET}`;
					reached.open();
					await g.opened;
					return `- fact ${SECRET}`;
				}),
			);
			await reached.opened;
			redact();
			g.open();
			await pending;
			expect(liveMemoryText(db)).not.toContain(SECRET);
		});

		it("clears a title generated from it", async () => {
			await generateThreadTitle(db, "t1", parrot(), "A");
			expect(threadRow(db, "t1").title).toContain(SECRET);
			redact();
			expect(threadRow(db, "t1").title).toBeNull();
		});

		it("discards a title job that was running", async () => {
			const g = gate();
			const pending = generateThreadTitle(
				db,
				"t1",
				new FakeLLM(async () => {
					await g.opened;
					return `About ${SECRET}`;
				}),
				"A",
			);
			redact();
			g.open();
			await pending;
			expect(threadRow(db, "t1").title ?? "").not.toContain(SECRET);
		});

		it("changes nothing and reports failure when clearing the summary fails", async () => {
			await run(db, "t1", parrot());
			db.run(
				"CREATE TRIGGER fail_clear BEFORE UPDATE OF summary ON threads BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			expect(redact().ok).toBe(false);
			expect(db.query("SELECT content FROM messages WHERE id = 'm1'").get()).toEqual({
				content: `the password is ${SECRET}`,
			});
			expect(threadRow(db, "t1").summary).toContain(SECRET);
		});

		it("rejects a summary a peer writes back later with the old text", async () => {
			const peer = makeDb();
			sync(db, peer);
			const g = gate();
			const pending = run(
				peer,
				"t1",
				new FakeLLM(async () => {
					await g.opened;
					return `recap ${SECRET}`;
				}),
				"B",
			);
			redact();
			g.open();
			await pending;
			// The peer had not seen the redaction, so its write is newer and wins.
			updateRow(peer, "threads", "t1", {}, "B", { modifiedAt: "2099-01-01T00:00:00.000Z" });
			sync(peer, db);
			sync(db, peer);
			expect(threadRow(db, "t1").summary).toContain(SECRET);

			for (const host of [db, peer]) {
				addThread(host, "other");
				addMessage(host, "other", "o1", "user", "hello", 4);
				const view = assembleContext({
					db: host,
					threadId: "other",
					userId: "u1",
					clock: frozenClock(T0 + 60_000),
				});
				expect(view.systemPrompt).not.toContain(SECRET);
			}
			addMessage(db, "t1", "m3", "user", "carry on", 3);
			const next = parrot();
			await run(db, "t1", next);
			expect(next.prompts[0]).not.toContain(SECRET);
			expect(threadRow(db, "t1").summary).toBe("- clean recap");
			peer.close();
		});

		it("empties the file an offloaded result was saved to", () => {
			const path = offloadToolResultPath("t1", "call-1");
			const file = (id: string, filePath: string) =>
				insertRow(
					db,
					"files",
					{
						id,
						path: filePath,
						content: SECRET,
						is_binary: 0,
						size_bytes: SECRET.length,
						created_at: at(1),
						modified_at: at(1),
						deleted: 0,
						created_by: "u1",
						host_origin: "A",
					} as never,
					"A",
				);
			file("f1", path);
			file("f2", offloadToolResultPath("t2", "call-1"));
			addMessage(db, "t1", "r1", "tool_result", buildOffloadMessage(path, 60_000, "read"), 3, {
				tool_name: "call-1",
			});
			const result = kind === "one message" ? redactMessage(db, "r1", "A") : redact();
			expect(result.ok).toBe(true);
			const content = (id: string) =>
				db.query("SELECT content, deleted FROM files WHERE id = ?").get(id);
			expect(content("f1")).toEqual({ content: "[redacted]", deleted: 1 });
			expect(content("f2")).toEqual({ content: SECRET, deleted: 0 });
		});
	});
}

describe("text a host stored before it saw the redaction", () => {
	it("lets a caller holding an assembled prompt see that a quoted summary went stale", async () => {
		await run(db, "t1", parrot());
		addThread(db, "other");
		addMessage(db, "other", "o1", "user", "hello", 4);
		const { promptSources } = assembleContext({
			db,
			threadId: "other",
			userId: "u1",
			clock: frozenClock(T0 + 60_000),
		});
		expect(promptSources.summaries.map((q) => q.threadId)).toEqual(["t1"]);
		expect(arePromptSourcesCurrent(db, promptSources)).toBe(true);
		redactMessage(db, "m1", "A");
		expect(arePromptSourcesCurrent(db, promptSources)).toBe(false);
	});

	it("is removed by the heartbeat pass once the redaction arrives, and only once", async () => {
		await generateThreadTitle(db, "t1", parrot(), "A");
		await run(db, "t1", parrot());
		addThread(db, "clean");
		addMessage(db, "clean", "c1", "user", "nothing secret", 1);
		await run(db, "clean", parrot());
		// What sync leaves behind: the redacted row beside the peer's derived text.
		updateRow(db, "messages", "m1", { content: "[redacted]" }, "B");

		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
		expect(threadRow(db, "t1")).toMatchObject({ title: null, summary: null });
		expect(liveMemoryText(db)).not.toContain(SECRET);
		expect(threadRow(db, "clean").summary).toBe("- clean recap");
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 0 });
	});

	it("is still followed up after sync has dropped the summary itself (#914)", async () => {
		await generateThreadTitle(db, "t1", parrot(), "A");
		await run(db, "t1", parrot());
		updateRow(db, "messages", "m1", { content: "[redacted]" }, "B");
		dropSummary(db);
		expect(threadRow(db, "t1").summary).toBeNull();

		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
		expect(threadRow(db, "t1")).toMatchObject({ title: null, summary_coverage: null });
		expect(liveMemoryText(db)).not.toContain(SECRET);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 0 });
	});

	it("is still cleaned up by v0.0.349 after sync has dropped the summary (#914)", async () => {
		receiveRedaction(db);
		receiveOutdatedText(db);

		expect(clearStaleSummaryV0349(db, "t1", "old")).toBe(true);
		expectTextGone(db);

		// Its next summary lists the redaction, so an upgraded host takes it.
		await run(db, "t1", parrot(), "old");
		const row = db.query("SELECT * FROM threads WHERE id = 't1'").get() as Record<string, unknown>;
		expect(row.summary).toBe("- clean recap");
		expect(withoutOutdatedSummary(db, row)).toBeNull();
		expectTextGone(db);
	});

	for (const [outcome, reply] of [
		["fails", () => Promise.reject(new Error("relay down"))],
		["returns nothing", () => ""],
		["succeeds", () => "- clean recap"],
	] as const) {
		it(`is removed when it arrives during a summary job that ${outcome} (#914)`, async () => {
			redactMessage(db, "m1", "A");
			const g = gate();
			const pending = run(
				db,
				"t1",
				new FakeLLM(async () => {
					await g.opened;
					return reply();
				}),
			);
			receiveOutdatedText(db);
			g.open();
			await pending;

			expectTextGone(db);
			const row = threadRow(db, "t1");
			expect(row.summary).toBe(outcome === "succeeds" ? "- clean recap" : null);
			expect(JSON.parse(row.summary_coverage ?? "{}")).toMatchObject(
				outcome === "succeeds" ? { status: "ok" } : { status: "failed", failures: 1 },
			);
			// Both writes of that transaction must win on a peer that compares timestamps.
			const peer = makeDb();
			sync(db, peer);
			expect(threadRow(peer, "t1")).toEqual(row);
			peer.close();
		});
	}

	it("is remembered until its redaction arrives, even if a summary job fails (#914)", async () => {
		receiveOutdatedText(db);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 0 });
		const failing = new FakeLLM(() => Promise.reject(new Error("relay down")));
		expect((await run(db, "t1", failing)).ok).toBe(false);
		// A redaction the dropped summary did not cover says nothing about it.
		addMessage(db, "t1", "m9", "user", "unrelated", 9);
		receiveRedaction(db, "m9");
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 0 });
		expect(threadRow(db, "t1").title).toContain(SECRET);

		receiveRedaction(db);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
		expectTextGone(db);
	});

	it("is remembered when it arrives, without its redaction, during a job that fails (#914)", async () => {
		const g = gate();
		const pending = run(
			db,
			"t1",
			new FakeLLM(async () => {
				await g.opened;
				throw new Error("relay down");
			}),
		);
		receiveOutdatedText(db);
		const marked = threadRow(db, "t1");
		g.open();
		expect((await pending).ok).toBe(false);
		expect(threadRow(db, "t1")).toEqual(marked);
		receiveRedaction(db);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
		expectTextGone(db);
	});

	it("is not forgotten for a summary that covers less than the dropped one (#914)", async () => {
		receiveOutdatedText(db, at(50));
		const before = threadRow(db, "t1");
		expect(await run(db, "t1", parrot())).toMatchObject({
			ok: true,
			value: { summaryGenerated: false },
		});
		expect(threadRow(db, "t1")).toEqual(before);
		// One that covers as much is itself outdated once the redaction arrives.
		addMessage(db, "t1", "m60", "user", "carry on", 60);
		await run(db, "t1", parrot());
		expect(threadRow(db, "t1").summary).toContain(SECRET);
		receiveRedaction(db);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
		expectTextGone(db);
	});

	it("is removed when a later message is redacted before the cleanup ran (#914)", () => {
		// Neither the title nor the summary comes from this message, so only the follow-up clears them.
		addMessage(db, "t1", "late", "user", "another secret", 4_000_000_000);
		receiveRedaction(db);
		receiveOutdatedText(db, at(4_000_000_001));
		expect(redactMessage(db, "late", "A").ok).toBe(true);
		expectTextGone(db);
	});

	it("waits for the index before scanning every thread", async () => {
		await run(db, "t1", parrot());
		updateRow(db, "messages", "m1", { content: "[redacted]" }, "B");
		db.run("DROP INDEX idx_messages_redacted");
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 0 });
		ensureDeferredIndexes(db);
		expect(clearStaleSummaries(db, "A")).toEqual({ cleared: 1 });
	});
});

// Facts carry the clock of the host that extracted them. A message can be dated later than
// that: a peer's clock ran ahead, or insertMessageRow placed the row after such a message (#917).
describe("facts stamped earlier than the message they came from", () => {
	beforeEach(() => {
		addThread(db, "ahead");
		addMessage(db, "ahead", "peer", "assistant", "hello", 3600);
	});

	const sources = {
		"a local message placed after a future row": () =>
			insertMessageRow(
				db,
				{
					id: "secret",
					thread_id: "ahead",
					role: "user",
					content: `the password is ${SECRET}`,
					model_id: null,
					tool_name: null,
					created_at: at(0),
					modified_at: at(0),
					host_origin: "A",
					deleted: 0,
					exit_code: null,
					metadata: null,
				},
				"A",
			),
		"a peer's own future row": () =>
			addMessage(db, "ahead", "secret", "user", `the password is ${SECRET}`, 3601),
	};
	for (const [source, add] of Object.entries(sources)) {
		/** Facts stored five minutes in. The real clock is long past the message by the redaction. */
		const extract = async () => {
			add();
			await run(db, "ahead", parrot());
			db.run("UPDATE semantic_memory SET modified_at = ? WHERE source = 'ahead'", [at(300)]);
			expect(liveMemoryText(db)).toContain(SECRET);
		};

		it(`go when the message is redacted: ${source}`, async () => {
			await extract();
			expect(redactMessage(db, "secret", "A").ok).toBe(true);
			expect(liveMemoryText(db)).not.toContain(SECRET);
		});

		it(`go with a stale summary: ${source}`, async () => {
			await extract();
			updateRow(db, "messages", "secret", { content: "[redacted]" }, "B");
			expect(clearStaleSummary(db, "ahead", "A")).toBe(true);
			expect(liveMemoryText(db)).not.toContain(SECRET);
		});
	}
});

describe("redaction boundaries", () => {
	it("keeps the summary and title when the redacted message fed neither", async () => {
		await generateThreadTitle(db, "t1", parrot(), "A");
		await run(db, "t1", parrot());
		const before = threadRow(db, "t1");
		addMessage(db, "t1", "late", "user", "newer secret", 4_000_000_000);
		redactMessage(db, "late", "A");
		expect(threadRow(db, "t1")).toEqual(before);
	});

	it("erases only this thread's facts, and the next summary writes them again", async () => {
		const facts = (thread: string) =>
			db.query("SELECT value FROM semantic_memory WHERE source = ? AND deleted = 0").all(thread);
		addThread(db, "t2");
		addMessage(db, "t2", "o1", "user", "hello", 1);
		addMessage(db, "t2", "o2", "assistant", "hi", 2);
		await run(db, "t1", parrot());
		await run(db, "t2", parrot());
		addMessage(db, "t1", "late", "user", "newer secret", 4_000_000_000);
		redactMessage(db, "late", "A");
		// A fact does not record which messages it came from, so none of them stays.
		expect(facts("t1")).toEqual([]);
		expect(facts("t2")).toEqual([{ value: "clean recap" }]);

		redactMessage(db, "m1", "A");
		addMessage(db, "t1", "next", "user", "carry on", 4_000_000_001);
		await run(db, "t1", parrot());
		expect(facts("t1")).toEqual([{ value: "clean recap" }]);
	});

	it("leaves memories it cannot tie to the message", async () => {
		insertRow(
			db,
			"semantic_memory",
			{
				id: "mem",
				key: "ops:note",
				value: "written by the agent",
				source: "t1",
				created_at: at(3),
				modified_at: at(3),
				tier: "default",
				deleted: 0,
			} as never,
			"A",
		);
		redactMessage(db, "m1", "A");
		expect(liveMemoryText(db)).toContain("written by the agent");
	});

	it("replicates over a stored timestamp from a clock that runs ahead", () => {
		const peer = makeDb();
		updateRow(db, "messages", "m1", {}, "A", { modifiedAt: "2099-01-01T00:00:00.000Z" });
		sync(db, peer);
		redactMessage(db, "m1", "A");
		sync(db, peer);
		expect(peer.query("SELECT content FROM messages WHERE id = 'm1'").get()).toEqual({
			content: "[redacted]",
		});
		peer.close();
	});

	it("reads a bounded slice when rebuilding a very long thread", async () => {
		db.transaction(() => {
			for (let i = 0; i < 3000; i++)
				addMessage(db, "t1", `long${i}`, "user", `${i} ${"x".repeat(1000)}`, 100 + i);
		})();
		await run(db, "t1", parrot());
		redactMessage(db, "m1", "A");

		let contentRead = 0;
		const prepare = db.prepare.bind(db);
		// Count message bodies handed to JavaScript by either statement API.
		const watch = <S extends { all: unknown; iterate: unknown }>(statement: S): S =>
			new Proxy(statement, {
				get(target, prop) {
					const value = Reflect.get(target, prop, target);
					if (typeof value !== "function") return value;
					return (...args: unknown[]) => {
						const out = value.apply(target, args);
						const count = (row: unknown) => {
							const content = (row as { content?: unknown } | null)?.content;
							if (typeof content === "string") contentRead += content.length;
						};
						if (prop === "all") for (const row of out as unknown[]) count(row);
						if (prop !== "iterate") return out;
						return (function* () {
							for (const row of out as Iterable<unknown>) {
								count(row);
								yield row;
							}
						})();
					};
				},
			});
		const query = db.query.bind(db);
		db.query = ((sql: string) => watch(query(sql))) as typeof db.query;
		db.prepare = ((sql: string) => watch(prepare(sql))) as typeof db.prepare;
		const next = parrot();
		await run(db, "t1", next);
		expect(next.prompts[0]).toContain("2999 ");
		expect(next.prompts[0]?.length).toBeLessThan(17_000);
		expect(contentRead).toBeLessThan(20_000);
		const coverage = JSON.parse(threadRow(db, "t1").summary_coverage ?? "{}");
		expect(coverage.inputRows).toBe(3002);
		expect(coverage.includedRows + coverage.cappedRows).toBe(3002);
	});
});

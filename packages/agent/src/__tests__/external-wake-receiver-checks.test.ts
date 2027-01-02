import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, externalWakePayloadToStore, insertRow, softDelete } from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import { hashStoredRow } from "../context-assembly";
import { hashRepeatedText } from "../external-wake-checks";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

// Piece 13 step 5: checks the route host makes before it accepts an external wake.
// They run before the "unsupported" refusal, which stays while no provider exists.

const SITE = "route-site";
const T0 = "2026-01-01T00:00:00.000Z";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	insertRow(
		db,
		"threads",
		{
			id: "thread-x",
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			created_at: T0,
			last_message_at: T0,
			modified_at: T0,
		} as never,
		SITE,
	);
});
afterEach(() => db.close());

function agent(id: string, retired: boolean): void {
	insertRow(
		db,
		"agents",
		{
			id,
			name: id,
			persona: "p",
			tools: null,
			model_hint: null,
			retired_at: retired ? T0 : null,
			created_by_thread: null,
			created_at: T0,
			modified_at: T0,
			deleted: 0,
		} as never,
		SITE,
	);
}

const wake = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	thread_id: "thread-x",
	model: "gemini-4-neon",
	route_id: "site-a:antigravity:gemini-4-neon",
	thinking_level: "high",
	triggers: [],
	trigger_count: 0,
	repeated: { known: true, keys: [], hashes: {} },
	owner_user_id: "u",
	agent: { kind: "main" },
	tools: [{ name: "memory" }],
	file_read_scope: "all",
	context: {
		identity: "p",
		stable: "s",
		project: null,
		history: [],
		history_sources: [],
		varying: "",
	},
	...extra,
});

async function run(
	payload: Record<string, unknown>,
	id: string = randomUUID(),
	log: Logger = logger,
): Promise<Record<string, unknown>> {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, 'notify_wakeup', ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			JSON.stringify(payload),
			id,
			now,
			new Date(Date.now() + 60000).toISOString(),
			SITE,
			now,
		],
	);
	const processor = new RelayProcessor(
		db,
		SITE,
		new Map<string, MCPClient>(),
		new ModelRouter(new Map(), "m"),
		log,
		new TypedEventEmitter(),
	);
	const handle = processor.start(10);
	const read = () =>
		db
			.query<{ payload: string }, [string]>(
				"SELECT payload FROM durable_work WHERE ref_id = ? AND kind = 'error'",
			)
			.get(id);
	await waitFor(() => read() !== null);
	handle.stop();
	const link = db
		.query<{ state: string }, [string]>("SELECT state FROM external_wake_turns WHERE wake_id = ?")
		.get(id);
	expect(link?.state).toBe("refused");
	const body = JSON.parse(read()?.payload ?? "{}") as Record<string, unknown>;
	expect(body.code).toBe("external_wake_refused");
	expect(body.retriable).toBe(false);
	return body;
}

describe("route host checks before accepting an external wake (step 5)", () => {
	it("refuses an unknown aux agent, never falling back to the main agent", async () => {
		const body = await run(wake({ agent: { kind: "aux", id: "nobody" } }));
		expect(String(body.error)).toMatch(/agent/);
		expect(body.reason).toBeUndefined();
	});

	it("refuses a retired aux agent", async () => {
		agent("old", true);
		const body = await run(wake({ agent: { kind: "aux", id: "old" } }));
		expect(String(body.error)).toMatch(/agent/);
	});

	it("passes a live aux agent on to the unsupported refusal", async () => {
		agent("live", false);
		const body = await run(wake({ agent: { kind: "aux", id: "live" } }));
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("refuses a wake whose thread is missing here", async () => {
		const body = await run(wake({ thread_id: "thread-absent" }));
		expect(String(body.error)).toMatch(/thread/);
		expect(body.reason).toBeUndefined();
	});

	it("refuses a wake whose thread is soft-deleted", async () => {
		softDelete(db, "threads", "thread-x", SITE);
		const body = await run(wake());
		expect(String(body.error)).toMatch(/thread|erased/);
	});

	it("leaves a complete wake for a live thread and the main agent to the unsupported refusal", async () => {
		const body = await run(wake());
		expect(String(body.error)).toMatch(/unsupported/);
	});

	const row = { role: "user", tool_name: null, content: "hello" };
	function message(): void {
		insertRow(
			db,
			"messages",
			{
				id: "m-1",
				thread_id: "thread-x",
				...row,
				created_at: T0,
				modified_at: T0,
				host_origin: SITE,
				deleted: 0,
			} as never,
			SITE,
		);
	}
	const ranged = (hash: string) =>
		wake({
			context: {
				identity: "p",
				stable: "s",
				project: null,
				history: [{ kind: "range", thread_id: "thread-x", anchor_created_at: T0, count: 1 }],
				history_sources: [{ id: "m-1", content_hash: hash }],
				varying: "",
			},
		});

	it("accepts a history range whose rows match their hashes", async () => {
		message();
		const body = await run(ranged(hashStoredRow(row)));
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("refuses a history range with a changed row as stale", async () => {
		message();
		const body = await run(ranged(hashStoredRow({ ...row, content: "old text" })));
		expect(body.reason).toBe("stale");
	});

	it("refuses a history range with a missing row as stale", async () => {
		const body = await run(ranged(hashStoredRow(row)));
		expect(body.reason).toBe("stale");
	});

	it("accepts inline history without looking up rows", async () => {
		const body = await run(
			wake({
				context: {
					identity: "p",
					stable: "s",
					project: null,
					history: [{ kind: "inline", message: { role: "user", content: "hi" } }],
					history_sources: [{ id: "m-absent", content_hash: "h" }],
					varying: "",
				},
			}),
		);
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("stubs the stored text of a late resend of an erased wake when it is claimed", async () => {
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-t', 'thread-x', 'user', '[redacted]', ?, ?, ?, 0)",
			[T0, T0, SITE],
		);
		const body = await run(wake({ triggers: [{ message_id: "m-t" }], trigger_count: 1 }));
		expect(body.reason).toBe("erased");
		const stored = db
			.query<{ payload: string }, []>(
				"SELECT payload FROM durable_work WHERE kind = 'notify_wakeup'",
			)
			.get();
		const payload = JSON.parse(stored?.payload ?? "{}");
		expect(payload.erased).toBe(true);
		expect(payload.context).toBeUndefined();
		expect(payload.triggers).toBeUndefined();
	});

	it("stubs a late resend answered from an erased refusal link", async () => {
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-t', 'thread-x', 'user', '[redacted]', ?, ?, ?, 0)",
			[T0, T0, SITE],
		);
		const full = wake({ triggers: [{ message_id: "m-t" }], trigger_count: 1 });
		const id = randomUUID();
		await run(full, id);
		// The inbox fence was pruned; the hub resends the full wake with the same id.
		db.run("DELETE FROM durable_work");
		await run(full, id);
		const stored = db
			.query<{ payload: string }, []>(
				"SELECT payload FROM durable_work WHERE kind = 'notify_wakeup'",
			)
			.get();
		const payload = JSON.parse(stored?.payload ?? "{}");
		expect(payload.erased).toBe(true);
		expect(payload.context).toBeUndefined();
	});
	it("refuses a stub stored without a link as erased when it is claimed", async () => {
		const body = await run({ thread_id: "thread-x", route_id: "r", erased: true });
		expect(body.reason).toBe("erased");
	});

	it("stores a peer's wake unchanged unless this host knows it is erased", () => {
		const native = { thread_id: "thread-x", payload: { note: "x" } };
		expect(
			externalWakePayloadToStore(db, { id: "n", kind: "notify_wakeup", payload: native }),
		).toBe(native);
		const other = { anything: true, route_id: "r" };
		expect(externalWakePayloadToStore(db, { id: "o", kind: "tool_call", payload: other })).toBe(
			other,
		);
		const live = wake();
		expect(externalWakePayloadToStore(db, { id: "w", kind: "notify_wakeup", payload: live })).toBe(
			live,
		);
		softDelete(db, "threads", "thread-x", SITE);
		expect(
			externalWakePayloadToStore(db, { id: "w", kind: "notify_wakeup", payload: live }),
		).toEqual({
			thread_id: "thread-x",
			route_id: "site-a:antigravity:gemini-4-neon",
			erased: true,
		});
	});

	it("stubs a peer's wake at store time when its link was refused as erased", async () => {
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m-t', 'thread-x', 'user', '[redacted]', ?, ?, ?, 0)",
			[T0, T0, SITE],
		);
		const full = wake({ triggers: [{ message_id: "m-t" }], trigger_count: 1 });
		const id = randomUUID();
		await run(full, id);
		// The trigger's text comes back (say a reseed), so only the link knows.
		db.run("UPDATE messages SET content = 'back' WHERE id = 'm-t'");
		expect(externalWakePayloadToStore(db, { id, kind: "notify_wakeup", payload: full })).toEqual({
			thread_id: "thread-x",
			route_id: "site-a:antigravity:gemini-4-neon",
			erased: true,
		});
		expect(
			externalWakePayloadToStore(db, { id: randomUUID(), kind: "notify_wakeup", payload: full }),
		).toBe(full);
	});

	const STUB = {
		thread_id: "thread-x",
		route_id: "site-a:antigravity:gemini-4-neon",
		erased: true,
	};
	const storedWake = () =>
		JSON.parse(
			db
				.query<{ payload: string }, []>(
					"SELECT payload FROM durable_work WHERE kind = 'notify_wakeup'",
				)
				.get()?.payload ?? "null",
		);

	it("stores a wake that names `erased` as its stub, whatever the value", () => {
		for (const erased of [true, false]) {
			const full = wake({ erased });
			expect(
				externalWakePayloadToStore(db, { id: randomUUID(), kind: "notify_wakeup", payload: full }),
			).toEqual(STUB);
		}
	});

	it("stubs the stored text of a wake refused as stale when it is claimed", async () => {
		message();
		const body = await run(ranged(hashStoredRow({ ...row, content: "old text" })));
		expect(body.reason).toBe("stale");
		expect(storedWake()).toEqual(STUB);
	});

	it("answers a resend of a stale wake from its link after the fence was pruned, and stubs it", async () => {
		message();
		const stale = ranged(hashStoredRow({ ...row, content: "old text" }));
		const id = randomUUID();
		const first = await run(stale, id);
		db.run("DELETE FROM durable_work");
		const again = await run(stale, id);
		expect(again).toEqual(first);
		expect(again.reason).toBe("stale");
		expect(storedWake()).toEqual(STUB);
	});

	function msg(id: string, createdAt: string, content: string): void {
		insertRow(
			db,
			"messages",
			{
				id,
				thread_id: "thread-x",
				role: "user",
				tool_name: null,
				content,
				created_at: createdAt,
				modified_at: createdAt,
				host_origin: SITE,
				deleted: 0,
			} as never,
			SITE,
		);
	}
	const T1 = "2026-01-01T00:00:01.000Z";
	const twoRows = (sources: Array<[string, string]>, anchor: string) =>
		wake({
			context: {
				identity: "p",
				stable: "s",
				project: null,
				history: [{ kind: "range", thread_id: "thread-x", anchor_created_at: anchor, count: 2 }],
				history_sources: sources.map(([id, content]) => ({
					id,
					content_hash: hashStoredRow({ role: "user", tool_name: null, content }),
				})),
				varying: "",
			},
		});

	it("refuses as stale when the rows resolve in another order than history_sources", async () => {
		msg("m-a", T0, "a");
		msg("m-b", T1, "b");
		const body = await run(
			twoRows(
				[
					["m-b", "b"],
					["m-a", "a"],
				],
				T1,
			),
		);
		expect(body.reason).toBe("stale");
	});

	it("accepts rows with the same created_at in either order (hosts may order ties differently)", async () => {
		msg("m-a", T0, "a");
		msg("m-b", T0, "b");
		const body = await run(
			twoRows(
				[
					["m-b", "b"],
					["m-a", "a"],
				],
				T0,
			),
		);
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("refuses duplicate ids in history_sources as invalid, with no reason", async () => {
		msg("m-a", T0, "a");
		msg("m-b", T0, "b");
		const body = await run(
			twoRows(
				[
					["m-a", "a"],
					["m-a", "a"],
				],
				T0,
			),
		);
		expect(String(body.error)).toMatch(/history_sources/);
		expect(body.reason).toBeUndefined();
	});

	it("logs a failed range lookup without the wake's text before refusing as stale", async () => {
		const logged: unknown[] = [];
		const capture: Logger = {
			...logger,
			warn: (message, context) => logged.push([message, context]),
			error: (message, context) => logged.push([message, context]),
		};
		const w = ranged(hashStoredRow(row));
		(w.context as Record<string, unknown>).stable = "STABLE-SECRET";
		const body = await run(w, randomUUID(), capture);
		expect(body.reason).toBe("stale");
		const text = JSON.stringify(logged);
		expect(text).toContain("could not be resolved");
		expect(text).toContain("expects 1 rows");
		expect(text).not.toContain("STABLE-SECRET");
	});
});

// The plain refusal for a missing thread (no reason) relies on this: a link is removed
// only by its thread's soft deletion, never by a hard delete or any other path, so a
// resend after a reseed is still answered from its link and never starts a turn. The
// one other trigger (R-ET215) removes only `voided` rows of a soft-deleted task, whose
// copies the claim-time deleted-task refusal answers instead.
describe("external wake links are removed only by their thread's soft deletion", () => {
	const links = () =>
		(db.query("SELECT COUNT(*) AS n FROM external_wake_turns").get() as { n: number }).n;

	it("has exactly two triggers that delete links: thread soft deletion and task soft deletion of void rows", () => {
		const triggers = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%DELETE FROM external_wake_turns%' ORDER BY name",
			)
			.all();
		expect(triggers.map((t) => t.name)).toEqual([
			"external_wake_turns_task_deleted",
			"external_wake_turns_thread_deleted",
		]);
		const taskTrigger = db
			.query<{ sql: string }, []>(
				"SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'external_wake_turns_task_deleted'",
			)
			.get();
		expect(taskTrigger?.sql).toContain("state = 'voided'");
	});

	it("keeps a link through an edit and a hard delete of its thread; a resend is answered from it", async () => {
		const id = randomUUID();
		const first = await run(wake(), id);
		expect(String(first.error)).toMatch(/unsupported/);
		db.run("UPDATE threads SET title = 'renamed' WHERE id = 'thread-x'");
		db.run("DELETE FROM threads WHERE id = 'thread-x'");
		expect(links()).toBe(1);
		db.run("DELETE FROM durable_work");
		expect(await run(wake(), id)).toEqual(first);
	});

	it("removes the link when its thread is soft-deleted", async () => {
		await run(wake());
		expect(links()).toBe(1);
		softDelete(db, "threads", "thread-x", SITE);
		expect(links()).toBe(0);
	});
});

describe("repeated-source hashes (step 5)", () => {
	function other(summary: string | null, title: string | null): void {
		insertRow(
			db,
			"threads",
			{
				id: "t-other",
				user_id: "u",
				interface: "web",
				host_origin: SITE,
				summary,
				title,
				created_at: T0,
				last_message_at: T0,
				modified_at: T0,
			} as never,
			SITE,
		);
	}
	function memory(value: string): void {
		insertRow(
			db,
			"semantic_memory",
			{
				id: "mem-1",
				key: "k",
				value,
				source: "t-other",
				created_at: T0,
				modified_at: T0,
				deleted: 0,
			} as never,
			SITE,
		);
	}
	const repeated = (hashes: Record<string, Record<string, string>>) =>
		wake({ repeated: { known: true, keys: Object.keys(hashes).sort(), hashes } });

	it("accepts summary and memory text that match their hashes", async () => {
		other("sum", "ttl");
		memory("val");
		const body = await run(
			repeated({
				"thread:t-other": { summary: hashRepeatedText("sum") },
				"memory:mem-1": { value: hashRepeatedText("val") },
			}),
		);
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("refuses a summary regenerated since the wake was built as stale", async () => {
		other("new summary", "ttl");
		const body = await run(repeated({ "thread:t-other": { summary: hashRepeatedText("old") } }));
		expect(body.reason).toBe("stale");
	});

	it("does not refuse when only a field the wake does not repeat changed", async () => {
		other("sum", "a renamed title");
		const body = await run(repeated({ "thread:t-other": { summary: hashRepeatedText("sum") } }));
		expect(String(body.error)).toMatch(/unsupported/);
	});

	it("refuses a changed title when the title is repeated", async () => {
		other("sum", "new title");
		const body = await run(repeated({ "thread:t-other": { title: hashRepeatedText("ttl") } }));
		expect(body.reason).toBe("stale");
	});

	it("refuses a memory rewritten since the wake was built as stale", async () => {
		memory("rewritten");
		const body = await run(repeated({ "memory:mem-1": { value: hashRepeatedText("val") } }));
		expect(body.reason).toBe("stale");
	});

	it("refuses a repeated source not present here as stale", async () => {
		const body = await run(repeated({ "memory:mem-1": { value: hashRepeatedText("val") } }));
		expect(body.reason).toBe("stale");
	});

	it("refuses a repeated key without a hash as invalid, with no reason", async () => {
		memory("val");
		const body = await run(wake({ repeated: { known: true, keys: ["memory:mem-1"], hashes: {} } }));
		expect(String(body.error)).toMatch(/repeated\.hashes/);
		expect(body.reason).toBeUndefined();
	});
});

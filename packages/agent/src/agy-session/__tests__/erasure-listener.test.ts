/** #1085 cutover slice 2b: harness sessions deleted on a redaction or thread deletion (R-ET112, R-ET158). */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	insertRow,
	setChangelogEventBus,
	softDelete,
	updateRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { type AgyErasureListener, subscribeAgyErasures } from "../erasure-listener";
import type { AgySessionLedger } from "../ledger";

const SITE = "here";
const NOW = "2027-01-02T00:00:00.000Z";

let db: Database;
let bus: TypedEventEmitter;
let listener: AgyErasureListener | null = null;

function ledger(
	sessionId: string,
	over: { messages?: string[]; repeated?: string[] | null } = {},
): AgySessionLedger {
	return {
		sessionId,
		messages: (over.messages ?? ["m-1"]).map((id) => ({ id, contentHash: "h" })),
		purgeRecords: [],
		repeated: over.repeated === undefined ? [] : over.repeated,
		repeatedHashes: {},
		credentialId: "c",
		fileReadScope: "s",
		identityHash: "i",
	};
}

function thread(id: string, summary: string | null = null): void {
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			color: 0,
			title: "T",
			summary,
			summary_through: null,
			created_at: NOW,
			last_message_at: NOW,
			modified_at: NOW,
			deleted: 0,
		} as never,
		SITE,
	);
}

function message(id: string, threadId: string, content = "hello"): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: threadId,
			role: "user",
			content,
			created_at: NOW,
			modified_at: NOW,
			host_origin: SITE,
			deleted: 0,
		} as never,
		SITE,
	);
}

function memory(id: string): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id,
			key: `k-${id}`,
			value: "PINNED",
			source: "t",
			tier: "pinned",
			created_at: NOW,
			modified_at: NOW,
			deleted: 0,
		} as never,
		SITE,
	);
}

let turnSeq = 0;
function sessionTurn(threadId: string, host = SITE): void {
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, host_origin, session_id, deleted) VALUES (?, ?, 'm', 0, 0, ?, ?, 's', 0)",
		[`turn-${++turnSeq}`, threadId, NOW, host],
	);
}

function setup(
	opts: {
		mayHold?: () => boolean;
		running?: Map<string, Promise<void>>;
	} = {},
) {
	const ledgers = new Map<string, Array<{ sessionId: string; ledger: AgySessionLedger | null }>>();
	const deleted: string[] = [];
	const ends: Array<[string, boolean]> = [];
	const log: string[] = [];
	const guest = {
		ensureStarted: async () => {
			log.push("start");
		},
		endNamespace: async (runId: string, o: { deleteLayer: boolean }) => {
			ends.push([runId, o.deleteLayer]);
		},
		layerPaths: () => {
			throw new Error("not in this test");
		},
		exec: async () => {
			throw new Error("not in this test");
		},
	};
	listener = subscribeAgyErasures({
		db,
		siteId: SITE,
		eventBus: bus,
		guest: guest as never,
		mayHoldSessions: opts.mayHold ?? (() => true),
		runningTurn: (t) => opts.running?.get(t) ?? null,
		createStore: (threadId) => ({
			listLedgers: async () => {
				log.push(`list:${threadId}`);
				return [...(ledgers.get(threadId) ?? [])];
			},
			deleteSession: async (id) => {
				deleted.push(`${threadId}/${id}`);
				ledgers.set(
					threadId,
					(ledgers.get(threadId) ?? []).filter((l) => l.sessionId !== id),
				);
			},
		}),
	});
	const put = (threadId: string, l: AgySessionLedger | null, sessionId = l?.sessionId ?? "x") => {
		ledgers.set(threadId, [...(ledgers.get(threadId) ?? []), { sessionId, ledger: l }]);
	};
	return { listener, deleted, ends, log, put };
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	bus = new TypedEventEmitter();
	setChangelogEventBus(bus);
	thread("t-1", "A summary");
	thread("t-2");
	message("m-1", "t-1");
	message("m-2", "t-1");
	memory("mem-1");
	sessionTurn("t-1");
	sessionTurn("t-2");
});

afterEach(async () => {
	await listener?.stop();
	listener = null;
	setChangelogEventBus(null);
	db.close();
});

describe("subscribeAgyErasures (R-ET112)", () => {
	it("a redacted message deletes each session of its thread that holds it, and only those", async () => {
		const t = setup();
		t.put("t-1", ledger("s-holds", { messages: ["m-1"] }));
		t.put("t-1", ledger("s-other", { messages: ["m-2"] }));
		t.put("t-2", ledger("s-t2", { messages: ["m-1"] }));
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual(["t-1/s-holds"]);
	});

	it("a deleted message counts as an erasure too", async () => {
		const t = setup();
		t.put("t-1", ledger("s-holds", { messages: ["m-2"] }));
		softDelete(db, "messages", "m-2", SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual(["t-1/s-holds"]);
	});

	it("an edit that erases nothing deletes nothing and boots nothing", async () => {
		const t = setup();
		t.put("t-1", ledger("s-holds", { messages: ["m-1"] }));
		updateRow(db, "messages", "m-1", { content: "edited" } as never, SITE);
		updateRow(db, "threads", "t-1", { summary: "a newer summary" } as never, SITE);
		updateRow(db, "semantic_memory", "mem-1", { value: "updated" } as never, SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual([]);
		expect(t.log).toEqual([]);
	});

	it("a deleted or redacted memory deletes every session, on any thread, that repeats it", async () => {
		const t = setup();
		t.put("t-1", ledger("s-a", { repeated: ["memory:mem-1"] }));
		t.put("t-1", ledger("s-b", { repeated: ["memory:mem-9"] }));
		t.put("t-2", ledger("s-c", { repeated: ["memory:mem-1", "thread:t-1"] }));
		softDelete(db, "semantic_memory", "mem-1", SITE);
		await t.listener.idle();
		expect(t.deleted.sort()).toEqual(["t-1/s-a", "t-2/s-c"]);
	});

	it("a cleared summary deletes the sessions that repeat the thread", async () => {
		const t = setup();
		t.put("t-2", ledger("s-c", { repeated: ["thread:t-1"] }));
		t.put("t-2", ledger("s-d", { repeated: [] }));
		updateRow(db, "threads", "t-1", { summary: null } as never, SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual(["t-2/s-c"]);
	});

	it("a ledger that cannot be trusted, or that never listed its repeats, is deleted", async () => {
		const t = setup();
		t.put("t-1", null, "s-bad");
		t.put("t-2", ledger("s-unknown", { repeated: null }));
		t.put("t-2", ledger("s-fine", { repeated: [] }));
		softDelete(db, "semantic_memory", "mem-1", SITE);
		await t.listener.idle();
		expect(t.deleted.sort()).toEqual(["t-1/s-bad", "t-2/s-unknown"]);
	});

	it("a deleted thread ends its namespace and deletes its whole layer (R-ET112)", async () => {
		const t = setup();
		t.put("t-2", ledger("s-c", { repeated: ["thread:t-1"] }));
		softDelete(db, "threads", "t-1", SITE);
		await t.listener.idle();
		expect(t.ends).toEqual([["t-1", true]]);
		expect(t.deleted).toEqual(["t-2/s-c"]);
	});

	it("looks only at threads whose session turns ran on this host", async () => {
		thread("t-3");
		message("m-3", "t-3");
		sessionTurn("t-3", "elsewhere");
		const t = setup();
		t.put("t-3", ledger("s-3", { messages: ["m-3"] }));
		updateRow(db, "messages", "m-3", { content: "[redacted]" } as never, SITE);
		softDelete(db, "threads", "t-3", SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual([]);
		expect(t.ends).toEqual([]);
		// The deleted thread's key may be repeated on this host's threads; t-3 itself is never touched.
		expect(t.log.filter((l) => l.includes("t-3"))).toEqual([]);
	});

	it("never boots a guest on a host that cannot hold a session", async () => {
		const t = setup({ mayHold: () => false });
		t.put("t-1", ledger("s-holds"));
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		softDelete(db, "threads", "t-2", SITE);
		await t.listener.idle();
		expect(t.log).toEqual([]);
		expect(t.ends).toEqual([]);
		expect(t.deleted).toEqual([]);
	});

	it("marks a running turn's thread affected and deletes after the turn ends (R-ET158)", async () => {
		let end = () => {};
		const running = new Map([["t-1", new Promise<void>((r) => (end = r))]]);
		const t = setup({ running });
		t.put("t-1", ledger("s-holds", { messages: ["m-1"] }));
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		await new Promise((r) => setTimeout(r, 5));
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		expect(t.listener.sessionAffected("t-2")).toBe(false);
		expect(t.deleted).toEqual([]);
		// The turn extended the ledger with a new session while it ran.
		t.put("t-1", ledger("s-new", { messages: ["m-1", "m-2"] }));
		running.delete("t-1");
		end();
		await t.listener.idle();
		expect(t.deleted.sort()).toEqual(["t-1/s-holds", "t-1/s-new"]);
		expect(t.listener.sessionAffected("t-1")).toBe(false);
	});

	it("waits for a running turn before deleting a deleted thread's layer", async () => {
		let end = () => {};
		const running = new Map([["t-1", new Promise<void>((r) => (end = r))]]);
		const t = setup({ running });
		softDelete(db, "threads", "t-1", SITE);
		await new Promise((r) => setTimeout(r, 5));
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		expect(t.ends).toEqual([]);
		end();
		await t.listener.idle();
		expect(t.ends).toEqual([["t-1", true]]);
		expect(t.listener.sessionAffected("t-1")).toBe(false);
	});

	it("stops listening after stop()", async () => {
		const t = setup();
		t.put("t-1", ledger("s-holds"));
		await t.listener.stop();
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		await t.listener.idle();
		expect(t.deleted).toEqual([]);
	});

	it("marks another thread at once and never queues its erasure behind a running turn (R-ET158)", async () => {
		message("m-3", "t-2");
		let endA = () => {};
		const running = new Map([["t-1", new Promise<void>((r) => (endA = r))]]);
		const t = setup({ running });
		t.put("t-1", ledger("s-a", { messages: ["m-1"] }));
		t.put("t-2", ledger("s-b", { messages: ["m-3"] }));
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		updateRow(db, "messages", "m-3", { content: "[redacted]" } as never, SITE);
		// Marked as the entry is heard, before anything was awaited.
		expect(t.listener.sessionAffected("t-2")).toBe(true);
		await new Promise((r) => setTimeout(r, 5));
		// t-1's turn still runs; t-2's deletion did not wait for it.
		expect(t.deleted).toEqual(["t-2/s-b"]);
		expect(t.listener.sessionAffected("t-2")).toBe(false);
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		running.delete("t-1");
		endA();
		await t.listener.idle();
		expect(t.deleted).toEqual(["t-2/s-b", "t-1/s-a"]);
		expect(t.listener.sessionAffected("t-1")).toBe(false);
	});

	it("a key erasure marks every thread with a running turn at once, then unmarks one that holds nothing", async () => {
		const running = new Map([
			["t-1", new Promise<void>(() => {})],
			["t-2", new Promise<void>(() => {})],
		]);
		const t = setup({ running });
		t.put("t-1", ledger("s-a", { repeated: ["memory:mem-1"] }));
		t.put("t-2", ledger("s-b", { repeated: [] }));
		softDelete(db, "semantic_memory", "mem-1", SITE);
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		expect(t.listener.sessionAffected("t-2")).toBe(true);
		await new Promise((r) => setTimeout(r, 5));
		expect(t.listener.sessionAffected("t-1")).toBe(true);
		expect(t.listener.sessionAffected("t-2")).toBe(false);
		expect(t.deleted).toEqual([]);
	});

	it("stop() ends an erasure waiting for a turn; nothing is deleted after it settles", async () => {
		let end = () => {};
		const running = new Map([["t-1", new Promise<void>((r) => (end = r))]]);
		const t = setup({ running });
		t.put("t-1", ledger("s-holds", { messages: ["m-1"] }));
		updateRow(db, "messages", "m-1", { content: "[redacted]" } as never, SITE);
		softDelete(db, "threads", "t-1", SITE);
		await new Promise((r) => setTimeout(r, 5));
		const started = Date.now();
		await t.listener.stop();
		expect(Date.now() - started).toBeLessThan(1000);
		running.delete("t-1");
		end();
		await new Promise((r) => setTimeout(r, 5));
		expect(t.deleted).toEqual([]);
		expect(t.ends).toEqual([]);
		expect(t.listener.sessionAffected("t-1")).toBe(false);
	});
});

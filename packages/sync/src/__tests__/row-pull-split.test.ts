import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	decodeFrame,
	type RowPullResponsePayload,
	type WsFrame,
	WsMessageType,
} from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";

/**
 * #1102: a row pull whose request frame would exceed the budget is sent as
 * several requests, one after another, each measured as an encoded frame.
 */

const KEY = new Uint8Array(32).fill(3);
const IDLE_MS = 300_000;
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";
const BUDGET = 1024;

const memory = (id: string) => ({
	id,
	key: id,
	value: "v",
	source: "test",
	created_at: OLD,
	modified_at: OLD,
	deleted: 0,
});

const keys = (prefix: string, n: number) =>
	Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(4, "0")}`);

type Sent = { frame: WsFrame; bytes: number };
type RowPullRequestFrame = Extract<WsFrame, { type: WsMessageType.ROW_PULL_REQUEST }>;
type Tables = Array<{ table: string; pks: string[] }>;
type Internals = {
	pendingRowPullRequests: Map<string, unknown>;
	encodeRowPullRequest: (tables: Tables, key: Uint8Array) => unknown;
	packRowPullTables: (tables: Tables, budget: number) => Tables[];
};
const internals = (transport: WsTransport) => transport as unknown as Internals;

const webhookBase = {
	task_id: "task",
	thread_id: "thread",
	created_at: OLD,
	secret: "test",
};
/** `old` is a tombstone for the live `shared` webhook; `replacement` takes its name. */
const webhook = (pk: string) => ({
	id: pk,
	name: pk === "replacement" || pk === "old" ? "shared" : pk,
	...webhookBase,
	modified_at: NEW,
	deleted: pk === "old" ? 1 : 0,
});
const rowFor = (table: string, pk: string) =>
	table === "webhooks" ? webhook(pk) : table === "semantic_memory" ? memory(pk) : undefined;

function flush(): Promise<void> {
	return (async () => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	})();
}

describe("row-pull request split (#1102)", () => {
	const cleanups: Array<() => void> = [];
	const inFlight: Promise<unknown>[] = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
		await Promise.allSettled(inFlight.splice(0));
		jest.useRealTimers();
		// A timed-out test never reaches its own finally: restore spies here too.
		jest.restoreAllMocks();
	});

	function track<T>(work: Promise<T>): Promise<T> {
		inFlight.push(work);
		void work.catch(() => {});
		return work;
	}

	function setup(budget: number | null = BUDGET) {
		const db = new Database(":memory:");
		applySchema(db);
		const spoke = new WsTransport({
			db,
			siteId: "spoke",
			eventBus: new TypedEventEmitter(),
			isHub: false,
			...(budget === null ? {} : { rowPullRequestFrameBytes: budget }),
		});
		const sent: Sent[] = [];
		/** `refuse` makes the link refuse sends, as a backpressured socket does. */
		const link: { refuse: boolean; onRefuse?: () => void } = { refuse: false };
		const connect = () =>
			spoke.addPeer(
				"hub",
				(frame) => {
					if (link.refuse) {
						link.onRefuse?.();
						return false;
					}
					const decoded = decodeFrame(frame, KEY);
					if (decoded.ok) sent.push({ frame: decoded.value, bytes: frame.byteLength });
					return true;
				},
				KEY,
			);
		connect();
		cleanups.push(() => {
			spoke.stop();
			db.close();
		});
		const ofType = <T extends WsMessageType>(type: T) =>
			sent.filter((s) => s.frame.type === type) as Array<{
				frame: Extract<WsFrame, { type: T }>;
				bytes: number;
			}>;
		const requests = () => ofType(WsMessageType.ROW_PULL_REQUEST);
		const respond = (
			request_id: string,
			table_name: string,
			rows: RowPullResponsePayload["rows"],
			last: boolean,
		) =>
			spoke.handleRowPullResponse({
				request_id,
				table_name,
				rows,
				last,
				apply_report: true,
			});
		const stored = (table = "semantic_memory") =>
			(db.query(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[]).map(
				(row) => row.id,
			);
		const insertOldWebhook = () =>
			db.run(
				"INSERT INTO webhooks (id, name, task_id, thread_id, created_at, secret, modified_at, deleted) VALUES ('old', 'shared', 'task', 'thread', ?, 'test', ?, 0)",
				[OLD, OLD],
			);
		const liveShared = () =>
			db.query("SELECT id FROM webhooks WHERE deleted = 0 AND name = 'shared'").get();
		const pending = () => internals(spoke).pendingRowPullRequests.size;
		return {
			db,
			spoke,
			sent,
			link,
			connect,
			ofType,
			requests,
			respond,
			stored,
			insertOldWebhook,
			liveShared,
			pending,
		};
	}

	/** Answer one request: a page per table, `last` on the final one. */
	function answer(
		env: ReturnType<typeof setup>,
		request: RowPullRequestFrame,
		rowFor: (table: string, pk: string) => Record<string, unknown> | undefined,
	) {
		const { request_id, tables } = request.payload;
		tables.forEach(({ table, pks }, index) => {
			const rows = pks.flatMap((pk) => {
				const row = rowFor(table, pk);
				return row ? [row] : [];
			});
			env.respond(request_id, table, rows, index === tables.length - 1);
		});
	}

	/** Answer every request from index `from` on, including the ones each answer sends. */
	async function answerFrom(
		env: ReturnType<typeof setup>,
		from: number,
		rows: (table: string, pk: string) => Record<string, unknown> | undefined = rowFor,
	) {
		for (let i = from; i < env.requests().length; i++) {
			answer(env, env.requests()[i].frame, rows);
			await flush();
		}
	}

	const keyCount = (tables: Tables) => tables.reduce((sum, t) => sum + t.pks.length, 0);

	it("keeps a small pull in one request", async () => {
		const env = setup(null);
		const encode = spyOn(internals(env.spoke), "encodeRowPullRequest");
		const pks = keys("mem", 200);
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
		expect(env.requests()).toHaveLength(1);
		expect(encode).toHaveBeenCalledTimes(1);
		answer(env, env.requests()[0].frame, (_, pk) => memory(pk));
		expect(await pending).toEqual({
			applied: 200,
			skipped: 0,
			failed: 0,
			by_table: { semantic_memory: { applied: 200, skipped: 0, failed: 0 } },
		});
	});

	it("encodes each part of a split pull only when it is sent, never the whole pull", async () => {
		const env = setup();
		const encode = spyOn(internals(env.spoke), "encodeRowPullRequest");
		const pks = keys("mem", 200);
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
		expect(encode).toHaveBeenCalledTimes(1);
		expect(keyCount(encode.mock.calls[0][0])).toBeLessThan(pks.length);
		answer(env, env.requests()[0].frame, rowFor);
		await flush();
		expect(encode).toHaveBeenCalledTimes(2);
		await answerFrom(env, 1);
		expect(env.requests().length).toBeGreaterThan(2);
		expect(encode.mock.calls.length).toBe(env.requests().length);
		expect(await pending).toMatchObject({ applied: 200, failed: 0 });
	});

	it("measures every encoded part and halves one that is still over budget", async () => {
		const env = setup();
		// Packing that misjudged the size: everything in one part.
		spyOn(internals(env.spoke), "packRowPullTables").mockImplementation((tables) => [tables]);
		const pks = keys("mem", 200);
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
		await answerFrom(env, 0);
		const all = env.requests();
		expect(all.length).toBeGreaterThan(1);
		for (const { bytes } of all) expect(bytes).toBeLessThanOrEqual(BUDGET);
		expect(all.flatMap((s) => s.frame.payload.tables.flatMap((t) => t.pks))).toEqual(pks);
		expect(await pending).toMatchObject({ applied: 200, failed: 0 });
	});

	it("gives every part a distinct request id with a frozen clock and random source", async () => {
		const env = setup();
		const random = spyOn(Math, "random").mockReturnValue(0.5);
		const now = spyOn(Date, "now").mockReturnValue(1_000_000);
		const pks = keys("mem", 200);
		try {
			const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
			await answerFrom(env, 0);
			expect(await pending).toMatchObject({ applied: 200, failed: 0 });
		} finally {
			random.mockRestore();
			now.mockRestore();
		}
		const ids = env.requests().map((s) => s.frame.payload.request_id);
		expect(ids.length).toBeGreaterThan(1);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("keeps a part refused by backpressure and sends it when the socket drains", async () => {
		const env = setup();
		const pks = keys("mem", 200);
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
		env.link.refuse = true;
		answer(env, env.requests()[0].frame, rowFor);
		await flush();
		expect(env.requests()).toHaveLength(1);
		// Still full: refused again and kept.
		env.spoke.resumeRowPullRequests("hub");
		expect(env.requests()).toHaveLength(1);
		env.link.refuse = false;
		env.spoke.resumeRowPullRequests("hub");
		expect(env.requests()).toHaveLength(2);
		// Sent once: a later drain does not send it again.
		env.spoke.resumeRowPullRequests("hub");
		expect(env.requests()).toHaveLength(2);
		await answerFrom(env, 1);
		expect(await pending).toMatchObject({ applied: 200, failed: 0 });
		expect(env.stored()).toEqual(pks);
		expect(env.pending()).toBe(0);
	});

	it("keeps an unsplit pull refused by backpressure and sends it when the socket drains", async () => {
		const env = setup(null);
		env.link.refuse = true;
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks: ["mem-1"] }]));
		await flush();
		expect(env.requests()).toHaveLength(0);
		env.link.refuse = false;
		env.spoke.resumeRowPullRequests("hub");
		await answerFrom(env, 0);
		expect(await pending).toMatchObject({ applied: 1, failed: 0 });
	});

	it("settles a part refused by backpressure when the socket never drains", async () => {
		jest.useFakeTimers();
		const env = setup();
		const pks = keys("mem", 200);
		let state: { error?: unknown } = {};
		env.spoke.requestRowPull([{ table: "semantic_memory", pks }]).then(
			() => {},
			(error) => {
				state = { error };
			},
		);
		env.link.refuse = true;
		answer(env, env.requests()[0].frame, rowFor);
		await flush();
		jest.advanceTimersByTime(IDLE_MS - 1_000);
		await flush();
		expect(state.error).toBeUndefined();
		jest.advanceTimersByTime(1_000);
		await flush();
		expect(String(state.error)).toContain("Row pull request timed out");
		env.link.refuse = false;
		env.spoke.resumeRowPullRequests("hub");
		// A cancel refused by the full socket would retry after a second.
		jest.advanceTimersByTime(2_000);
		expect(env.requests()).toHaveLength(1);
		// The hub never saw the refused part, so there is nothing to cancel.
		expect(env.ofType(WsMessageType.SYNC_STREAM_CANCEL)).toEqual([]);
		expect(env.pending()).toBe(0);
	});

	it("fails a part refused because the hub is gone", async () => {
		const env = setup();
		const pks = keys("mem", 200);
		const pending = track(env.spoke.requestRowPull([{ table: "semantic_memory", pks }]));
		env.link.refuse = true;
		env.link.onRefuse = () => env.spoke.removePeer("hub");
		answer(env, env.requests()[0].frame, rowFor);
		await expect(pending).rejects.toThrow();
		expect(env.pending()).toBe(0);
	});

	it("settles a split pull whose stalled part sits between held live rows and the unsent part that releases them", async () => {
		jest.useFakeTimers();
		const env = setup();
		let state: { error?: unknown } = {};
		env.spoke
			.requestRowPull([
				{ table: "webhooks", pks: ["replacement"] },
				{ table: "semantic_memory", pks: keys("mem", 300) },
				{ table: "webhooks", pks: ["old"] },
			])
			.then(
				() => {},
				(error) => {
					state = { error };
				},
			);
		answer(env, env.requests()[0].frame, rowFor);
		await flush();
		expect(env.requests()).toHaveLength(2);
		expect(env.requests()[1].frame.payload.tables.map((t) => t.table)).toEqual(["semantic_memory"]);
		// The replacement waits for the tombstone in a part not yet sent.
		expect(env.stored("webhooks")).toEqual([]);
		jest.advanceTimersByTime(IDLE_MS);
		await flush();
		expect(String(state.error)).toContain("Row pull request timed out");
		expect(env.requests()).toHaveLength(2);
		expect(env.pending()).toBe(0);
	});

	it.each(["stop", "disconnect"])(
		"settles a split pull on %s between parts while live rows are held",
		async (how) => {
			const env = setup();
			const pending = track(
				env.spoke.requestRowPull([
					{ table: "webhooks", pks: ["replacement"] },
					{ table: "semantic_memory", pks: keys("mem", 300) },
					{ table: "webhooks", pks: ["old"] },
				]),
			);
			answer(env, env.requests()[0].frame, rowFor);
			await flush();
			expect(env.requests()).toHaveLength(2);
			expect(env.stored("webhooks")).toEqual([]);
			if (how === "stop") env.spoke.stop();
			else env.spoke.removePeer("hub");
			await expect(pending).rejects.toThrow("connection closed");
			expect(env.requests()).toHaveLength(2);
			expect(env.pending()).toBe(0);
		},
	);

	it("holds another pull's live rows for a split pull's later tombstone, and both settle", async () => {
		const env = setup();
		env.insertOldWebhook();
		const split = track(
			env.spoke.requestRowPull([
				{ table: "semantic_memory", pks: keys("mem", 300) },
				{ table: "webhooks", pks: ["old"] },
			]),
		);
		expect(env.requests()).toHaveLength(1);
		const other = track(env.spoke.requestRowPull([{ table: "webhooks", pks: ["replacement"] }]));
		expect(env.requests()).toHaveLength(2);
		answer(env, env.requests()[1].frame, rowFor);
		await flush();
		expect(env.liveShared()).toEqual({ id: "old" });
		answer(env, env.requests()[0].frame, rowFor);
		await flush();
		expect(env.liveShared()).toEqual({ id: "old" });
		await answerFrom(env, 2);
		expect(await split).toMatchObject({ applied: 301, failed: 0 });
		expect(await other).toMatchObject({ applied: 1, failed: 0 });
		expect(env.liveShared()).toEqual({ id: "replacement" });
		expect(env.pending()).toBe(0);
	});

	it("sends an oversized pull as sequential requests under the budget and aggregates every outcome", async () => {
		const env = setup();
		const pks = keys("mem", 200);
		const bad = pks[150];
		const pending = track(
			env.spoke.requestRowPull([
				{ table: "semantic_memory", pks },
				{ table: "users", pks: ["missing"] },
			]),
		);
		const requested: string[] = [];
		for (let i = 0; i < 1_000; i++) {
			const all = env.requests();
			// One request at a time: the next goes out only after the last page.
			expect(all).toHaveLength(i + 1);
			const { frame, bytes } = all[i];
			expect(bytes).toBeLessThanOrEqual(BUDGET);
			for (const { table, pks: part } of frame.payload.tables) {
				for (const pk of part) requested.push(`${table}:${pk}`);
			}
			answer(env, frame, (table, pk) =>
				table === "semantic_memory"
					? pk === bad
						? { ...memory(pk), value: null }
						: memory(pk)
					: undefined,
			);
			await flush();
			if (env.requests().length === i + 1) break;
		}
		const sentRequests = env.requests();
		expect(sentRequests.length).toBeGreaterThan(1);
		expect(requested).toEqual([...pks.map((pk) => `semantic_memory:${pk}`), "users:missing"]);
		const outcome = {
			applied: 199,
			skipped: 0,
			failed: 2,
			by_table: {
				semantic_memory: { applied: 199, skipped: 0, failed: 1 },
				users: { applied: 0, skipped: 0, failed: 1 },
			},
		};
		expect(await pending).toEqual(outcome);
		// Every request is acknowledged with its own outcome.
		const acks = env.ofType(WsMessageType.ROW_PULL_ACK).map((s) => s.frame.payload);
		expect(acks.map((ack) => ack.request_id)).toEqual(
			sentRequests.map((s) => s.frame.payload.request_id),
		);
		expect(acks.reduce((sum, ack) => sum + (ack.applied ?? 0), 0)).toBe(199);
		expect(acks.reduce((sum, ack) => sum + (ack.failed ?? 0), 0)).toBe(2);
	});

	it.each(["webhooks", "rss_feeds", "checks"])(
		"holds %s replacements until a tombstone in a later request has landed",
		async (table) => {
			const env = setup();
			const extra =
				table === "webhooks"
					? { secret: "test" }
					: table === "rss_feeds"
						? { url: "https://example.test/feed" }
						: { command: "true" };
			const base = { task_id: "task", thread_id: "thread", created_at: OLD, ...extra };
			const old = { id: "old", name: "shared", ...base, modified_at: OLD, deleted: 0 };
			env.db.run(
				`INSERT INTO ${table} (${Object.keys(old).join(", ")}) VALUES (${Object.keys(old)
					.map(() => "?")
					.join(", ")})`,
				Object.values(old),
			);
			const fillers = keys("fill", 120);
			const pks = ["replacement", ...fillers, "old"];
			const pending = track(env.spoke.requestRowPull([{ table, pks }]));
			const rowFor = (_: string, pk: string) =>
				pk === "old"
					? { ...old, deleted: 1, modified_at: NEW }
					: pk === "replacement"
						? { id: pk, name: "shared", ...base, modified_at: NEW, deleted: 0 }
						: { id: pk, name: pk, ...base, modified_at: NEW, deleted: 0 };
			const live = () =>
				env.db.query(`SELECT id FROM ${table} WHERE deleted = 0 AND name = 'shared'`).get();
			for (let i = 0; i < 1_000; i++) {
				const all = env.requests();
				const { frame } = all[i];
				const hasOld = frame.payload.tables.some((t) => t.pks.includes("old"));
				answer(env, frame, rowFor);
				await flush();
				if (!hasOld) {
					// The replacement waits for the tombstone still to come.
					expect(live()).toEqual({ id: "old" });
					expect(env.requests()).toHaveLength(i + 2);
				} else break;
			}
			expect(env.requests().length).toBeGreaterThan(1);
			expect(await pending).toMatchObject({ failed: 0, applied: pks.length });
			expect(live()).toEqual({ id: "replacement" });
		},
	);

	it("keeps rows of completed requests across a disconnect, and the next pass asks only for the rest", async () => {
		const env = setup();
		const pks = keys("mem", 200);
		env.spoke.start();
		env.spoke.requestConsistency = async () =>
			new Map([["semantic_memory", { count: pks.length, pks }]]);
		const first = track(env.spoke.runBackfill());
		for (let i = 0; i < 100 && env.requests().length === 0; i++) await Bun.sleep(1);
		const firstRequest = env.requests()[0].frame;
		const firstKeys = firstRequest.payload.tables.flatMap((t) => t.pks);
		answer(env, firstRequest, (_, pk) => memory(pk));
		await flush();
		// The second request is out; the connection drops before it is answered.
		expect(env.requests()).toHaveLength(2);
		env.spoke.removePeer("hub");
		await expect(first).rejects.toThrow("connection closed");
		expect(env.stored()).toEqual(firstKeys);
		env.connect();
		const before = env.requests().length;
		const second = track(env.spoke.runBackfill());
		const asked: string[] = [];
		for (let i = 0; i < 1_000; i++) {
			for (let w = 0; w < 100 && env.requests().length <= before + i; w++) await Bun.sleep(1);
			const request = env.requests()[before + i]?.frame;
			if (!request) break;
			asked.push(...request.payload.tables.flatMap((t) => t.pks));
			answer(env, request, (_, pk) => memory(pk));
			await flush();
			if (asked.length + firstKeys.length >= pks.length) break;
		}
		expect(asked).toEqual(pks.filter((pk) => !firstKeys.includes(pk)));
		expect(await second).toMatchObject({ pulled: asked.length, requested: asked.length });
		expect(env.stored()).toEqual(pks);
	});

	it("gives each request its own no-progress deadline and cancels only the stalled one", async () => {
		jest.useFakeTimers();
		const env = setup();
		const pks = keys("mem", 200);
		let state: { error?: unknown } = {};
		const pending = env.spoke.requestRowPull([{ table: "semantic_memory", pks }]);
		pending.then(
			() => {},
			(error) => {
				state = { error };
			},
		);
		const firstRequest = env.requests()[0].frame;
		const firstKeys = firstRequest.payload.tables.flatMap((t) => t.pks);
		// The first request takes almost the whole deadline but finishes.
		jest.advanceTimersByTime(IDLE_MS - 1_000);
		answer(env, firstRequest, (_, pk) => memory(pk));
		await flush();
		expect(env.requests()).toHaveLength(2);
		// The second gets a full deadline of its own.
		jest.advanceTimersByTime(IDLE_MS - 1_000);
		await flush();
		expect(state.error).toBeUndefined();
		jest.advanceTimersByTime(1_000);
		await flush();
		expect(String(state.error)).toContain("Row pull request timed out");
		const cancels = env.ofType(WsMessageType.SYNC_STREAM_CANCEL).map((s) => s.frame.payload);
		expect(cancels).toEqual([
			{ stream: "row_pull", request_id: env.requests()[1].frame.payload.request_id },
		]);
		expect(env.requests()).toHaveLength(2);
		expect(env.stored()).toEqual(firstKeys);
	});

	it("sends a consistency request whose size does not grow with table size", async () => {
		const sizeWith = (rows: number) => {
			const env = setup();
			const insert = env.db.prepare(
				"INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at, deleted) VALUES (?, ?, 'v', 'test', ?, ?, 0)",
			);
			env.db.transaction(() => {
				for (const id of keys("row", rows)) insert.run(id, id, OLD, OLD);
			})();
			track(env.spoke.requestConsistency([]));
			const [request] = env.ofType(WsMessageType.CONSISTENCY_REQUEST);
			return request.bytes;
		};
		const small = sizeWith(100);
		const large = sizeWith(9_000);
		expect(Math.abs(large - small)).toBeLessThan(64);
		expect(large).toBeLessThan(256 * 1024);
	});
});

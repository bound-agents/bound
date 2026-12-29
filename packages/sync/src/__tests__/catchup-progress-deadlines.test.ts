import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { decodeFrame, type WsFrame, WsMessageType } from "../ws-frames.js";
import { ConsistencyTimeoutError, WsTransport } from "../ws-transport.js";

/**
 * #1033: a returning spoke's catch-up must not be cut off by a fixed total
 * deadline while pages are still arriving. Each deadline covers a lack of
 * progress instead: a page that adds requested rows (row pull) or advances the
 * cursor (consistency) restarts it, and anything else leaves it running.
 * Fake timers drive every deadline; nothing waits on the wall clock.
 */

const KEY = new Uint8Array(32).fill(9);
const IDLE_MS = 300_000;
const OLD = "2026-01-01T00:00:00.000Z";

const memory = (id: string) => ({
	id,
	key: id,
	value: "v",
	source: "test",
	created_at: OLD,
	modified_at: OLD,
	deleted: 0,
});

describe("catch-up deadlines follow progress (#1033)", () => {
	let db: Database;
	let spoke: WsTransport;
	let sent: WsFrame[];

	function connect(): void {
		spoke.addPeer(
			"hub",
			(frame) => {
				const decoded = decodeFrame(frame, KEY);
				if (decoded.ok) sent.push(decoded.value);
				return true;
			},
			KEY,
		);
	}

	function ofType<T extends WsMessageType>(type: T) {
		return sent.filter((frame) => frame.type === type) as Array<Extract<WsFrame, { type: T }>>;
	}

	function lastId(type: WsMessageType.ROW_PULL_REQUEST | WsMessageType.CONSISTENCY_REQUEST) {
		const frame = ofType(type).at(-1);
		if (!frame) throw new Error("no request sent");
		return frame.payload.request_id as string;
	}

	function cancels() {
		return ofType(WsMessageType.SYNC_STREAM_CANCEL).map((frame) => frame.payload);
	}

	function stored(): string[] {
		return (db.query("SELECT id FROM semantic_memory ORDER BY id").all() as { id: string }[]).map(
			(row) => row.id,
		);
	}

	/** Observe the outcome without awaiting, so fake time can keep moving. */
	function watch<T>(promise: Promise<T>) {
		const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
		promise.then(
			(value) => Object.assign(state, { settled: true, value }),
			(error) => Object.assign(state, { settled: true, error }),
		);
		return state;
	}

	async function flush(): Promise<void> {
		for (let i = 0; i < 5; i++) await Promise.resolve();
	}

	beforeEach(() => {
		jest.useFakeTimers();
		db = new Database(":memory:");
		applySchema(db);
		spoke = new WsTransport({
			db,
			siteId: "spoke",
			eventBus: new TypedEventEmitter(),
			isHub: false,
		});
		sent = [];
		connect();
	});

	afterEach(() => {
		spoke.stop();
		db.close();
		jest.useRealTimers();
	});

	describe("row pull", () => {
		function page(id: string, rows: string[], last = false) {
			spoke.handleRowPullResponse({
				request_id: id,
				table_name: "semantic_memory",
				rows: rows.map(memory),
				last,
				apply_report: true,
			});
		}

		it("keeps a slow pull alive for as long as each page adds requested rows", async () => {
			const pks = ["a", "b", "c", "d", "e"];
			const outcome = watch(spoke.requestRowPull([{ table: "semantic_memory", pks }]));
			const id = lastId(WsMessageType.ROW_PULL_REQUEST);
			for (const pk of pks.slice(0, -1)) {
				jest.advanceTimersByTime(IDLE_MS - 1_000);
				page(id, [pk]);
				await flush();
				expect(outcome.settled).toBe(false);
			}
			jest.advanceTimersByTime(IDLE_MS - 1_000);
			page(id, ["e"], true);
			await flush();
			expect(outcome.error).toBeUndefined();
			expect(outcome.value).toMatchObject({ applied: 5, failed: 0 });
			expect(cancels()).toEqual([]);
		});

		it("ends a stalled pull, cancels it on the hub and keeps the rows already applied", async () => {
			const outcome = watch(
				spoke.requestRowPull([{ table: "semantic_memory", pks: ["a", "b", "c"] }]),
			);
			const id = lastId(WsMessageType.ROW_PULL_REQUEST);
			jest.advanceTimersByTime(IDLE_MS - 1_000);
			page(id, ["a"]);
			// Repeats and rows nobody asked for are traffic, not progress.
			for (let i = 0; i < 3; i++) {
				jest.advanceTimersByTime(100_000);
				page(id, ["a", "zzz"]);
			}
			await flush();
			expect(outcome.settled).toBe(true);
			expect(String(outcome.error)).toContain("Row pull request timed out");
			expect(cancels()).toEqual([{ stream: "row_pull", request_id: id }]);
			expect(stored()).toEqual(["a"]);
		});

		it("settles at once on disconnect, keeping applied rows and no live deadline", async () => {
			const outcome = watch(spoke.requestRowPull([{ table: "semantic_memory", pks: ["a", "b"] }]));
			page(lastId(WsMessageType.ROW_PULL_REQUEST), ["a"]);
			spoke.removePeer("hub");
			await flush();
			expect(String(outcome.error)).toContain("connection closed");
			jest.advanceTimersByTime(10 * IDLE_MS);
			expect(cancels()).toEqual([]);
			expect(stored()).toEqual(["a"]);
		});

		it("a stalled pass keeps its rows and the next pass asks only for the rest", async () => {
			spoke.start();
			spoke.requestConsistency = async () =>
				new Map([["semantic_memory", { count: 3, pks: ["a", "b", "c"] }]]);
			const first = watch(spoke.runBackfill({ trigger: "initial" }));
			await flush();
			const firstId = lastId(WsMessageType.ROW_PULL_REQUEST);
			page(firstId, ["a"]);
			jest.advanceTimersByTime(IDLE_MS);
			await flush();
			expect(String(first.error)).toContain("timed out");

			const second = watch(spoke.runBackfill({ trigger: "periodic" }));
			await flush();
			const pulls = ofType(WsMessageType.ROW_PULL_REQUEST);
			expect(pulls).toHaveLength(2);
			expect(pulls[1].payload.tables).toEqual([{ table: "semantic_memory", pks: ["b", "c"] }]);
			page(lastId(WsMessageType.ROW_PULL_REQUEST), ["b", "c"], true);
			await flush();
			expect(second.error).toBeUndefined();
			expect(second.value).toMatchObject({ pulled: 2 });
			expect(stored()).toEqual(["a", "b", "c"]);
		});
	});

	describe("consistency check", () => {
		function page(id: string, offset: number, nextOffset: number) {
			spoke.handleConsistencyResponse({
				request_id: id,
				table: "semantic_memory",
				pks: [`pk-${offset}`],
				count: 100,
				has_more: true,
				table_index: 0,
				table_count: 2,
				next_table_index: 0,
				next_offset: nextOffset,
			});
		}

		function done(id: string) {
			spoke.handleConsistencyResponse({
				request_id: id,
				table: "tasks",
				pks: [],
				count: 0,
				has_more: false,
				table_index: 1,
				table_count: 2,
				all_done: true,
			});
		}

		it("keeps a slow check alive for as long as its cursor advances", async () => {
			const outcome = watch(spoke.requestConsistency([]));
			const id = lastId(WsMessageType.CONSISTENCY_REQUEST);
			for (let offset = 0; offset < 4; offset++) {
				jest.advanceTimersByTime(IDLE_MS - 1_000);
				page(id, offset, offset + 1);
				await flush();
				expect(outcome.settled).toBe(false);
			}
			jest.advanceTimersByTime(IDLE_MS - 1_000);
			done(id);
			await flush();
			expect(outcome.error).toBeUndefined();
			expect((outcome.value as Map<string, { pks: string[] }>).get("semantic_memory")?.pks).toEqual(
				["pk-0", "pk-1", "pk-2", "pk-3"],
			);
			expect(cancels()).toEqual([]);
		});

		it("ends a check whose responses stop advancing and cancels it on the hub", async () => {
			const outcome = watch(spoke.requestConsistency([]));
			const id = lastId(WsMessageType.CONSISTENCY_REQUEST);
			jest.advanceTimersByTime(IDLE_MS - 1_000);
			page(id, 0, 1);
			for (let i = 0; i < 3; i++) {
				jest.advanceTimersByTime(100_000);
				page(id, 0, 1);
			}
			await flush();
			expect(outcome.error).toBeInstanceOf(ConsistencyTimeoutError);
			expect(cancels()).toEqual([{ stream: "consistency", request_id: id }]);

			// The cursor survives for the next pass.
			watch(spoke.requestConsistency([]));
			expect(ofType(WsMessageType.CONSISTENCY_REQUEST).at(-1)?.payload).toMatchObject({
				resume_table_index: 0,
				resume_offset: 1,
			});
		});

		it("settles at once on disconnect after progress and resumes from the cursor", async () => {
			const outcome = watch(spoke.requestConsistency([]));
			page(lastId(WsMessageType.CONSISTENCY_REQUEST), 0, 1);
			spoke.removePeer("hub");
			await flush();
			expect(String(outcome.error)).toContain("connection closed");
			jest.advanceTimersByTime(10 * IDLE_MS);
			expect(cancels()).toEqual([]);
			connect();
			watch(spoke.requestConsistency([]));
			expect(ofType(WsMessageType.CONSISTENCY_REQUEST).at(-1)?.payload).toMatchObject({
				resume_offset: 1,
			});
		});
	});
});

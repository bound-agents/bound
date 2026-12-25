import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import {
	decodeFrame,
	type RowPullResponsePayload,
	type WsFrame,
	WsMessageType,
} from "../ws-frames.js";
import { WsTransport } from "../ws-transport.js";

const KEY = new Uint8Array(32).fill(1);
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-02T00:00:00.000Z";
const memory = (id: string, modified_at = OLD) => ({
	id,
	key: id,
	value: "initial",
	source: "test",
	created_at: OLD,
	modified_at,
	deleted: 0,
});

function transport(db: Database, isHub = false): WsTransport {
	return new WsTransport({
		db,
		siteId: isHub ? "hub" : "spoke",
		eventBus: new TypedEventEmitter(),
		isHub,
	});
}

describe("row-pull outcomes", () => {
	let db: Database;
	let spoke: WsTransport;
	let sent: WsFrame[];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		spoke = transport(db);
		sent = [];
		spoke.addPeer(
			"hub",
			(frame) => {
				const result = decodeFrame(frame, KEY);
				if (result.ok) sent.push(result.value);
				return true;
			},
			KEY,
		);
	});

	afterEach(() => {
		spoke.stop();
		db.close();
	});

	function requests() {
		return sent.flatMap((frame) =>
			frame.type === WsMessageType.ROW_PULL_REQUEST ? [frame.payload] : [],
		);
	}

	function acks() {
		return sent.flatMap((frame) =>
			frame.type === WsMessageType.ROW_PULL_ACK ? [frame.payload] : [],
		);
	}

	function response(
		request_id: string,
		table_name: string,
		rows: RowPullResponsePayload["rows"],
		last: boolean,
		report = true,
	) {
		spoke.handleRowPullResponse({
			request_id,
			table_name,
			rows,
			last,
			...(report ? { apply_report: true } : {}),
		});
	}

	it("reports failed, stale, applied, and missing rows separately per table in the result and ACK", async () => {
		db.run(
			`INSERT INTO semantic_memory (id, key, value, source, created_at, modified_at) VALUES ('stale', 'stale', 'local', 'test', ?, ?)`,
			[OLD, NEW],
		);
		const pending = spoke.requestRowPull([
			{ table: "semantic_memory", pks: ["good", "bad", "stale"] },
			{ table: "users", pks: ["missing"] },
		]);
		const id = requests()[0].request_id;
		response(
			id,
			"semantic_memory",
			[memory("good"), { ...memory("bad"), value: null }, memory("stale")],
			false,
		);
		response(id, "users", [], true);
		const outcome = {
			applied: 1,
			failed: 2,
			skipped: 1,
			by_table: {
				semantic_memory: { applied: 1, failed: 1, skipped: 1 },
				users: { applied: 0, failed: 1, skipped: 0 },
			},
		};
		expect(await pending).toEqual(outcome);
		expect(acks()).toEqual([{ request_id: id, ...outcome }]);
		expect(db.query("SELECT value FROM semantic_memory WHERE id = 'stale'").get()).toEqual({
			value: "local",
		});
	});

	it("accepts legacy replies and does not send an ACK that would move a v0.0.333 hub's cursors", async () => {
		const pending = spoke.requestRowPull([{ table: "semantic_memory", pks: ["good"] }]);
		response(requests()[0].request_id, "semantic_memory", [memory("good")], true, false);
		expect(await pending).toMatchObject({ applied: 1, failed: 0, skipped: 0 });
		expect(acks()).toEqual([]);
	});

	async function withRetryTimers(
		test: (retries: Array<() => void>, advanceCooldown: () => void) => Promise<void>,
	) {
		let now = Date.parse(NEW);
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const setTimer = globalThis.setTimeout;
		const retries: Array<() => void> = [];
		const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: () => void,
			ms?: number,
		) => {
			const handle = setTimer(callback, ms);
			// Request deadlines use the same duration; the retry alone calls unref.
			if (ms === 300_000) {
				const unref = handle.unref.bind(handle);
				handle.unref = () => {
					retries.push(() => {
						clearTimeout(handle);
						callback();
					});
					return unref();
				};
			}
			return handle;
		}) as typeof setTimeout);
		try {
			spoke.start();
			spoke.requestConsistency = async () =>
				new Map([["semantic_memory", { count: 1, pks: ["bad"] }]]);
			await test(retries, () => {
				now += 300_001;
			});
		} finally {
			timer.mockRestore();
			clock.mockRestore();
		}
	}

	async function waitForPull(index: number) {
		await Bun.sleep(0);
		return requests()[index].request_id;
	}

	function rejectRow(id: string) {
		response(id, "semantic_memory", [{ ...memory("bad"), value: null }], true);
	}

	async function completeRetry(index: number) {
		response(await waitForPull(index), "semantic_memory", [memory("bad")], true);
		await Bun.sleep(0);
		expect(acks().at(-1)).toMatchObject({ applied: 1, failed: 0 });
	}

	it("marks a permanently rejected row incomplete and rate-limits fresh passes", async () => {
		await withRetryTimers(async (retries, advanceCooldown) => {
			const backfill = spoke.runBackfill();
			rejectRow(await waitForPull(0));
			expect(await backfill).toMatchObject({ incomplete: true, pulled: 0 });
			expect(await spoke.runBackfill()).toMatchObject({ skipped: "cooldown" });
			expect(requests()).toHaveLength(1);
			expect(retries).toHaveLength(1);
			advanceCooldown();
			retries[0]();
			rejectRow(await waitForPull(1));
			await Bun.sleep(0);
			expect(acks().map((ack) => ack.failed)).toEqual([1, 1]);
			expect(await spoke.runBackfill()).toMatchObject({ skipped: "cooldown" });
			expect(requests()).toHaveLength(2);
			expect(retries).toHaveLength(2);
		});
	});

	it("does not arm a timer when a retry pass is interrupted by stop, but retries after restart", async () => {
		await withRetryTimers(async (retries, advanceCooldown) => {
			const backfill = spoke.runBackfill();
			rejectRow(await waitForPull(0));
			await backfill;
			advanceCooldown();
			retries[0]();
			await waitForPull(1);
			spoke.stop();
			await Bun.sleep(0);
			expect(retries).toHaveLength(1);

			spoke.start();
			expect(retries).toHaveLength(2);
			advanceCooldown();
			retries[1]();
			await completeRetry(2);
			expect(retries).toHaveLength(2);
		});
	});

	it("does not arm a timer when an ordinary pass resolves incomplete after stop", async () => {
		await withRetryTimers(async (retries, advanceCooldown) => {
			const backfill = spoke.runBackfill();
			rejectRow(await waitForPull(0));
			spoke.stop();
			expect(await backfill).toMatchObject({ incomplete: true });
			expect(retries).toHaveLength(0);

			spoke.start();
			expect(retries).toHaveLength(1);
			advanceCooldown();
			retries[0]();
			await completeRetry(1);
			expect(retries).toHaveLength(1);
		});
	});

	it("ignores a stopped timer callback without consuming the replacement timer after restart", async () => {
		await withRetryTimers(async (retries, advanceCooldown) => {
			const backfill = spoke.runBackfill();
			rejectRow(await waitForPull(0));
			await backfill;
			spoke.stop();
			advanceCooldown();
			retries[0]();
			await Bun.sleep(0);
			expect(requests()).toHaveLength(1);

			spoke.start();
			expect(retries).toHaveLength(2);
			retries[0]();
			await Bun.sleep(0);
			expect(requests()).toHaveLength(1);
			retries[1]();
			await completeRetry(1);
			expect(retries).toHaveLength(2);
		});
	});

	it("skips an older live row even when its former name now belongs to another row", async () => {
		const row = {
			id: "renamed",
			name: "old-name",
			secret: "test",
			task_id: "task",
			thread_id: "thread",
			created_at: OLD,
			modified_at: OLD,
			deleted: 0,
		};
		const insert = db.prepare(
			"INSERT INTO webhooks (id, name, secret, task_id, thread_id, created_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		insert.run(...Object.values({ ...row, name: "new-name", modified_at: NEW }));
		insert.run(...Object.values({ ...row, id: "replacement", modified_at: NEW }));
		const pending = spoke.requestRowPull([{ table: "webhooks", pks: [row.id] }]);
		response(requests()[0].request_id, "webhooks", [row], true);
		expect(await pending).toMatchObject({ applied: 0, failed: 0, skipped: 1 });
	});

	it.each(["webhooks", "rss_feeds", "checks"])(
		"applies %s tombstones before replacements across pages and concurrent streams",
		async (table) => {
			const extra =
				table === "webhooks"
					? { secret: "test" }
					: table === "rss_feeds"
						? { url: "https://example.test/feed" }
						: { command: "true" };
			const row = {
				name: "shared",
				task_id: "task",
				thread_id: "thread",
				created_at: OLD,
				...extra,
			};
			const old = { id: "old", ...row, modified_at: OLD, deleted: 0 };
			db.run(
				`INSERT INTO ${table} (${Object.keys(old).join(", ")}) VALUES (${Object.keys(old)
					.map(() => "?")
					.join(", ")})`,
				Object.values(old),
			);
			const replacement = spoke.requestRowPull([{ table, pks: ["replacement", "other"] }]);
			const tombstone = spoke.requestRowPull([{ table, pks: ["old"] }]);
			const [liveReq, deadReq] = requests();
			response(
				liveReq.request_id,
				table,
				[{ ...row, id: "replacement", modified_at: NEW, deleted: 0 }],
				false,
			);
			response(
				liveReq.request_id,
				table,
				[{ ...row, id: "other", name: "other", modified_at: NEW, deleted: 0 }],
				true,
			);
			expect(db.query(`SELECT id FROM ${table} WHERE deleted = 0`).all()).toEqual([{ id: "old" }]);
			response(deadReq.request_id, table, [{ ...old, deleted: 1, modified_at: NEW }], true);
			expect(await replacement).toMatchObject({ failed: 0, applied: 2 });
			expect(await tombstone).toMatchObject({ failed: 0, applied: 1 });
			expect(
				db.query(`SELECT id FROM ${table} WHERE deleted = 0 AND name = 'shared'`).get(),
			).toEqual({ id: "replacement" });
		},
	);
});

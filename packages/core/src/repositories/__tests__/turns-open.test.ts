import type Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Turn } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow } from "../../index";
import {
	computeEffectiveCacheWindowMs,
	FINISHED_TURN_SQL,
	findLatestOkTurnRouteByThread,
	findLatestTurnCacheStateByThread,
	findLatestTurnHostForThread,
	findMaxTurnCreatedAtByThreadAndTask,
	listContextDebugTurnsByThread,
} from "../turns";

// An open turn (2026-12-29-antigravity-external-turns.md R-ET143) is written
// when an external turn starts, with status `open` and zero usage. It counts
// when deciding which host runs the thread (R-ET149) and nowhere else (R-ET150).

const SITE = "site-test";
const ROUTE = "site-a:bedrock:model-a";
let db: Database;

function seed(overrides: Partial<Turn> & { id: string }): void {
	const row: Turn = {
		thread_id: "th1",
		task_id: null,
		dag_root_id: null,
		model_id: "model-a",
		tokens_in: 0,
		tokens_out: 0,
		tokens_cache_write: null,
		tokens_cache_read: null,
		cost_usd: null,
		created_at: "2026-01-01T00:00:00.000Z",
		status: null,
		relay_target: null,
		relay_latency_ms: null,
		context_debug: null,
		cost_breakdown: null,
		route_id: null,
		substituted_from: null,
		host_origin: null,
		modified_at: null,
		...overrides,
	};
	insertRow(db, "turns", row, SITE);
}

beforeEach(() => {
	db = createCoreTestDb({ metrics: true });
});

afterEach(() => {
	db.close();
});

describe("open turns (#1087)", () => {
	it("cache state skips a later open turn", () => {
		seed({ id: "t1", created_at: "2026-01-01T00:00:00.000Z", tokens_cache_read: 40 });
		seed({ id: "t2", created_at: "2026-01-01T00:01:00.000Z", status: "open" });
		expect(findLatestTurnCacheStateByThread(db, "th1")).toEqual({
			created_at: "2026-01-01T00:00:00.000Z",
			tokens_cache_read: 40,
			tokens_cache_write: null,
		});
	});

	it("an open turn between two finished ones neither breaks nor shortens the cache gap", () => {
		seed({ id: "t1", route_id: ROUTE, created_at: "2026-01-01T10:00:00.000Z" });
		seed({ id: "t2", route_id: ROUTE, created_at: "2026-01-01T10:10:00.000Z", status: "open" });
		seed({
			id: "t3",
			route_id: ROUTE,
			created_at: "2026-01-01T10:30:00.000Z",
			status: "ok",
			tokens_cache_read: 5,
		});
		expect(computeEffectiveCacheWindowMs(db, ROUTE, { nowIso: "2026-01-01T12:00:00.000Z" })).toBe(
			30 * 60_000,
		);
	});

	it("route selection ignores an open turn", () => {
		seed({ id: "t1", route_id: ROUTE, status: "ok" });
		seed({
			id: "t2",
			route_id: "site-b:other:model-b",
			created_at: "2026-01-01T00:05:00.000Z",
			status: "open",
		});
		expect(findLatestOkTurnRouteByThread(db, "th1")?.route_id).toBe(ROUTE);
	});

	it("context-debug history leaves out an open turn", () => {
		seed({ id: "t1", context_debug: "{}" });
		seed({ id: "t2", created_at: "2026-01-01T00:05:00.000Z", context_debug: "{}", status: "open" });
		expect(listContextDebugTurnsByThread(db, "th1").map((t) => t.id)).toEqual(["t1"]);
	});

	it("a task's last-turn time ignores an open turn", () => {
		seed({ id: "t1", task_id: "task1", created_at: "2026-01-01T00:00:00.000Z" });
		seed({ id: "t2", task_id: "task1", created_at: "2026-01-01T00:09:00.000Z", status: "open" });
		expect(findMaxTurnCreatedAtByThreadAndTask(db, "th1", "task1")).toEqual({
			last_turn_at: "2026-01-01T00:00:00.000Z",
		});
	});

	it("the host that runs the thread is the host of an open latest turn", () => {
		seed({ id: "t1", host_origin: "site-a", status: "ok" });
		seed({
			id: "t2",
			host_origin: "site-b",
			created_at: "2026-01-01T00:05:00.000Z",
			status: "open",
		});
		expect(findLatestTurnHostForThread(db, "th1")).toBe("site-b");
	});

	it("FINISHED_TURN_SQL keeps legacy NULL, ok, error and aborted rows", () => {
		seed({ id: "n", status: null });
		seed({ id: "o", status: "ok" });
		seed({ id: "e", status: "error" });
		seed({ id: "a", status: "aborted" });
		seed({ id: "x", status: "open" });
		const ids = db
			.query(`SELECT id FROM turns WHERE ${FINISHED_TURN_SQL} ORDER BY id`)
			.all()
			.map((r) => (r as { id: string }).id);
		expect(ids).toEqual(["a", "e", "n", "o"]);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TABLE_REDUCER_MAP } from "@bound/shared";
import { CONSISTENCY_TABLES } from "../../change-log";
import { applyMetricsSchema, recordApiUsage } from "../../metrics-schema";
import { applySchema } from "../../schema";
import { summarizeApiUsage } from "../api-usage";

// #615: api_usage is an append-only synced table, separate from turns.

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

const base = {
	endpoint: "/v1/responses",
	model_id: "m",
	tokens_in: 10,
	tokens_out: 5,
	created_at: "2026-12-12T10:00:00.000Z",
} as const;

describe("api_usage (#615)", () => {
	it("is registered as an append-only synced, consistency-checked table", () => {
		expect(TABLE_REDUCER_MAP.api_usage).toBe("append-only");
		expect(CONSISTENCY_TABLES.at(-1)).toBe("api_usage");
	});

	it("records through the outbox and never touches turns or daily_summary", () => {
		const id = recordApiUsage(
			db,
			{
				...base,
				source: "bms",
				route_id: "site:openai:m",
				cost_usd: 0.1,
				cost_breakdown: {
					input: 0.05,
					output: 0.05,
					cacheRead: 0,
					cacheWrite: 0,
					source: "config",
				},
				status: "ok",
			},
			"site-a",
		);
		const row = db.query("SELECT * FROM api_usage WHERE id = ?").get(id) as Record<string, unknown>;
		expect(row).toMatchObject({
			source: "bms",
			host_origin: "site-a",
			route_id: "site:openai:m",
			tokens_cache_read: null,
			modified_at: base.created_at,
			deleted: 0,
		});
		expect(JSON.parse(row.cost_breakdown as string)).toMatchObject({ source: "config" });
		const counts = db
			.query(
				"SELECT (SELECT COUNT(*) FROM turns) AS turns, (SELECT COUNT(*) FROM daily_summary) AS daily, (SELECT COUNT(*) FROM change_log WHERE table_name = 'api_usage') AS logged",
			)
			.get();
		expect(counts).toEqual({ turns: 0, daily: 0, logged: 1 });
	});

	it("rejects an invalid row under STRICT", () => {
		expect(() =>
			db.run(
				"INSERT INTO api_usage (id, endpoint, source, model_id, tokens_in, tokens_out, status, created_at, modified_at) VALUES ('x', 'e', 's', 'm', 'not-int', 0, 'ok', 't', 't')",
			),
		).toThrow();
	});

	it("summarizes by endpoint, source, and model within the range, excluding deleted rows", () => {
		recordApiUsage(db, { ...base, source: "http", cost_usd: 1, status: "ok" }, "s");
		recordApiUsage(db, { ...base, source: "bms", cost_usd: 2, status: "ok" }, "s");
		recordApiUsage(db, { ...base, source: "bms", cost_usd: null, status: "aborted" }, "s");
		const gone = recordApiUsage(db, { ...base, source: "http", cost_usd: 9, status: "ok" }, "s");
		db.run("UPDATE api_usage SET deleted = 1 WHERE id = ?", [gone]);
		recordApiUsage(
			db,
			{
				...base,
				source: "http",
				cost_usd: 5,
				status: "ok",
				created_at: "2026-12-01T00:00:00.000Z",
			},
			"s",
		);

		const buckets = summarizeApiUsage(db, "2026-12-12T00:00:00.000Z", "2026-12-13T00:00:00.000Z");
		expect(buckets).toEqual([
			{
				endpoint: "/v1/responses",
				source: "bms",
				model_id: "m",
				tokens_in: 20,
				tokens_out: 10,
				cache_read: 0,
				cache_write: 0,
				cost_usd: 2,
				request_count: 2,
				error_count: 1,
			},
			{
				endpoint: "/v1/responses",
				source: "http",
				model_id: "m",
				tokens_in: 10,
				tokens_out: 5,
				cache_read: 0,
				cache_write: 0,
				cost_usd: 1,
				request_count: 1,
				error_count: 0,
			},
		]);
	});
});

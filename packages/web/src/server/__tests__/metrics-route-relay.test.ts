import type { Database } from "bun:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { createMetricsRoutes, type MetricsResponse } from "../routes/metrics";

let db: Database;

beforeEach(() => {
	db = new BunDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

function cycle(
	kind: string,
	latencyMs: number | null,
	opts: { peer?: string; success?: boolean; expired?: boolean; at?: string } = {},
): void {
	db.prepare(
		`INSERT INTO relay_cycles (direction, peer_site_id, kind, delivery_method, latency_ms, expired, success, created_at)
		VALUES ('inbound', ?, ?, 'sync', ?, ?, ?, ?)`,
	).run(
		opts.peer ?? "peer-1",
		kind,
		latencyMs,
		opts.expired ? 1 : 0,
		opts.success === false ? 0 : 1,
		opts.at ?? "2026-05-18T12:00:00Z",
	);
}

async function fetchRelay(): Promise<MetricsResponse["relay"]> {
	const app = createMetricsRoutes(db);
	const res = await app.fetch(
		new Request("http://localhost/?from=2026-05-18T00:00:00Z&to=2026-05-19T00:00:00Z"),
	);
	expect(res.status).toBe(200);
	return ((await res.json()) as MetricsResponse).relay;
}

describe("metrics routes: relay latency (#457)", () => {
	it("excludes stream_chunk/stream_end flushes from the headline avg and p95", async () => {
		cycle("tool_call", 100);
		cycle("tool_call", 300);
		cycle("inference", 8);
		cycle("inference", null); // request-start row, no latency yet
		cycle("stream_chunk", 6000);
		cycle("stream_chunk", 9000);
		cycle("stream_end", 12000);

		const relay = await fetchRelay();

		// Every cycle still counts toward total_cycles / success_rate.
		expect(relay.totals.total_cycles).toBe(7);
		expect(relay.totals.success_rate).toBe(1);
		// Headline averages only non-streaming samples: (100 + 300 + 8) / 3.
		expect(relay.totals.avg_latency_ms).toBeCloseTo(136, 0);
		expect(relay.totals.p95_latency_ms).toBe(300);
	});

	it("reports a zero headline and null p95 when only streaming rows carry latency", async () => {
		cycle("stream_chunk", 5000);
		cycle("stream_end", 7000);
		cycle("inference", null);

		const relay = await fetchRelay();

		expect(relay.totals.total_cycles).toBe(3);
		expect(relay.totals.avg_latency_ms).toBe(0);
		expect(relay.totals.p95_latency_ms).toBeNull();
	});

	it("excludes streaming flushes from per-host latency so the chart matches the headline", async () => {
		cycle("tool_call", 200, { peer: "peer-1" });
		cycle("stream_chunk", 10000, { peer: "peer-1" });
		cycle("stream_end", 10000, { peer: "peer-2", success: false });

		const relay = await fetchRelay();
		const peer1 = relay.byHost.find((h) => h.peer_site_id === "peer-1");
		const peer2 = relay.byHost.find((h) => h.peer_site_id === "peer-2");

		expect(peer1).toMatchObject({
			avg_latency_ms: 200,
			p95_latency_ms: 200,
			success_count: 2,
			failure_count: 0,
		});
		// Counts still reflect every cycle; latency is absent without RPC samples.
		expect(peer2).toMatchObject({
			avg_latency_ms: null,
			p95_latency_ms: null,
			success_count: 0,
			failure_count: 1,
		});
	});

	it("returns a per-kind breakdown with RPC kinds first and streaming kinds flagged", async () => {
		cycle("tool_call", 100);
		cycle("tool_call", 300, { success: false });
		cycle("tool_call", null, { expired: true, success: false });
		cycle("inference", 8);
		cycle("inference", null);
		cycle("stream_chunk", 4000);
		cycle("stream_chunk", 6000);
		cycle("stream_chunk", 8000);
		cycle("stream_end", 9000);
		cycle("route_health", 4, { at: "2026-05-20T00:00:00Z" }); // out of range

		const relay = await fetchRelay();

		expect(relay.byKind).toEqual([
			{
				kind: "tool_call",
				streaming: false,
				cycles: 3,
				samples: 2,
				avg_latency_ms: 200,
				p95_latency_ms: 300,
				failure_count: 2,
				expired_count: 1,
			},
			{
				kind: "inference",
				streaming: false,
				cycles: 2,
				samples: 1,
				avg_latency_ms: 8,
				p95_latency_ms: 8,
				failure_count: 0,
				expired_count: 0,
			},
			{
				kind: "stream_chunk",
				streaming: true,
				cycles: 3,
				samples: 3,
				avg_latency_ms: 6000,
				p95_latency_ms: 8000,
				failure_count: 0,
				expired_count: 0,
			},
			{
				kind: "stream_end",
				streaming: true,
				cycles: 1,
				samples: 1,
				avg_latency_ms: 9000,
				p95_latency_ms: 9000,
				failure_count: 0,
				expired_count: 0,
			},
		]);
	});

	it("returns an empty byKind and zeroed totals for an empty range", async () => {
		const relay = await fetchRelay();
		expect(relay.byKind).toEqual([]);
		expect(relay.totals).toEqual({
			total_cycles: 0,
			success_rate: 0,
			avg_latency_ms: 0,
			p95_latency_ms: null,
			expired_count: 0,
		});
	});
});

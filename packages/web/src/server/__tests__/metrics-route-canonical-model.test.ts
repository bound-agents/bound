import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { createMetricsRoutes, type MetricsResponse } from "../routes/metrics";

// #460: relayed turns record the logical model name in `turns.model_id` while
// local turns record the backend id; both carry the full RouteId. Metrics must
// key per-model aggregates on the route's backend id so the two merge.

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

let seq = 0;
function seed(opts: {
	modelId: string;
	routeId: string | null;
	tokensIn?: number;
	tokensOut?: number;
	cost?: number;
	substitutedFrom?: string | null;
	createdAt?: string;
}): void {
	seq += 1;
	db.prepare(
		`INSERT INTO turns (id, thread_id, created_at, model_id, tokens_in, tokens_out,
			cost_usd, status, route_id, substituted_from)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)`,
	).run(
		`turn-${seq}`,
		"thread-1",
		opts.createdAt ?? "2026-05-18T12:00:00Z",
		opts.modelId,
		opts.tokensIn ?? 100,
		opts.tokensOut ?? 50,
		opts.cost ?? 0.01,
		opts.routeId,
		opts.substitutedFrom ?? null,
	);
}

async function fetchMetrics(): Promise<MetricsResponse> {
	const app = createMetricsRoutes(db);
	const res = await app.fetch(
		new Request("http://localhost/?from=2026-05-18T00:00:00Z&to=2026-05-19T00:00:00Z"),
	);
	expect(res.status).toBe(200);
	return (await res.json()) as MetricsResponse;
}

const OPUS_BACKEND = "bedrock-main-anthropic.claude-opus-5-5";
const OPUS_ROUTE = `siteA:bedrock-main:${OPUS_BACKEND}`;

describe("metrics canonical model id from route_id (#460)", () => {
	it("merges a local and a relayed turn on the same route into one bucket", async () => {
		seed({ modelId: OPUS_BACKEND, routeId: OPUS_ROUTE, tokensIn: 100, cost: 0.01 });
		seed({ modelId: "claude-opus-5-5", routeId: OPUS_ROUTE, tokensIn: 200, cost: 0.02 });

		const json = await fetchMetrics();
		expect(json.tokens.byModel).toHaveLength(1);
		expect(json.tokens.byModel[0]).toMatchObject({
			model_id: OPUS_BACKEND,
			tokens_in: 300,
			turn_count: 2,
		});
		expect(json.tokens.byModel[0]?.cost_usd).toBeCloseTo(0.03);

		expect(json.tokens.costByModelTimeline).toHaveLength(1);
		expect(json.tokens.costByModelTimeline[0]).toMatchObject({
			model_id: OPUS_BACKEND,
			tokens_in: 300,
		});
		expect(json.tokens.costByModelTimeline[0]?.cost_usd).toBeCloseTo(0.03);
	});

	it("reports the backend id for a relayed turn to a remote-only provider", async () => {
		seed({ modelId: "glm-5-4", routeId: "siteB:opencode-go:opencode-go-glm-5.4" });

		const json = await fetchMetrics();
		expect(json.tokens.byModel.map((r) => r.model_id)).toEqual(["opencode-go-glm-5.4"]);
		expect(json.tokens.costByModelTimeline.map((r) => r.model_id)).toEqual(["opencode-go-glm-5.4"]);
	});

	it("keeps backend ids that contain colons intact", async () => {
		seed({ modelId: "qwen3-32b", routeId: "siteA:ollama:qwen3:32b" });

		const json = await fetchMetrics();
		expect(json.tokens.byModel.map((r) => r.model_id)).toEqual(["qwen3:32b"]);
	});

	it("falls back to turns.model_id for NULL or malformed route_id", async () => {
		seed({ modelId: "legacy-null", routeId: null, tokensIn: 400 });
		seed({ modelId: "no-separators", routeId: "garbage", tokensIn: 300 });
		seed({ modelId: "empty-site", routeId: ":prov:backend", tokensIn: 200 });
		seed({ modelId: "empty-provider", routeId: "site::backend", tokensIn: 150 });
		seed({ modelId: "empty-backend", routeId: "site:prov:", tokensIn: 100 });
		seed({ modelId: "one-separator", routeId: "site:prov", tokensIn: 50 });

		const json = await fetchMetrics();
		expect(json.tokens.byModel.map((r) => r.model_id)).toEqual([
			"legacy-null",
			"no-separators",
			"empty-site",
			"empty-provider",
			"empty-backend",
			"one-separator",
		]);
	});

	it("merges relayed and local served turns in fallback attribution", async () => {
		// Requested gpt-6-sol, served by opus — once locally, once over relay.
		seed({
			modelId: OPUS_BACKEND,
			routeId: OPUS_ROUTE,
			substitutedFrom: "gpt-6-sol",
			tokensIn: 100,
			tokensOut: 0,
		});
		seed({
			modelId: "claude-opus-5-5",
			routeId: OPUS_ROUTE,
			substitutedFrom: "gpt-6-sol",
			tokensIn: 200,
			tokensOut: 0,
		});
		// No-op stamp on a relayed turn: requested === served logical. Not a fallback.
		seed({
			modelId: "claude-opus-5-5",
			routeId: OPUS_ROUTE,
			substitutedFrom: "claude-opus-5-5",
			tokensIn: 1000,
			tokensOut: 0,
		});

		const json = await fetchMetrics();
		const fa = json.tokens.fallbackAttribution;
		expect(fa.byRequestedModel).toHaveLength(1);
		expect(fa.byRequestedModel[0]).toMatchObject({
			requested_model: "gpt-6-sol",
			model_id: OPUS_BACKEND,
			turn_count: 2,
			tokens: 300,
		});
		expect(fa.substituted_turns).toBe(2);
		expect(fa.substituted_tokens).toBe(300);

		expect(json.tokens.byModel).toHaveLength(1);
		expect(json.tokens.byModel[0]).toMatchObject({
			model_id: OPUS_BACKEND,
			turn_count: 3,
			substituted_turns: 2,
			substituted_tokens: 300,
		});
	});
});

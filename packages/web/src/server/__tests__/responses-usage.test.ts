import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, recordApiUsage } from "@bound/core";
import type { BackendCapabilities, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { createInternalResponsesApp, startInternalResponsesServer } from "../internal-responses";
import { createMetricsRoutes } from "../routes/metrics";
import { createResponsesRoutes, withUsageRecording } from "../routes/responses";

// #615: POST /v1/responses records usage and cost in api_usage (never turns),
// tagged http or bms, and /api/metrics surfaces it as its own line item.

const SITE_ID = "site-usage";

function chunkStream(chunks: StreamChunk[]): AsyncIterable<StreamChunk> {
	return {
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				next: () =>
					Promise.resolve(
						i < chunks.length
							? { value: chunks[i++] as StreamChunk, done: false }
							: { value: undefined as unknown as StreamChunk, done: true },
					),
			};
		},
	};
}

function failingStream(err: Error): AsyncIterable<StreamChunk> {
	return {
		[Symbol.asyncIterator]() {
			return { next: () => Promise.reject(err) };
		},
	};
}

const DONE: StreamChunk = {
	type: "done",
	usage: {
		input_tokens: 1_000,
		output_tokens: 500,
		cache_write_tokens: 0,
		cache_read_tokens: 200,
		estimated: false,
	},
	finish_reason: "stop",
} as StreamChunk;

const CAPS: BackendCapabilities = {
	streaming: true,
	tool_use: true,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
	max_context: 128_000,
};

function routerWith(modelId: string, chat: () => AsyncIterable<StreamChunk>): ModelRouter {
	const backend: LLMBackend = { chat } as unknown as LLMBackend;
	const router = new ModelRouter(new Map(), modelId);
	router.addDynamicBackend(modelId, backend, CAPS);
	return router;
}

const PRICING = [
	{
		id: "m",
		price_per_m_input: 3,
		price_per_m_output: 15,
		price_per_m_cache_read: 0.3,
		price_per_m_cache_write: 3.75,
	},
];

type UsageRow = {
	endpoint: string;
	source: string;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read: number | null;
	cost_usd: number | null;
	cost_breakdown: string | null;
	status: string;
	host_origin: string | null;
};

let db: Database;
const bus = new TypedEventEmitter();

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});
afterEach(() => db.close());

const usageRows = () => db.query("SELECT * FROM api_usage ORDER BY created_at").all() as UsageRow[];
const turnCount = () => (db.query("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;

async function post(
	app: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
	body: Record<string, unknown>,
	path = "/",
) {
	return app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("POST /v1/responses usage recording (#615)", () => {
	it("records a non-streaming call in api_usage with its config-priced cost, not in turns", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", () => chunkStream([{ type: "text", content: "hi" }, DONE])),
			bus,
			SITE_ID,
			undefined,
			undefined,
			undefined,
			{ backends: PRICING },
		);
		const res = await post(app, { model: "m", input: "hello" });
		expect(res.status).toBe(200);
		const rows = usageRows();
		expect(rows).toHaveLength(1);
		const row = rows[0] as UsageRow;
		expect(row).toMatchObject({
			endpoint: "/v1/responses",
			source: "http",
			model_id: "m",
			tokens_in: 1_000,
			tokens_out: 500,
			tokens_cache_read: 200,
			status: "ok",
			host_origin: SITE_ID,
		});
		// 1000*3 + 500*15 + 200*0.3 per million.
		expect(row.cost_usd).toBeCloseTo(0.01056, 8);
		expect(JSON.parse(row.cost_breakdown ?? "{}")).toMatchObject({ source: "config" });
		expect(turnCount()).toBe(0);
		// The row replicates through the outbox.
		const logged = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'api_usage'")
			.get() as { n: number };
		expect(logged.n).toBe(1);
	});

	it("records a streaming call once the stream completes", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", () => chunkStream([{ type: "text", content: "hi" }, DONE])),
			bus,
			SITE_ID,
			undefined,
			undefined,
			undefined,
			{ source: "bms", backends: () => PRICING },
		);
		const res = await post(app, { model: "m", input: "hello", stream: true });
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("response.completed");
		const rows = usageRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ source: "bms", status: "ok", tokens_in: 1_000 });
		expect(rows[0]?.cost_usd).toBeCloseTo(0.01056, 8);
	});

	it("records a failed call as status error with zero tokens and unknown cost", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", () => failingStream(new Error("prompt is too long"))),
			bus,
			SITE_ID,
		);
		const res = await post(app, { model: "m", input: "hello" });
		expect(res.status).toBe(400);
		const rows = usageRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ status: "error", tokens_in: 0, tokens_out: 0, cost_usd: null });
	});

	it("records unknown cost (null, not $0) when no pricing layer knows the model", async () => {
		const app = createResponsesRoutes(
			db,
			routerWith("m", () => chunkStream([DONE])),
			bus,
			SITE_ID,
		);
		await post(app, { model: "m", input: "hello" });
		expect(usageRows()[0]?.cost_usd).toBeNull();
	});

	it("keeps serving when api_usage cannot be written", async () => {
		const bare = new Database(":memory:");
		applySchema(bare);
		try {
			const app = createResponsesRoutes(
				bare,
				routerWith("m", () => chunkStream([{ type: "text", content: "hi" }, DONE])),
				bus,
				SITE_ID,
			);
			const res = await post(app, { model: "m", input: "hello" });
			expect(res.status).toBe(200);
		} finally {
			bare.close();
		}
	});
});

describe("withUsageRecording (#615)", () => {
	it("reports aborted when the consumer stops reading before done", async () => {
		const ends: string[] = [];
		const stream = withUsageRecording(
			chunkStream([{ type: "text", content: "a" }, { type: "text", content: "b" }, DONE]),
			undefined,
			(end) => ends.push(end.status),
		);
		for await (const chunk of stream) {
			if (chunk.type === "text") break;
		}
		expect(ends).toEqual(["aborted"]);
	});

	it("reports aborted, not error, when a cancelled request throws", async () => {
		const controller = new AbortController();
		controller.abort();
		const ends: string[] = [];
		const stream = withUsageRecording(
			failingStream(new Error("aborted")),
			controller.signal,
			(end) => ends.push(end.status),
		);
		await expect(
			(async () => {
				for await (const _ of stream) {
					// drain
				}
			})(),
		).rejects.toThrow("aborted");
		expect(ends).toEqual(["aborted"]);
	});

	it("survives a throwing recorder", async () => {
		const stream = withUsageRecording(chunkStream([DONE]), undefined, () => {
			throw new Error("db gone");
		});
		const seen: string[] = [];
		for await (const chunk of stream) seen.push(chunk.type);
		expect(seen).toEqual(["done"]);
	});
});

describe("internal http://bound listener (#615)", () => {
	it("rejects cross-origin browser requests and still accepts the guest Host", async () => {
		const server = startInternalResponsesServer(db, bus, {
			modelRouter: routerWith("m", () => chunkStream([{ type: "text", content: "hi" }, DONE])),
			siteId: SITE_ID,
			port: 0,
		});
		const base = `http://${server.host}:${server.port}`;
		const send = (headers: Record<string, string>) =>
			fetch(`${base}/v1/responses`, {
				method: "POST",
				headers: { "content-type": "text/plain", ...headers },
				body: JSON.stringify({ model: "m", input: "hello" }),
			});
		try {
			expect((await send({ origin: "https://foreign.example" })).status).toBe(403);
			expect((await send({ origin: "null" })).status).toBe(403);
			const models = await fetch(`${base}/v1/models`, {
				headers: { "sec-fetch-site": "same-site" },
			});
			expect(models.status).toBe(403);
			expect(usageRows()).toHaveLength(0);
			const guest = await send({ host: "bound" });
			expect(guest.status).toBe(200);
			await guest.json();
			expect(usageRows()[0]?.source).toBe("bms");
		} finally {
			server.stop();
		}
	});

	it("serves only /v1/responses and /v1/models, tagging usage as bms", async () => {
		const app = createInternalResponsesApp(db, bus, {
			modelRouter: routerWith("m", () => chunkStream([{ type: "text", content: "hi" }, DONE])),
			siteId: SITE_ID,
			backends: () => PRICING,
		});
		const res = await post(app, { model: "m", input: "hello" }, "/v1/responses");
		expect(res.status).toBe(200);
		expect(usageRows()[0]?.source).toBe("bms");

		const models = await app.request("/v1/models");
		expect(await models.json()).toEqual({
			object: "list",
			data: [{ id: "m", object: "model", owned_by: "bound" }],
		});

		for (const path of ["/api/threads", "/api/metrics?from=x", "/ws", "/"]) {
			expect((await app.request(path)).status).toBe(404);
		}
		expect((await post(app, {}, "/api/inference")).status).toBe(404);
	});
});

describe("/api/metrics apiUsage line item (#615)", () => {
	it("sums api_usage separately from turn totals", async () => {
		const at = new Date(Date.now() - 60_000).toISOString();
		const base = {
			endpoint: "/v1/responses",
			model_id: "m",
			tokens_in: 100,
			tokens_out: 50,
			tokens_cache_read: 10,
			tokens_cache_write: 0,
			created_at: at,
		} as const;
		recordApiUsage(db, { ...base, source: "http", cost_usd: 0.25, status: "ok" }, SITE_ID);
		recordApiUsage(db, { ...base, source: "bms", cost_usd: 0.5, status: "ok" }, SITE_ID);
		recordApiUsage(db, { ...base, source: "bms", cost_usd: null, status: "error" }, SITE_ID);

		const app = createMetricsRoutes(db);
		const from = new Date(Date.now() - 3_600_000).toISOString();
		const to = new Date().toISOString();
		const res = await app.request(`/?from=${from}&to=${to}`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			tokens: { totals: { turn_count: number; cost_usd: number } };
			apiUsage: {
				byEndpoint: Array<{ source: string; request_count: number; cost_usd: number }>;
				totals: { request_count: number; error_count: number; cost_usd: number; tokens_in: number };
			};
		};
		expect(body.tokens.totals.turn_count).toBe(0);
		expect(body.tokens.totals.cost_usd).toBe(0);
		expect(body.apiUsage.totals).toMatchObject({
			request_count: 3,
			error_count: 1,
			tokens_in: 300,
		});
		expect(body.apiUsage.totals.cost_usd).toBeCloseTo(0.75, 10);
		expect(body.apiUsage.byEndpoint.map((b) => [b.source, b.request_count])).toEqual([
			["bms", 2],
			["http", 1],
		]);
	});
});

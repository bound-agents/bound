import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type AppContext, applySchema } from "@bound/core";
import type { StreamChunk } from "@bound/llm";
import { modelBackendsSchema, TypedEventEmitter } from "@bound/shared";
import { initInference } from "../inference";

for (const enabled of [undefined, false, true]) {
	test(`initInference wires refusal_capture=${enabled} to the real driver and VFS store`, async () => {
		const db = new Database(":memory:");
		applySchema(db);
		const requests: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				if (request.method === "GET") return Response.json({ data: [] });
				requests.push(await request.text());
				return new Response(
					'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		const cleanups: Array<() => Promise<void>> = [];
		try {
			const modelBackends = modelBackendsSchema.parse({
				backends: [
					{
						id: "local",
						provider: "openai-compatible",
						model: "m",
						api_key: "test-key",
						base_url: `http://127.0.0.1:${server.port}/v1`,
						context_window: 8192,
						price_per_m_input: 0,
						price_per_m_output: 0,
					},
				],
				default: "local",
				models_dev: { enabled: false },
				...(enabled === undefined ? {} : { refusal_capture: { enabled } }),
			});
			const ctx = {
				db,
				siteId: "startup-test",
				hostName: "test",
				eventBus: new TypedEventEmitter(),
				config: { modelBackends },
				optionalConfig: {},
				logger: { info() {}, warn() {}, debug() {}, error() {} },
			} as unknown as AppContext;
			const result = await initInference(
				ctx,
				{},
				{ registerCleanup: (stop) => cleanups.push(stop) },
			);
			expect(cleanups).toHaveLength(1);
			const chunks: StreamChunk[] = [];
			for await (const chunk of result
				.modelRouter!.getBackend("local")
				.chat({ messages: [{ role: "user", content: "hello" }] }))
				chunks.push(chunk);
			expect(chunks.at(-1)).toMatchObject({ finish_reason: "content-filter" });
			expect(requests).toHaveLength(1);
			const rows = db
				.query("SELECT content FROM files WHERE path LIKE '%.body' AND deleted=0")
				.all() as Array<{ content: string }>;
			expect(rows.map((r) => r.content)).toEqual(enabled ? requests : []);
			expect(db.query("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
		} finally {
			for (const stop of cleanups) await stop();
			await server.stop(true);
			db.close();
		}
	});
}

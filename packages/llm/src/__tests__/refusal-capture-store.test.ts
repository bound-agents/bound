import { expect, test } from "bun:test";
import { RefusalCaptureRecorder, tapRequestBodies, withRefusalCapture } from "../refusal-capture";
import type { LLMBackend, StreamChunk } from "../types";

function backend(body: Uint8Array): LLMBackend {
	const send = tapRequestBodies(async () => new Response("ok"));
	return {
		capabilities: () => ({}) as never,
		async *chat() {
			await send("https://example.test", { method: "POST", body });
			yield { type: "done", finish_reason: "content-filter" } as StreamChunk;
		},
	};
}
const route = { provider: "test", model: "m", backendId: "b", routeId: null };

test("writes exact bytes and separate metadata through the injected store", async () => {
	const saved: Array<{ stem: string; body: Uint8Array; metadata: string }> = [];
	const recorder = new RefusalCaptureRecorder({
		store: {
			write: async (stem: string, body: Uint8Array, metadata: string) => {
				saved.push({ stem, body, metadata });
			},
			list: async () => [],
			remove: async () => {},
		},
		retentionMs: 1000,
		maxFiles: 10,
		clock: () => 123,
	});
	const body = new Uint8Array([0, 255, 128, 65]);
	for await (const _chunk of withRefusalCapture(backend(body), recorder, route).chat({
		messages: [],
	})) {
	}
	expect(saved).toHaveLength(1);
	expect(saved[0]?.body).toEqual(body);
	expect(JSON.parse(saved[0]!.metadata)).toMatchObject({
		captured_at: new Date(123).toISOString(),
		body_bytes: 4,
		provider: "test",
	});
});

test("capture storage errors cannot disclose the body or mask the original outcome even if logging throws", async () => {
	const warnings: unknown[] = [];
	const recorder = new RefusalCaptureRecorder({
		store: {
			write: async () => {
				throw new Error("SECRET-BODY");
			},
			list: async () => [],
			remove: async () => {},
		},
		retentionMs: 1000,
		maxFiles: 10,
		logger: {
			warn: (...args: unknown[]) => {
				warnings.push(args);
				throw new Error("logger unavailable");
			},
		},
	});
	const chunks: StreamChunk[] = [];
	let error: unknown;
	try {
		for await (const chunk of withRefusalCapture(
			backend(new TextEncoder().encode("SECRET-BODY")),
			recorder,
			route,
		).chat({ messages: [] }))
			chunks.push(chunk);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeUndefined();
	expect(chunks.at(-1)).toMatchObject({ type: "done", finish_reason: "content-filter" });
	expect(JSON.stringify(warnings)).not.toContain("SECRET-BODY");
});

test("a failed request-body clone neither replaces the refusal nor saves the preceding request", async () => {
	const request = new Request("https://example.test", { method: "POST", body: "used" });
	await request.text();
	const saved: string[] = [];
	const recorder = new RefusalCaptureRecorder({
		store: {
			write: async (_stem, body) => {
				saved.push(new TextDecoder().decode(body));
			},
			list: async () => [],
			remove: async () => {},
		},
		retentionMs: 1000,
		maxFiles: 10,
	});
	const send = tapRequestBodies(async () => new Response("ok"));
	const driver: LLMBackend = {
		capabilities: () => ({}) as never,
		async *chat() {
			await send("https://example.test", { method: "POST", body: "prior-attempt" });
			await send(request);
			yield { type: "done", finish_reason: "content-filter" } as StreamChunk;
		},
	};
	const chunks: StreamChunk[] = [];
	let error: unknown;
	try {
		for await (const chunk of withRefusalCapture(driver, recorder, route).chat({ messages: [] }))
			chunks.push(chunk);
	} catch (caught) {
		error = caught;
	}
	expect(error).toBeUndefined();
	expect(chunks.at(-1)).toMatchObject({ finish_reason: "content-filter" });
	expect(saved).toEqual([]);
});

test("oversized captures are skipped whole with content-free warnings", async () => {
	const saved: unknown[] = [];
	const warnings: unknown[] = [];
	const recorder = new RefusalCaptureRecorder({
		store: {
			write: async (...args) => {
				saved.push(args);
			},
			list: async () => [],
			remove: async () => {},
		},
		retentionMs: 1000,
		maxFiles: 2,
		logger: {
			warn: (...args) => {
				warnings.push(args);
			},
		},
	});
	const body = new TextEncoder().encode("PRIVATE-BODY".repeat(100_000));
	const chunks: StreamChunk[] = [];
	for await (const chunk of withRefusalCapture(backend(body), recorder, route).chat({
		messages: [],
	}))
		chunks.push(chunk);
	expect(saved).toHaveLength(0);
	expect(warnings).toHaveLength(1);
	expect(JSON.stringify(warnings)).not.toContain("PRIVATE-BODY");
	expect(chunks.at(-1)).toMatchObject({ finish_reason: "content-filter" });
});

test("future-dated names cannot evict current captures", async () => {
	const names = ["9999999999999-future.body", "0000000001000-current.body"];
	const removed: string[] = [];
	const recorder = new RefusalCaptureRecorder({
		store: {
			write: async () => {},
			list: async () => names,
			remove: async (files) => {
				removed.push(...files);
			},
		},
		retentionMs: 1000,
		maxFiles: 1,
		clock: () => 1000,
	});
	await recorder.prune();
	expect(removed).toEqual(["9999999999999-future.body"]);
});

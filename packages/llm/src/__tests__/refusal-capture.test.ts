import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { createCopilotFetch } from "../drivers/github-copilot/fetch-wrapper";
import { createSigV4Fetch } from "../drivers/sigv4-fetch";
import { createLoggingFetch } from "../fetch-logger";
import { LLMRefusalError } from "../model-declined";
import { createModelRouter } from "../model-router";
import {
	RefusalCaptureRecorder as StoreRecorder,
	tapRequestBodies,
	withRefusalCapture,
} from "../refusal-capture";

// Disk is a test fixture only. Production captures use the normal VFS file store.
class RefusalCaptureRecorder extends StoreRecorder {
	constructor(options: {
		dir: string;
		retentionMs: number;
		maxFiles: number;
		clock?: () => number;
		logger?: Pick<Logger, "warn">;
	}) {
		super({
			...options,
			store: {
				async write(stem, body, metadata) {
					mkdirSync(options.dir, { recursive: true, mode: 0o700 });
					writeFileSync(join(options.dir, `${stem}.body`), body, { mode: 0o600, flag: "wx" });
					writeFileSync(join(options.dir, `${stem}.json`), metadata, { mode: 0o600, flag: "wx" });
				},
				async list() {
					try {
						return readdirSync(options.dir);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
						throw error;
					}
				},
				async remove(names) {
					for (const name of names) rmSync(join(options.dir, name), { force: true });
				},
			},
		});
	}
}

import type { BackendCapabilities, ChatParams, LLMBackend, StreamChunk } from "../types";

const caps: BackendCapabilities = {
	streaming: true,
	tool_use: false,
	system_prompt: true,
	prompt_caching: false,
	vision: false,
	extended_thinking: false,
};

const usage = {
	input_tokens: 1,
	output_tokens: 1,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
} as unknown as Extract<StreamChunk, { type: "done" }>["usage"];

type Outcome = "refusal" | "content-filter" | "stop" | "throw-refusal";

/** A fake driver: sends `body` through the tapped fetch, then ends with `outcome`. */
function fakeBackend(body: string | Uint8Array, outcome: Outcome, seen: string[] = []): LLMBackend {
	const tapped = tapRequestBodies(async (_input, init) => {
		seen.push(String(init?.headers ? JSON.stringify(init.headers) : ""));
		return new Response("ok");
	});
	return chainBackend(
		() =>
			tapped("https://example.test/v1/messages", {
				method: "POST",
				headers: { authorization: "Bearer secret-token" },
				body,
			}),
		outcome,
	);
}

/** A fake driver whose request goes through `send` (a real wrapper chain), then ends with `outcome`. */
function chainBackend(send: () => Promise<Response>, outcome: Outcome): LLMBackend {
	return {
		capabilities: () => caps,
		async *chat(_params: ChatParams): AsyncIterable<StreamChunk> {
			await send();
			yield { type: "text", content: "x" } as StreamChunk;
			if (outcome === "throw-refusal") {
				throw new LLMRefusalError("refused", "test", {
					kind: "model-declined",
					vendor: "google",
					category: "SAFETY",
					raw_reason: "safety",
					substitutable: true,
				});
			}
			yield {
				type: "done",
				usage,
				finish_reason: outcome === "stop" ? "stop" : "content-filter",
				...(outcome === "refusal" && {
					declined: {
						kind: "model-declined",
						vendor: "anthropic",
						category: "cyber",
						raw_reason: "refusal",
						substitutable: true,
					},
				}),
			} as StreamChunk;
		},
	};
}

const route = { provider: "anthropic", model: "m", backendId: "b1", routeId: "site:anthropic:b1" };

async function drain(it: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
	const out: StreamChunk[] = [];
	for await (const chunk of it) out.push(chunk);
	return out;
}

let dir: string;
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "refusal-capture-"));
	dir = join(root, "captures");
});
afterEach(() => cleanupTmpDirSync(root));

function bodies(): string[] {
	try {
		return readdirSync(dir)
			.filter((f) => f.endsWith(".body"))
			.sort();
	} catch {
		return [];
	}
}
describe("withRefusalCapture", () => {
	it("saves the refused request body byte-for-byte with separate metadata", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const body = '{"model":"m","messages":[{"role":"user","content":"héllo \\u0000"}]}';
		const chunks = await drain(
			withRefusalCapture(fakeBackend(body, "refusal"), recorder, route).chat({ messages: [] }),
		);
		expect(chunks.at(-1)).toMatchObject({ type: "done", declined: { raw_reason: "refusal" } });
		const [file] = bodies();
		expect(file).toBeDefined();
		expect(readFileSync(join(dir, file as string)).equals(Buffer.from(body))).toBe(true);
		const meta = JSON.parse(
			readFileSync(join(dir, (file as string).replace(".body", ".json")), "utf8"),
		);
		expect(meta).toMatchObject({
			provider: "anthropic",
			model: "m",
			backend_id: "b1",
			route_id: "site:anthropic:b1",
			reason: "refusal",
			body_bytes: Buffer.byteLength(body),
		});
		expect(typeof meta.attempt_id).toBe("string");
		expect(JSON.stringify(meta)).not.toContain("secret-token");
		expect(readFileSync(join(dir, file as string), "utf8")).not.toContain("secret-token");
		if (process.platform !== "win32") {
			expect(statSync(join(dir, file as string)).mode & 0o777).toBe(0o600);
			expect(statSync(dir).mode & 0o777).toBe(0o700);
		}
	});

	it("saves binary bodies unchanged and covers content-filter and thrown refusals", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const binary = new Uint8Array([0, 255, 1, 128]);
		await drain(
			withRefusalCapture(fakeBackend(binary, "content-filter"), recorder, route).chat({
				messages: [],
			}),
		);
		const thrown = await drain(
			withRefusalCapture(fakeBackend("thrown", "throw-refusal"), recorder, route).chat({
				messages: [],
			}),
		).catch((e: unknown) => e);
		expect(thrown).toBeInstanceOf(LLMRefusalError);
		const saved = bodies().map((f) => readFileSync(join(dir, f)));
		expect(saved.some((b) => b.equals(Buffer.from(binary)))).toBe(true);
		expect(saved.some((b) => b.toString() === "thrown")).toBe(true);
	});

	it("saves nothing for a non-refusal outcome", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		await drain(
			withRefusalCapture(fakeBackend("ok-body", "stop"), recorder, route).chat({ messages: [] }),
		);
		expect(bodies()).toEqual([]);
	});

	it("keeps only the refused attempt's body when a fallback backend then succeeds", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const refused = withRefusalCapture(fakeBackend("refused-body", "refusal"), recorder, route);
		const fallback = withRefusalCapture(fakeBackend("fallback-body", "stop"), recorder, {
			...route,
			backendId: "b2",
		});
		// A router fallback walk: the refused stream ends, then the next route runs.
		await drain(refused.chat({ messages: [] }));
		await drain(fallback.chat({ messages: [] }));
		const files = bodies();
		expect(files).toHaveLength(1);
		expect(readFileSync(join(dir, files[0] as string), "utf8")).toBe("refused-body");
	});

	it("does not mix bodies across concurrent attempts", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		await Promise.all([
			drain(
				withRefusalCapture(fakeBackend("A", "refusal"), recorder, route).chat({ messages: [] }),
			),
			drain(withRefusalCapture(fakeBackend("B", "stop"), recorder, route).chat({ messages: [] })),
			drain(
				withRefusalCapture(fakeBackend("C", "refusal"), recorder, route).chat({ messages: [] }),
			),
		]);
		const saved = bodies().map((f) => readFileSync(join(dir, f), "utf8"));
		expect(saved.sort()).toEqual(["A", "C"]);
	});

	it("preserves the original refusal outcome when the capture write fails", async () => {
		// The capture dir path is an existing regular file, so mkdir fails.
		writeFileSync(dir, "not a directory");
		const warnings: string[] = [];
		const recorder = new RefusalCaptureRecorder({
			dir,
			retentionMs: 60_000,
			maxFiles: 10,
			logger: { warn: (message: string) => warnings.push(message) } as never,
		});
		const chunks = await drain(
			withRefusalCapture(fakeBackend("body", "refusal"), recorder, route).chat({ messages: [] }),
		);
		expect(chunks.at(-1)).toMatchObject({ type: "done", declined: { raw_reason: "refusal" } });
		expect(warnings).toEqual(["[llm] refusal capture failed"]);

		const thrown = await drain(
			withRefusalCapture(fakeBackend("body", "throw-refusal"), recorder, route).chat({
				messages: [],
			}),
		).catch((e: unknown) => e);
		expect(thrown).toBeInstanceOf(LLMRefusalError);
	});

	it("forwards other backend members unchanged", () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const backend = fakeBackend("x", "stop");
		expect(withRefusalCapture(backend, recorder, route).capabilities()).toBe(caps);
	});
});

describe("RefusalCaptureRecorder.prune", () => {
	it("deletes captures past retention and beyond the file cap", async () => {
		let now = 1_000_000;
		const recorder = new RefusalCaptureRecorder({
			dir,
			retentionMs: 10_000,
			maxFiles: 2,
			clock: () => now,
		});
		const meta = {
			attempt_id: "",
			provider: "p",
			model: "m",
			backend_id: "b",
			route_id: null,
			reason: "refusal",
		};
		await recorder.capture(new TextEncoder().encode("old"), { ...meta, attempt_id: "a1" });
		now += 20_000;
		await recorder.capture(new TextEncoder().encode("one"), { ...meta, attempt_id: "a2" });
		now += 1;
		await recorder.capture(new TextEncoder().encode("two"), { ...meta, attempt_id: "a3" });
		now += 1;
		await recorder.capture(new TextEncoder().encode("three"), { ...meta, attempt_id: "a4" });
		const saved = bodies().map((f) => readFileSync(join(dir, f), "utf8"));
		expect(saved).toEqual(["two", "three"]);
		expect(readdirSync(dir).filter((f) => f.endsWith(".json"))).toHaveLength(2);
	});

	it("is a no-op when the directory does not exist", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 1, maxFiles: 1 });
		await recorder.prune();
		expect(bodies()).toEqual([]);
	});
});

describe("tapRequestBodies", () => {
	it("forwards the call unchanged outside a capture scope", async () => {
		let calls = 0;
		const tapped = tapRequestBodies(async () => {
			calls++;
			return new Response("ok");
		});
		const res = await tapped("https://example.test", { method: "POST", body: "x" });
		expect(await res.text()).toBe("ok");
		expect(calls).toBe(1);
	});

	it("records the body of a Request passed without init", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		let forwarded = "";
		const tapped = tapRequestBodies(async (input) => {
			forwarded = await (input as Request).text();
			return new Response("ok");
		});
		const backend = chainBackend(
			() => tapped(new Request("https://example.test", { method: "POST", body: "req-body" })),
			"refusal",
		);
		await drain(withRefusalCapture(backend, recorder, route).chat({ messages: [] }));
		expect(forwarded).toBe("req-body");
		expect(bodies().map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(["req-body"]);
	});
});

function silentLogger(): Logger {
	const noop = () => {};
	return { debug: noop, info: noop, warn: noop, error: noop, isLevelEnabled: () => true };
}

/**
 * Real wrapper chains: the SigV4 and Copilot wrappers build a `Request` and
 * call the logging fetch with that `Request` alone (no `init`).
 */
describe("refusal capture through driver fetch wrappers", () => {
	const originalFetch = globalThis.fetch;
	let wire: { body: string; authorization: string | null }[];
	beforeEach(() => {
		wire = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			wire.push({
				body: await request.text(),
				authorization: request.headers.get("authorization"),
			});
			return new Response("ok");
		}) as typeof fetch;
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	const body = '{"model":"claude-opus","messages":[{"role":"user","content":"h\u00e9llo"}]}';

	it("captures the refused body through createCopilotFetch over the logging fetch", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const copilotFetch = createCopilotFetch({
			getAccessToken: async () => "ghu_secret-token",
			getRequestContext: () => ({ initiator: "user", hasImages: false }),
			baseFetch: createLoggingFetch(silentLogger(), "github-copilot"),
		});
		const backend = chainBackend(
			() =>
				copilotFetch("https://api.example.test/v1/messages", {
					method: "POST",
					headers: { "x-api-key": "placeholder" },
					body,
				}),
			"content-filter",
		);
		await drain(withRefusalCapture(backend, recorder, route).chat({ messages: [] }));
		// The original request still reaches the network intact.
		expect(wire).toEqual([{ body, authorization: "Bearer ghu_secret-token" }]);
		const [file] = bodies();
		expect(file).toBeDefined();
		const saved = readFileSync(join(dir, file as string));
		expect(saved.equals(Buffer.from(body))).toBe(true);
		const meta = readFileSync(join(dir, (file as string).replace(".body", ".json")), "utf8");
		expect(meta).not.toContain("ghu_secret-token");
	});

	it("captures the refused body through createSigV4Fetch over the logging fetch", async () => {
		const recorder = new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 });
		const sigv4Fetch = createSigV4Fetch({
			credentials: async () => ({ accessKeyId: "AKIDTEST", secretAccessKey: "secret-key" }),
			service: "bedrock",
			region: "us-east-1",
			baseFetch: createLoggingFetch(silentLogger(), "bedrock-mantle"),
		});
		const backend = chainBackend(
			() =>
				sigv4Fetch("https://bedrock-mantle.us-east-1.api.aws/v1/responses", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body,
				}),
			"refusal",
		);
		await drain(withRefusalCapture(backend, recorder, route).chat({ messages: [] }));
		expect(wire).toHaveLength(1);
		expect(wire[0]?.body).toBe(body);
		expect(wire[0]?.authorization).toContain("AWS4-HMAC-SHA256");
		const saved = bodies().map((f) => readFileSync(join(dir, f)));
		expect(saved).toHaveLength(1);
		expect(saved[0]?.equals(Buffer.from(body))).toBe(true);
		expect(saved[0]?.toString()).not.toContain("AWS4-HMAC-SHA256");
	});
});

function contentFilterSse(): Response {
	const sse =
		'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n' +
		'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\n' +
		"data: [DONE]\n\n";
	return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("createModelRouter refusal capture", () => {
	const config = {
		backends: [
			{
				id: "o",
				provider: "openai-compatible",
				model: "m",
				apiKey: "sk-test",
				baseUrl: "https://example.test/v1",
				contextWindow: 8192,
			},
		],
		default: "o",
	};

	async function refuseThrough(router: ReturnType<typeof createModelRouter>): Promise<void> {
		const chunks = await drain(
			router.getBackend("o").chat({ model: "m", messages: [{ role: "user", content: "hi" }] }),
		);
		expect(chunks.at(-1)).toMatchObject({
			type: "done",
			finish_reason: "content-filter",
			usage: { output_tokens: 0 },
			declined: { kind: "model-declined", vendor: "openai", substitutable: true },
		});
	}

	it("writes nothing on a refusal when no recorder is configured (the default)", async () => {
		let requests = 0;
		const router = createModelRouter(config as never, {
			fetchByBackendId: new Map([
				[
					"o",
					(async () => {
						requests++;
						return contentFilterSse();
					}) as unknown as typeof fetch,
				],
			]),
		});
		await refuseThrough(router);
		expect(requests).toBe(1);
		expect(readdirSync(root)).toEqual([]);
	});

	it("captures the driver's real request body when a recorder is configured", async () => {
		const sent: string[] = [];
		const router = createModelRouter(config as never, {
			fetchByBackendId: new Map([
				[
					"o",
					(async (input: RequestInfo | URL, init?: RequestInit) => {
						sent.push(await new Request(input, init).text());
						return contentFilterSse();
					}) as unknown as typeof fetch,
				],
			]),
			refusalCapture: new RefusalCaptureRecorder({ dir, retentionMs: 60_000, maxFiles: 10 }),
		});
		await refuseThrough(router);
		expect(sent).toHaveLength(1);
		expect(bodies().map((f) => readFileSync(join(dir, f), "utf8"))).toEqual(sent);
	});
});

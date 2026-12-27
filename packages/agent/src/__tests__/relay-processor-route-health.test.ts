import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, readDurableResponseByRefId } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, LLMRefusalError, ModelRouter } from "@bound/llm";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

// The executor host is the only host that sees a relayed inference's provider
// answer, so it records that outcome against its OWN route health (model-routing
// spec §6.1), and it answers `route_health` snapshot requests from peers so the
// Settings › Models page on any host can show it.

const SITE = "exec-site";

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const eventBus = (): TypedEventEmitter => new (require("@bound/shared").TypedEventEmitter)();

const CAPS = {
	streaming: true,
	tool_use: false,
	system_prompt: false,
	prompt_caching: false,
	vision: false,
	max_context: 8000,
};

const DONE: StreamChunk = {
	type: "done",
	usage: {
		input_tokens: 1,
		output_tokens: 1,
		cache_write_tokens: null,
		cache_read_tokens: null,
		estimated: false,
	},
};

type Behaviour = "ok" | Error | "slow";

class ScriptedBackend implements LLMBackend {
	refreshCalls = 0;
	refreshResult = false;
	constructor(private behaviour: Behaviour) {}
	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		if (this.behaviour instanceof Error) throw this.behaviour;
		yield { type: "text", content: "hi" };
		if (this.behaviour === "slow") {
			await new Promise<void>((resolve) => {
				const t = setTimeout(resolve, 2_000);
				params.signal?.addEventListener("abort", () => {
					clearTimeout(t);
					resolve();
				});
			});
			if (params.signal?.aborted) throw new Error("This operation was aborted");
		}
		yield DONE;
	}
	capabilities() {
		return CAPS;
	}
	async refreshAuth(): Promise<boolean> {
		this.refreshCalls++;
		if (this.refreshResult) this.behaviour = "ok";
		return this.refreshResult;
	}
}

let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
		[SITE, "exec", "1.0.0", new Date().toISOString()],
	);
});

function insertWork(kind: string, payload: unknown, streamId: string | null = null): string {
	const id = randomUUID();
	const now = new Date();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, ref_id, stream_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			kind,
			JSON.stringify(payload),
			id,
			id,
			streamId,
			now.toISOString(),
			new Date(now.getTime() + 60_000).toISOString(),
			SITE,
			now.toISOString(),
		],
	);
	return id;
}

function insertInference(): { id: string; streamId: string } {
	const streamId = randomUUID();
	const id = insertWork(
		"inference",
		{
			threadId: "t-1",
			model: "opus",
			segments: [{ kind: "inline", message: { role: "user", content: "hello" } }],
			nowMs: 0,
			timeout_ms: 5_000,
		},
		streamId,
	);
	return { id, streamId };
}

function routerWith(backend: LLMBackend): ModelRouter {
	return new ModelRouter(new Map([["opus", backend]]), "opus");
}

function processorFor(router: ModelRouter | null): RelayProcessor {
	return new RelayProcessor(db, SITE, new Map<string, MCPClient>(), router, logger, eventBus());
}

async function runUntilResponse(processor: RelayProcessor, refId: string, kind: string) {
	const handle = processor.start(10);
	try {
		await waitFor(
			() =>
				(
					db
						.query("SELECT COUNT(*) AS n FROM durable_work WHERE ref_id = ? AND kind = ?")
						.get(refId, kind) as { n: number }
				).n > 0,
			{ message: `no ${kind} response for ${refId}` },
		);
	} finally {
		handle.stop();
	}
}

describe("RelayProcessor route_health (peer snapshot)", () => {
	it("answers with this host's own route health, backoff relative to now", async () => {
		const router = new ModelRouter(new Map(), "opus", undefined, undefined, undefined, () => 1_000);
		router.addDynamicBackend("opus", new ScriptedBackend("ok") as never, CAPS as never, undefined, {
			routeId: `${SITE}:bedrock:opus`,
			reasoningOrigin: `${SITE}:bedrock`,
		});
		router.addDynamicBackend("sol", new ScriptedBackend("ok") as never, CAPS as never, undefined, {
			routeId: `${SITE}:codex:sol`,
			reasoningOrigin: `${SITE}:codex`,
		});
		router.recordRouteFailure("sol", { errorKind: "server" });

		const id = insertWork("route_health", {});
		const handle = processorFor(router).start(10);
		await Bun.sleep(150);
		handle.stop();

		const response = readDurableResponseByRefId(db, id, SITE);
		expect(response?.kind).toBe("result");
		const envelope = JSON.parse(response?.payload ?? "{}") as { stdout: string };
		const snapshot = JSON.parse(envelope.stdout) as {
			routes: Array<{ route_id: string; status: string; next_trial_in_ms: number | null }>;
		};
		const byId = new Map(snapshot.routes.map((r) => [r.route_id, r]));
		expect(byId.get(`${SITE}:bedrock:opus`)).toEqual({
			route_id: `${SITE}:bedrock:opus`,
			status: "healthy",
			next_trial_in_ms: null,
		});
		expect(byId.get(`${SITE}:codex:sol`)).toEqual({
			route_id: `${SITE}:codex:sol`,
			status: "backoff",
			next_trial_in_ms: 30_000,
		});
	});

	it("answers an empty snapshot on a host with no model router", async () => {
		const id = insertWork("route_health", {});
		const handle = processorFor(null).start(10);
		await Bun.sleep(150);
		handle.stop();
		const response = readDurableResponseByRefId(db, id, SITE);
		expect(response?.kind).toBe("result");
		const envelope = JSON.parse(response?.payload ?? "{}") as { stdout: string };
		expect(JSON.parse(envelope.stdout)).toEqual({ routes: [] });
	});

	it("rejects an unexpected payload field with an error response", async () => {
		const id = insertWork("route_health", { surprise: true });
		const handle = processorFor(null).start(10);
		await Bun.sleep(150);
		handle.stop();
		expect(readDurableResponseByRefId(db, id, SITE)?.kind).toBe("error");
	});
});

describe("RelayProcessor durable lanes (#455)", () => {
	function responseKind(id: string): string | undefined {
		return readDurableResponseByRefId(db, id, SITE)?.kind;
	}

	it("relay:inbox wakes the processor without waiting for the poll interval", async () => {
		const bus = eventBus();
		const processor = new RelayProcessor(db, SITE, new Map(), null, logger, bus);
		// A poll interval far beyond the test window: only the wakeup can drive a pass.
		const handle = processor.start(60_000);
		try {
			const id = insertWork("route_health", {});
			await Bun.sleep(50);
			expect(responseKind(id)).toBeUndefined();
			const wokenAt = Date.now();
			bus.emit("relay:inbox", { ref_id: id, kind: "route_health" });
			await waitFor(() => responseKind(id) === "result", {
				timeoutMs: 400,
				message: "relay:inbox did not wake the processor",
			});
			expect(Date.now() - wokenAt).toBeLessThan(400);
		} finally {
			handle.stop();
		}
	});

	it("a response-kind relay:inbox event does not drive a consumer pass", async () => {
		const bus = eventBus();
		const processor = new RelayProcessor(db, SITE, new Map(), null, logger, bus);
		const handle = processor.start(60_000);
		try {
			const id = insertWork("route_health", {});
			bus.emit("relay:inbox", { stream_id: "s-1", kind: "stream_chunk" });
			await Bun.sleep(100);
			expect(responseKind(id)).toBeUndefined();
		} finally {
			handle.stop();
		}
	});

	it("route_health completes while a slow platform_request handler is in flight", async () => {
		const bus = eventBus();
		const processor = new RelayProcessor(db, SITE, new Map(), null, logger, bus);
		let releaseSlow: () => void = () => {};
		let slowStarted = false;
		const slowClient = {
			request: () => {
				slowStarted = true;
				return new Promise((resolve) => {
					releaseSlow = () => resolve({ ok: true });
				});
			},
		};
		processor.setPlatformMcpRegistry({ getClient: () => slowClient } as never);
		const slowId = insertWork("platform_request", {
			server_name: "discord",
			method: "tools/call",
			params: {},
		});
		const handle = processor.start(10);
		try {
			await waitFor(() => slowStarted, { message: "slow platform_request never started" });
			const healthId = insertWork("route_health", {});
			bus.emit("relay:inbox", { ref_id: healthId, kind: "route_health" });
			await waitFor(() => responseKind(healthId) === "result", {
				timeoutMs: 500,
				message: "route_health stalled behind the slow platform_request",
			});
			expect(responseKind(slowId)).toBeUndefined();
			releaseSlow();
			await waitFor(() => responseKind(slowId) === "result", {
				message: "slow platform_request never completed after release",
			});
		} finally {
			releaseSlow();
			handle.stop();
		}
	});

	// #658: a relayed inference queued behind a slow main-lane handler sat pending
	// past the requester's first-token deadline. The requester then cancelled, the
	// control lane recorded the cancel, and the late claim skipped the request
	// silently: no executor log line, no response, a `before-response` timeout.
	it("inference starts while a slow platform_request handler is in flight", async () => {
		const bus = eventBus();
		const infos: Array<{ message: string; fields: unknown }> = [];
		const capture = {
			...logger,
			info: (message: string, fields?: unknown) => {
				infos.push({ message, fields });
			},
		} as Logger;
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			routerWith(new ScriptedBackend("ok")),
			capture,
			bus,
		);
		let releaseSlow: () => void = () => {};
		let slowStarted = false;
		processor.setPlatformMcpRegistry({
			getClient: () => ({
				request: () => {
					slowStarted = true;
					return new Promise((resolve) => {
						releaseSlow = () => resolve({ ok: true });
					});
				},
			}),
		} as never);
		const slowId = insertWork("platform_request", {
			server_name: "discord",
			method: "tools/call",
			params: {},
		});
		const handle = processor.start(10);
		try {
			await waitFor(() => slowStarted, { message: "slow platform_request never started" });
			const { id, streamId } = insertInference();
			bus.emit("relay:inbox", { stream_id: streamId, kind: "inference" });
			await waitFor(
				() =>
					(
						db
							.query(
								"SELECT COUNT(*) AS n FROM durable_work WHERE stream_id = ? AND kind = 'stream_end'",
							)
							.get(streamId) as { n: number }
					).n > 0,
				{ timeoutMs: 1_000, message: "inference stalled behind the slow platform_request" },
			);
			expect(responseKind(slowId)).toBeUndefined();
			const claimed = infos.find((entry) => entry.message === "[relay] Inference request claimed");
			expect(claimed?.fields).toMatchObject({ kind: "inference", streamId, requestId: id });
		} finally {
			releaseSlow();
			handle.stop();
		}
	});

	it("stop() unsubscribes every lane from relay:inbox", async () => {
		const bus = eventBus();
		const processor = new RelayProcessor(db, SITE, new Map(), null, logger, bus);
		const handle = processor.start(60_000);
		handle.stop();
		const id = insertWork("route_health", {});
		bus.emit("relay:inbox", { ref_id: id, kind: "route_health" });
		await Bun.sleep(100);
		expect(responseKind(id)).toBeUndefined();
	});
});

describe("RelayProcessor relayed inference records executor route health", () => {
	it("a completed relayed stream restores a backed-off route to healthy", async () => {
		const router = routerWith(new ScriptedBackend("ok"));
		router.recordRouteFailure("opus", { errorKind: "server" });
		expect(router.getRouteHealthState("opus").status).toBe("backoff");
		insertInference();
		const handle = processorFor(router).start(10);
		try {
			await waitFor(() => router.getRouteHealthState("opus").status === "healthy", {
				message: "route did not return to healthy after a relayed success",
			});
		} finally {
			handle.stop();
		}
	});

	it("a provider 5xx trips backoff on the executor", async () => {
		const router = routerWith(new ScriptedBackend(new LLMError("upstream 503", "bedrock", 503)));
		const { id } = insertInference();
		await runUntilResponse(processorFor(router), id, "error");
		const state = router.getRouteHealthState("opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") expect(state.last_error_kind).toBe("server");
	});

	it("a 429 honours Retry-After exactly", async () => {
		const router = new ModelRouter(
			new Map([
				["opus", new ScriptedBackend(new LLMError("slow down", "bedrock", 429, undefined, 7_000))],
			]),
			"opus",
			undefined,
			undefined,
			undefined,
			() => 10_000,
		);
		const { id } = insertInference();
		await runUntilResponse(processorFor(router), id, "error");
		const state = router.getRouteHealthState("opus");
		expect(state.status).toBe("backoff");
		if (state.status === "backoff") {
			expect(state.last_error_kind).toBe("rate_limit");
			expect(state.next_trial_at).toBe(17_000);
		}
	});

	it("a refusal leaves the route healthy", async () => {
		const refusal = new LLMRefusalError(
			"declined",
			"bedrock",
			{ kind: "refusal", reason: "policy" } as never,
			400,
		);
		const router = routerWith(new ScriptedBackend(refusal));
		const { id } = insertInference();
		await runUntilResponse(processorFor(router), id, "error");
		expect(router.getRouteHealthState("opus").status).toBe("healthy");
	});

	it("a transport-class error (no provider status) leaves the route healthy", async () => {
		const router = routerWith(new ScriptedBackend(new Error("socket hang up ECONNRESET")));
		const { id } = insertInference();
		await runUntilResponse(processorFor(router), id, "error");
		expect(router.getRouteHealthState("opus").status).toBe("healthy");
	});

	it("an auth failure that a token refresh fixes leaves the route healthy", async () => {
		const backend = new ScriptedBackend(new LLMError("expired", "copilot", 401));
		backend.refreshResult = true;
		const router = routerWith(backend);
		const { streamId } = insertInference();
		const handle = processorFor(router).start(10);
		try {
			await waitFor(
				() =>
					db
						.query("SELECT 1 FROM durable_work WHERE stream_id = ? AND kind = 'stream_end'")
						.get(streamId) !== null,
				{ message: "the request was not answered after the refresh" },
			);
		} finally {
			handle.stop();
		}
		expect(backend.refreshCalls).toBe(1);
		expect(router.getRouteHealthState("opus").status).toBe("healthy");
	});

	it("an auth failure that survives refresh backs the route off", async () => {
		const backend = new ScriptedBackend(new LLMError("forbidden", "copilot", 403));
		const router = routerWith(backend);
		const { id } = insertInference();
		await runUntilResponse(processorFor(router), id, "error");
		expect(router.getRouteHealthState("opus").status).toBe("backoff");
	});

	it("a requester cancellation records nothing", async () => {
		const router = routerWith(new ScriptedBackend("slow"));
		router.recordRouteFailure("opus", { errorKind: "server" });
		const before = router.getRouteHealthState("opus");
		const { id } = insertInference();
		const handle = processorFor(router).start(10);
		try {
			await Bun.sleep(150);
			insertWork("cancel", {}, null);
			db.run("UPDATE durable_work SET ref_id = ? WHERE kind = 'cancel'", [id]);
			await waitFor(
				() =>
					(
						db
							.query("SELECT COUNT(*) AS n FROM durable_work WHERE ref_id = ? AND kind = 'error'")
							.get(id) as { n: number }
					).n > 0,
				{ message: "no cancel error response" },
			);
		} finally {
			handle.stop();
		}
		expect(router.getRouteHealthState("opus")).toEqual(before);
	});
});

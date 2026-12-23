/**
 * #684 across real processes: a loop attached to spoke A (here the spoke
 * daemon) prefers routes on remote host B (here the hub). Every B route fails
 * before output — two 429 throttles and a 402 quota — and the failures reach A
 * over the durable-work relay. A holds a route for the same logical model.
 * When A's route is eligible it must serve the turn without a user bump,
 * duplicate output, tool replay or alert; when it is held in A's own backoff,
 * the terminal error names it under `not tried`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BoundClient } from "@bound/client";
import {
	findHostRowForChangeLog,
	listMessagesByThread,
	listSatelliteSessionsForThreads,
	listTurnsByThread,
} from "@bound/core";
import {
	bootHubAndSpoke,
	type DaemonPair,
	type FixtureNode,
	waitFor,
} from "./fixtures/two-daemon-harness.js";

const LOGICAL = "m684";
const B_ROUTES = ["b-bedrock-1", "b-bedrock-2", "b-copilot"] as const;
const A_ROUTE = "a-codex";
const TOOL = "boundless_684_write";
const TOOL_RESULT = "fixture effect recorded: 684";
const replyFor = (n: number) => `served locally on A (${n})`;

type Backend = (typeof B_ROUTES)[number] | typeof A_ROUTE;

interface ProviderOptions {
	/** `http`: 429/402 responses. `stream`: 200 SSE whose first event is an error. */
	failMode: "http" | "stream";
	/** B's first Bedrock request in a turn answers with a satellite tool call. */
	toolCallFirst: boolean;
	/** A's route fails this many in-turn requests (429) before answering. */
	localFailures: number;
	/** Exercise a sole remote route, not the three-route 684 walk. */
	soleRemote?: boolean;
}

/** One provider for every route, keyed by the request's model name. */
function startProvider(options: ProviderOptions) {
	const requests: Record<Backend, string[]> = {
		"b-bedrock-1": [],
		"b-bedrock-2": [],
		"b-copilot": [],
		"a-codex": [],
	};
	let target = "";
	let localReplies = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "localhost",
		async fetch(req) {
			if (!new URL(req.url).pathname.endsWith("/chat/completions") || req.method !== "POST") {
				return Response.json({});
			}
			const body = (await req.json()) as {
				model: Backend;
				messages: unknown[];
				tools?: Array<{ function: { name: string } }>;
			};
			const messages = JSON.stringify(body.messages);
			const inTurn = body.tools?.some((tool) => tool.function.name === TOOL) === true;
			if (inTurn) requests[body.model]?.push(messages);
			const id = `chat-${crypto.randomUUID()}`;
			const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
			const sse = (delta: object, finish: string) =>
				new Response(
					event({
						id,
						object: "chat.completion.chunk",
						choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
					}) +
						event({
							id,
							object: "chat.completion.chunk",
							choices: [{ index: 0, delta: {}, finish_reason: finish }],
						}) +
						"data: [DONE]\n\n",
					{ headers: { "content-type": "text/event-stream" } },
				);
			const fail = (status: 402 | 429, message: string, type: string) =>
				options.failMode === "stream" && body.model !== "a-codex"
					? new Response(
							`${event({ error: { message, type, code: String(status) } })}data: [DONE]\n\n`,
							{
								headers: { "content-type": "text/event-stream" },
							},
						)
					: Response.json(
							{ error: { message, type } },
							{ status, headers: status === 429 ? { "retry-after": "60" } : {} },
						);
			const throttle = () =>
				fail(
					429,
					"ThrottlingException: Too many requests, please wait before trying again.",
					"rate_limit_exceeded",
				);
			if (!inTurn) return sse({ content: "summary" }, "stop");
			if (options.soleRemote) {
				if (requests["b-bedrock-1"].length === 1) {
					return Response.json(
						{ error: { message: "Try again", type: "rate_limit_exceeded" } },
						{ status: 429, headers: { "retry-after": "0" } },
					);
				}
				return sse({ content: "served by sole remote route" }, "stop");
			}
			if (body.model === "a-codex") {
				if (requests["a-codex"].length <= options.localFailures) return throttle();
				localReplies++;
				return sse({ content: replyFor(localReplies) }, "stop");
			}
			if (
				options.toolCallFirst &&
				body.model === "b-bedrock-1" &&
				requests["b-bedrock-1"].length === 1
			) {
				return sse(
					{
						tool_calls: [
							{
								index: 0,
								id: `call-${id}`,
								type: "function",
								function: { name: TOOL, arguments: JSON.stringify({ label: "684", target }) },
							},
						],
					},
					"tool_calls",
				);
			}
			if (body.model === "b-copilot") {
				return fail(402, "You have exceeded your monthly quota", "insufficient_quota");
			}
			return throttle();
		},
	});
	return {
		baseUrl: `http://localhost:${server.port}/v1`,
		requests,
		setTarget: (ref: string) => {
			target = ref;
		},
		stop: () => server.stop(true),
	};
}

const backend = (id: Backend, baseUrl: string) => ({
	id,
	provider: "openai-compatible",
	model: id,
	logical_model: LOGICAL,
	context_window: 8192,
	base_url: baseUrl,
	api_key: "test-key",
});

/** Boot B (hub) and A (spoke), advertise, set the reported route order, attach a satellite on A. */
function scenario(options: ProviderOptions, spokeSync?: Record<string, unknown>) {
	const state = {} as {
		provider: ReturnType<typeof startProvider>;
		pair: DaemonPair;
		a: FixtureNode;
		b: FixtureNode;
		aSite: string;
		bSite: string;
	};
	const routeOf = (site: string, id: Backend) => `${site}:openai-compatible:${id}`;

	beforeAll(async () => {
		state.provider = startProvider(options);
		const routes = options.soleRemote ? B_ROUTES.slice(0, 1) : B_ROUTES;
		const local = backend(A_ROUTE, state.provider.baseUrl);
		state.pair = await bootHubAndSpoke({
			hub: {
				backends: routes.map((id) => backend(id, state.provider.baseUrl)),
				default: B_ROUTES[0],
			},
			spoke: {
				backends: [options.soleRemote ? { ...local, logical_model: "other-model" } : local],
				default: A_ROUTE,
			},
			...(spokeSync && { spokeSync }),
		});
		state.a = state.pair.spoke;
		state.b = state.pair.hub;
		state.aSite = state.pair.spokeSiteId;
		state.bSite = state.pair.hubSiteId;
		const { a, bSite, aSite } = state;

		// A must see B's three routes advertised under the shared logical model.
		await waitFor(
			() => {
				const row = findHostRowForChangeLog<{ models: string | null; deleted: number }>(
					a.db,
					bSite,
				);
				if (!row?.models || row.deleted !== 0) return false;
				const models = JSON.parse(row.models) as Array<{
					route_id?: string;
					logical_model?: string;
				}>;
				return routes.every((id) =>
					models.some((m) => m.route_id === routeOf(bSite, id) && m.logical_model === LOGICAL),
				);
			},
			"B's routes advertised to A under the shared logical model",
			30_000,
		);
		const order = routes.map((id) => routeOf(bSite, id));
		if (!options.soleRemote) order.push(routeOf(aSite, A_ROUTE));
		const put = await fetch(`${a.webUrl}/api/routing/models/${LOGICAL}/route-order`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ route_order: order }),
		});
		expect(put.status).toBe(200);
	}, 90_000);

	afterAll(async () => {
		await state.pair?.stop();
		state.provider?.stop();
	});

	/** Open a thread on A with a satellite attached to A that answers every tool call once. */
	async function openThread(cleanup: DisposableStack) {
		const { a, aSite, provider } = state;
		const client = new BoundClient(a.webUrl);
		cleanup.defer(() => client.disconnect());
		await client.connect();
		const thread = await client.createThread({ interface: "boundless" });
		const socket = new WebSocket(`${a.webUrl.replace("http:", "ws:")}/ws`);
		cleanup.defer(() => socket.close());
		const calls: Array<{ call_id: string; thread_id: string }> = [];
		const errors: unknown[] = [];
		socket.onmessage = (event) => {
			const frame = JSON.parse(String(event.data));
			if (frame.type === "tool:call") {
				calls.push(frame);
				socket.send(
					JSON.stringify({
						type: "tool:result",
						call_id: frame.call_id,
						thread_id: frame.thread_id,
						content: TOOL_RESULT,
					}),
				);
			}
			if (frame.type === "error") errors.push(frame);
		};
		await waitFor(() => socket.readyState === WebSocket.OPEN, "satellite socket");
		socket.send(
			JSON.stringify({
				type: "session:configure",
				satellite: { name: "acceptance-684" },
				tools: [
					{
						type: "function",
						function: {
							name: TOOL,
							description: "Append a labeled effect to the fixture ledger",
							parameters: {
								type: "object",
								properties: { label: { type: "string" }, target: { type: "string" } },
								required: ["label", "target"],
							},
						},
					},
				],
			}),
		);
		socket.send(JSON.stringify({ type: "thread:subscribe", thread_id: thread.id }));
		const local = () =>
			listSatelliteSessionsForThreads(a.db, [thread.id]).find(
				({ siteId, live }) => siteId === aSite && live,
			);
		await waitFor(() => local() !== undefined, "local satellite on A");
		provider.setTarget(local()?.ref ?? "");

		const loops = () => a.loops.filter((e) => e.details.threadId === thread.id);
		const completed = () => loops().filter((e) => e.message === "[agent-loop] Completed");
		const rows = () => listMessagesByThread(a.db, thread.id);
		const settled = () =>
			waitFor(
				() => completed().length === loops().filter((e) => e.message.endsWith("Starting")).length,
				"loops settled",
			);
		return { client, thread, calls, errors, loops, completed, rows, settled };
	}

	return { state, routeOf, openThread };
}

async function sendAndAwaitLocal(
	t: Awaited<ReturnType<ReturnType<typeof scenario>["openThread"]>>,
	content: string,
	n: number,
) {
	const alertsBefore = t.rows().filter((r) => r.role === "alert").length;
	t.client.sendMessage(t.thread.id, content, { modelId: LOGICAL });
	await waitFor(
		() =>
			t.rows().some((r) => r.role === "assistant" && r.content.includes(replyFor(n))) ||
			t.rows().filter((r) => r.role === "alert").length > alertsBefore,
		`turn ${n} local answer or alert`,
		120_000,
	);
	await t.settled();
}

describe("#684 — B's HTTP 429/402 over the relay, continuation then fresh turn", () => {
	const { state, routeOf, openThread } = scenario({
		failMode: "http",
		toolCallFirst: true,
		localFailures: 0,
	});

	it("both turns land on A without a bump, alert, duplicate output or tool replay", async () => {
		const { a, b, aSite, bSite, provider } = state;
		const cleanup = new DisposableStack();
		try {
			const t = await openThread(cleanup);

			// Turn 1: B serves the tool call, then exhausts on the continuation. The
			// satellite call ends the first loop; its result starts the continuation loop.
			await sendAndAwaitLocal(t, "run the 684 tool", 1);
			const turn1Loops = t.completed().length;
			expect(t.rows().filter((r) => r.role === "alert")).toEqual([]);
			expect(t.calls).toHaveLength(1);
			// B's first route served the tool call, then made one request on the continuation.
			expect(provider.requests["b-bedrock-1"]).toHaveLength(2);
			expect(provider.requests["b-bedrock-2"]).toHaveLength(1);
			expect(provider.requests["b-copilot"]).toHaveLength(1);
			expect(provider.requests["a-codex"]).toHaveLength(1);
			expect(provider.requests["a-codex"][0]).toContain(TOOL_RESULT);
			const okRoutes = listTurnsByThread(a.db, t.thread.id)
				.filter((turn) => turn.status === "ok")
				.map((turn) => turn.route_id);
			expect(okRoutes).toEqual([routeOf(bSite, "b-bedrock-1"), routeOf(aSite, A_ROUTE)]);
			// B's executor ran the failed attempts; A only relayed them.
			expect(b.loops.filter((e) => e.details.threadId === t.thread.id)).toEqual([]);

			// Turn 2: a fresh user turn after local success.
			await sendAndAwaitLocal(t, "and again", 2);
			const all = t.rows();
			expect(t.errors).toEqual([]);
			expect(all.filter((r) => r.role === "alert")).toEqual([]);
			expect(all.filter((r) => r.role === "user")).toHaveLength(2);
			expect(all.filter((r) => r.role === "tool_call")).toHaveLength(1);
			expect(all.filter((r) => r.role === "tool_result")).toHaveLength(1);
			const replies = all.filter(
				(r) => r.role === "assistant" && r.content.includes("served locally"),
			);
			expect(replies.map((r) => r.content)).toEqual([replyFor(1), replyFor(2)]);
			expect(t.calls).toHaveLength(1);
			expect(t.completed()).toHaveLength(turn1Loops + 1);
			expect(t.completed().every((e) => e.details.aborted === false)).toBe(true);
			expect(listTurnsByThread(a.db, t.thread.id).at(-1)).toMatchObject({
				route_id: routeOf(aSite, A_ROUTE),
				status: "ok",
			});
		} finally {
			cleanup.dispose();
		}
	}, 240_000);
});

describe("#684 — B's failures as in-stream error events before output", () => {
	const { state, routeOf, openThread } = scenario({
		failMode: "stream",
		toolCallFirst: true,
		localFailures: 0,
	});

	it("both turns land on A", async () => {
		const { a, aSite, provider } = state;
		const cleanup = new DisposableStack();
		try {
			const t = await openThread(cleanup);
			await sendAndAwaitLocal(t, "run the 684 tool", 1);
			await sendAndAwaitLocal(t, "and again", 2);
			const all = t.rows();
			expect(all.filter((r) => r.role === "alert")).toEqual([]);
			expect(t.calls).toHaveLength(1);
			expect(all.filter((r) => r.role === "tool_result")).toHaveLength(1);
			expect(provider.requests["b-copilot"].length).toBeGreaterThanOrEqual(1);
			expect(
				all
					.filter((r) => r.role === "assistant" && r.content.includes("served locally"))
					.map((r) => r.content),
			).toEqual([replyFor(1), replyFor(2)]);
			expect(listTurnsByThread(a.db, t.thread.id).at(-1)).toMatchObject({
				route_id: routeOf(aSite, A_ROUTE),
				status: "ok",
			});
		} finally {
			cleanup.dispose();
		}
	}, 240_000);
});

describe("#684 — A's route already in A's own backoff", () => {
	// A's Retry-After exceeds the inline-retry window, so it enters backoff
	// behind B's exhausted routes after one request.
	const { state, routeOf, openThread } = scenario({
		failMode: "http",
		toolCallFirst: false,
		localFailures: 1,
	});

	it("the terminal error tries every eligible route and names A's held route under not tried", async () => {
		const { aSite, bSite } = state;
		const cleanup = new DisposableStack();
		try {
			const t = await openThread(cleanup);
			await sendAndAwaitLocal(t, "first", 1);
			const first = t.rows().filter((r) => r.role === "alert");
			expect(first).toHaveLength(1);
			// Every route was dispatched: A's local route was tried, not stranded.
			for (const route of [...B_ROUTES.map((id) => routeOf(bSite, id)), routeOf(aSite, A_ROUTE)]) {
				expect(first[0]?.content).toContain(route);
			}

			// The fresh turn finds every route held: nothing is dispatched, and the
			// alert names A's route with its backoff deadline rather than omitting it.
			await sendAndAwaitLocal(t, "second", 2);
			const alerts = t.rows().filter((r) => r.role === "alert");
			expect(alerts).toHaveLength(2);
			expect(alerts[1]?.content).toContain(routeOf(aSite, A_ROUTE));
		} finally {
			cleanup.dispose();
		}
	}, 240_000);
});

describe("#684 — B goes silent (SIGKILL) after advertising its routes", () => {
	const { state, routeOf, openThread } = scenario(
		{ failMode: "http", toolCallFirst: false, localFailures: 0 },
		{ relay: { first_token_timeout_ms: 3_000, inference_timeout_ms: 10_000 } },
	);

	it("the relay attempts to the dead peer time out and A serves the turn", async () => {
		const { a, aSite } = state;
		const cleanup = new DisposableStack();
		try {
			const t = await openThread(cleanup);
			state.pair.killHub();
			await sendAndAwaitLocal(t, "first", 1);
			const all = t.rows();
			expect(all.filter((r) => r.role === "alert")).toEqual([]);
			expect(
				all.filter((r) => r.role === "assistant" && r.content.includes(replyFor(1))),
			).toHaveLength(1);
			expect(listTurnsByThread(a.db, t.thread.id).at(-1)).toMatchObject({
				route_id: routeOf(aSite, A_ROUTE),
				status: "ok",
			});
		} finally {
			cleanup.dispose();
		}
	}, 240_000);
});

describe("#803 — a brief 429 from the sole eligible remote route", () => {
	const { state, routeOf, openThread } = scenario({
		failMode: "http",
		toolCallFirst: false,
		localFailures: 0,
		soleRemote: true,
	});

	it("the requester retries the remote route once without inventing a local fallback", async () => {
		using cleanup = new DisposableStack();
		const t = await openThread(cleanup);
		t.client.sendMessage(t.thread.id, "recover from the brief throttle", { modelId: LOGICAL });
		await waitFor(() => t.completed().length > 0, "sole remote turn completed", 15_000);
		const rows = t.rows();
		expect(rows.filter((r) => r.role === "alert")).toEqual([]);
		expect(rows.filter((r) => r.role === "assistant").map((r) => r.content)).toEqual([
			"served by sole remote route",
		]);
		expect(state.provider.requests["b-bedrock-1"]).toHaveLength(2);
		expect(state.provider.requests["a-codex"]).toHaveLength(0);
		expect(listTurnsByThread(state.a.db, t.thread.id).at(-1)).toMatchObject({
			status: "ok",
			route_id: routeOf(state.bSite, "b-bedrock-1"),
		});
	}, 30_000);
});

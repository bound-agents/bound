/** Two isolated Bound processes with real sync, inference relay and satellite sockets on loopback. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BoundClient } from "@bound/client";
import {
	findHostRowForChangeLog,
	listClusterSatelliteSessions,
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

const MODEL = "fake";
const SEED = "acceptance seed 783";
const REPLY = "acceptance complete 783";
const TOOL = "boundless_acceptance_write";
const resultFor = (label: string) => `fixture effect recorded: ${label}`;

/** Script by observed tool results, not request number, so a competing loop cannot consume the script. */
function startFakeOpenAiServer() {
	const requests: string[] = [];
	let targetRef: string;
	const server = Bun.serve({
		port: 0,
		hostname: "localhost",
		async fetch(req) {
			if (!new URL(req.url).pathname.endsWith("/chat/completions") || req.method !== "POST") {
				return Response.json({});
			}
			const body = (await req.json()) as {
				messages: unknown[];
				tools?: Array<{ function: { name: string } }>;
			};
			const messages = JSON.stringify(body.messages);
			const inTurn = body.tools?.some((tool) => tool.function.name === TOOL) === true;
			if (inTurn) requests.push(messages);
			const labels =
				!inTurn || messages.includes(resultFor("third"))
					? []
					: messages.includes(resultFor("first")) && messages.includes(resultFor("second"))
						? ["third"]
						: ["first", "second"];
			const id = `chat-${crypto.randomUUID()}`;
			const chunk = (delta: object, finish_reason: string | null = null) =>
				`data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			const delta = labels.length
				? {
						tool_calls: labels.map((label, index) => ({
							index,
							id: `effect-${label}-${id}`,
							type: "function",
							function: { name: TOOL, arguments: JSON.stringify({ label, target: targetRef }) },
						})),
					}
				: { content: inTurn ? REPLY : "Acceptance fixture" };
			return new Response(
				chunk({ role: "assistant", ...delta }) +
					chunk({}, labels.length ? "tool_calls" : "stop") +
					"data: [DONE]\n\n",
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	return {
		baseUrl: `http://localhost:${server.port}/v1`,
		requests,
		setTarget: (ref: string) => {
			targetRef = ref;
		},
		stop: () => server.stop(true),
	};
}

describe("bound start — isolated hub and spoke", () => {
	let fake: ReturnType<typeof startFakeOpenAiServer>;
	let pair: DaemonPair | undefined;
	let hub: FixtureNode | undefined;
	let spoke: FixtureNode | undefined;
	let hubSiteId: string;
	let spokeSiteId: string;

	beforeAll(async () => {
		fake = startFakeOpenAiServer();
		// Hub backend → fake server; the spoke has NO local backend so inference
		// must route to the hub (exercises the relay path).
		pair = await bootHubAndSpoke({
			hub: {
				backends: [
					{
						id: MODEL,
						provider: "openai-compatible",
						model: "fake-model",
						context_window: 8192,
						base_url: fake.baseUrl,
						api_key: "test-key",
					},
				],
				default: MODEL,
			},
			spoke: { backends: [], default: "" },
		});
		({ hub, spoke, hubSiteId, spokeSiteId } = pair);
	}, 60_000);

	afterAll(async () => {
		await pair?.stop();
		fake?.stop();
	});

	it("boots two independent daemons on distinct ports", () => {
		expect(hub?.syncPort).toBeGreaterThan(0);
		expect(spoke?.syncPort).toBeGreaterThan(0);
		expect(hub?.webUrl).not.toBe(spoke?.webUrl);
		expect(hub?.syncPort).not.toBe(spoke?.syncPort);
	});

	it("completes the sync handshake: the spoke's hosts row appears in the hub DB", async () => {
		if (!hub) throw new Error("Hub is not running");
		const { db } = hub;
		await waitFor(
			() => findHostRowForChangeLog<{ deleted: number }>(db, spokeSiteId)?.deleted === 0,
			"spoke host row on hub",
		);
	});

	it("keeps one live producer through two relayed satellite tool rounds (#783)", async () => {
		if (!hub?.webUrl || !spoke?.webUrl) throw new Error("Two running nodes required");
		const session = hub;
		const owner = spoke;
		const client = new BoundClient(owner.webUrl);
		const cleanup = new DisposableStack();
		cleanup.defer(() => client.disconnect());
		try {
			await client.connect();
			const thread = await client.createThread({ interface: "boundless" });
			const ownerLoops = () => owner.loops.filter((event) => event.details.threadId === thread.id);
			const sessionLoops = () =>
				session.loops.filter((event) => event.details.threadId === thread.id);
			const socket = new WebSocket(`${session.webUrl.replace("http:", "ws:")}/ws`);
			cleanup.defer(() => socket.close());
			const calls: Array<{
				call_id: string;
				thread_id: string;
				tool_name: string;
				arguments: { label: string };
			}> = [];
			const errors: unknown[] = [];
			const effects: string[] = [];
			socket.onmessage = (event) => {
				const frame = JSON.parse(String(event.data));
				if (frame.type === "tool:call") calls.push(frame);
				if (frame.type === "error") errors.push(frame);
			};
			await waitFor(() => socket.readyState === WebSocket.OPEN, "satellite socket");
			socket.send(
				JSON.stringify({
					type: "session:configure",
					satellite: { name: "acceptance" },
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
			const sessions = (node: FixtureNode) => listSatelliteSessionsForThreads(node.db, [thread.id]);
			const remote = () => sessions(owner).find(({ siteId, live }) => siteId === hubSiteId && live);
			await waitFor(() => remote() !== undefined, "replicated remote satellite");
			const target = remote();
			if (!target) throw new Error("Missing remote satellite");
			fake.setTarget(target.ref);
			client.sendMessage(thread.id, SEED, { modelId: MODEL });

			// This ledger deliberately does not deduplicate calls: each delivery can have an effect.
			function answer(call: (typeof calls)[number]) {
				const { label } = call.arguments;
				effects.push(label);
				socket.send(
					JSON.stringify({
						type: "tool:result",
						call_id: call.call_id,
						thread_id: thread.id,
						content: resultFor(label),
					}),
				);
			}
			const messages = (node: FixtureNode) => listMessagesByThread(node.db, thread.id);
			// The provider requests both calls in one batch. The producer awaits
			// each remote call before dispatching the next, so hold the second
			// result while checking that the first did not start a rival loop.
			await waitFor(
				() => calls.length >= 1 || ownerLoops().length > 1,
				"first call from the parallel model batch",
			);
			const first = calls[0];
			if (!first) throw new Error("Producer finished before dispatching the first satellite call");
			expect(first.arguments.label).toBe("first");
			answer(first);
			await waitFor(() => calls.length >= 2, "second call from the parallel model batch");
			const second = calls[1];
			if (!second) throw new Error("Missing second call");
			expect(second.arguments.label).toBe("second");
			await waitFor(
				() =>
					messages(owner).some(
						(row) => row.role === "tool_result" && row.tool_name === first.call_id,
					),
				"first result to persist and replicate while second withheld",
			);
			await Bun.sleep(300);
			expect(ownerLoops().map((e) => e.message)).toEqual(["[agent-loop] Starting"]);
			expect(sessionLoops()).toEqual([]);
			expect(fake.requests).toHaveLength(1);
			expect(calls).toHaveLength(2);
			answer(second);

			await waitFor(() => calls.length >= 3, "second tool round");
			const third = calls[2];
			if (!third) throw new Error("Missing third call");
			expect(third.arguments.label).toBe("third");
			answer(third);
			await waitFor(
				() =>
					ownerLoops().some((e) => e.message === "[agent-loop] Completed") &&
					messages(session).some((row) => row.role === "assistant" && row.content.includes(REPLY)),
				"producer completion and replicated answer",
			);
			await Bun.sleep(500);

			const turns = listTurnsByThread(owner.db, thread.id);
			expect(turns.map((turn) => turn.route_id)).toEqual(
				Array(3).fill(`${hubSiteId}:openai-compatible:${MODEL}`),
			);
			expect(turns.every((turn) => turn.relay_target !== null && turn.status === "ok")).toBe(true);

			expect(errors).toEqual([]);
			expect(calls.map((call) => call.thread_id)).toEqual(Array(3).fill(thread.id));
			expect(calls.map((call) => call.tool_name)).toEqual(Array(3).fill(TOOL));
			expect(new Set(calls.map((call) => call.call_id)).size).toBe(3);
			expect(effects).toEqual(["first", "second", "third"]);
			expect(fake.requests).toHaveLength(3);
			expect(fake.requests[0]).toContain(SEED);
			expect(fake.requests[1]).toContain(resultFor("first"));
			expect(fake.requests[1]).toContain(resultFor("second"));
			expect(fake.requests[2]).toContain(resultFor("third"));
			expect(sessionLoops()).toEqual([]);
			expect(ownerLoops().map((e) => e.message)).toEqual([
				"[agent-loop] Starting",
				"[agent-loop] Completed",
			]);
			expect(ownerLoops()[1]?.details).toMatchObject({
				taskId: null,
				toolCallsMade: 3,
				aborted: false,
				yielded: false,
			});
			for (const node of [owner, session]) {
				const rows = messages(node);
				expect(rows.filter((row) => row.role === "user")).toHaveLength(1);
				expect(rows.filter((row) => row.role === "alert")).toEqual([]);
				expect(
					rows.filter((row) => row.role === "tool_call").map((row) => row.host_origin),
				).toEqual(Array(2).fill(spokeSiteId));
				const results = rows.filter((row) => row.role === "tool_result");
				expect(results.map((row) => row.tool_name).sort()).toEqual(
					calls.map((call) => call.call_id).sort(),
				);
				const replies = rows.filter((row) => row.role === "assistant");
				expect(replies).toHaveLength(1);
				expect(replies[0]).toMatchObject({ host_origin: spokeSiteId });
				expect(replies[0]?.content).toContain(REPLY);
			}
		} finally {
			cleanup.dispose();
		}
	}, 60_000);

	it("runs a targeted call on a remote satellite bound only to another thread (#673)", async () => {
		if (!hub?.webUrl || !spoke?.webUrl) throw new Error("Two running nodes required");
		const session = hub;
		const owner = spoke;
		const toolDef = {
			type: "function" as const,
			function: {
				name: TOOL,
				description: "Append a labeled effect to the fixture ledger",
				parameters: {
					type: "object",
					properties: { label: { type: "string" }, target: { type: "string" } },
					required: ["label", "target"],
				},
			},
		};
		const cleanup = new DisposableStack();
		// Thread T lives on the spoke with its own local satellite.
		const client = new BoundClient(owner.webUrl);
		cleanup.defer(() => client.disconnect());
		// Thread U lives on the hub; the hub satellite serves only U.
		const hubClient = new BoundClient(session.webUrl);
		cleanup.defer(() => hubClient.disconnect());
		try {
			await client.connect();
			await hubClient.connect();
			const localCalls: string[] = [];
			client.onToolCall(async (call) => {
				localCalls.push(call.call_id);
				return {
					call_id: call.call_id,
					thread_id: call.thread_id,
					content: "wrong satellite",
					is_error: true,
				};
			});
			const thread = await client.createThread({ interface: "boundless" });
			client.configureTools([toolDef], { satellite: { name: "localsat" } });
			client.subscribe(thread.id);
			const other = await hubClient.createThread({ interface: "boundless" });

			const socket = new WebSocket(`${session.webUrl.replace("http:", "ws:")}/ws`);
			cleanup.defer(() => socket.close());
			const calls: Array<{ call_id: string; thread_id: string; arguments: { label: string } }> = [];
			const errors: unknown[] = [];
			socket.onmessage = (event) => {
				const frame = JSON.parse(String(event.data));
				if (frame.type === "tool:call") calls.push(frame);
				if (frame.type === "error") errors.push(frame);
			};
			await waitFor(() => socket.readyState === WebSocket.OPEN, "cross-thread satellite socket");
			socket.send(
				JSON.stringify({
					type: "session:configure",
					satellite: { name: "crossthread" },
					tools: [toolDef],
				}),
			);
			socket.send(JSON.stringify({ type: "thread:subscribe", thread_id: other.id }));
			const remote = () =>
				listClusterSatelliteSessions(owner.db).find(
					(s) => s.siteId === hubSiteId && s.ref.startsWith("crossthread@") && s.live,
				);
			await waitFor(() => remote() !== undefined, "replicated cross-thread satellite");
			const target = remote();
			if (!target) throw new Error("Missing cross-thread satellite");
			expect(target.threadId).toBe(other.id);
			await waitFor(
				() =>
					listSatelliteSessionsForThreads(owner.db, [thread.id]).some((s) =>
						s.ref.startsWith("localsat@"),
					),
				"local satellite session on T",
			);
			fake.setTarget(target.ref);
			const requestsBefore = fake.requests.length;
			client.sendMessage(thread.id, SEED, { modelId: MODEL });

			const answered = new Set<string>();
			const answerAll = () => {
				for (const call of calls) {
					if (answered.has(call.call_id)) continue;
					answered.add(call.call_id);
					socket.send(
						JSON.stringify({
							type: "tool:result",
							call_id: call.call_id,
							thread_id: call.thread_id,
							content: resultFor(call.arguments.label),
						}),
					);
				}
			};
			const ownerLoops = () => owner.loops.filter((e) => e.details.threadId === thread.id);
			await waitFor(() => {
				answerAll();
				return ownerLoops().some((e) => e.message === "[agent-loop] Completed");
			}, "producer completion over the cross-thread satellite");
			await Bun.sleep(500);

			expect(errors).toEqual([]);
			expect(localCalls).toEqual([]);
			expect(calls.map((c) => c.arguments.label)).toEqual(["first", "second", "third"]);
			expect(calls.map((c) => c.thread_id)).toEqual(Array(3).fill(thread.id));
			expect(fake.requests.length - requestsBefore).toBe(3);
			expect(fake.requests.at(-1)).toContain(resultFor("third"));
			for (const node of [owner, session]) {
				await waitFor(
					() =>
						listMessagesByThread(node.db, thread.id).filter((r) => r.role === "tool_result")
							.length === 3,
					"three replicated tool results on T",
				);
				const results = listMessagesByThread(node.db, thread.id).filter(
					(r) => r.role === "tool_result",
				);
				expect(results.map((r) => r.tool_name).sort()).toEqual(calls.map((c) => c.call_id).sort());
				expect(listMessagesByThread(node.db, other.id)).toEqual([]);
			}
			expect(session.loops.filter((e) => e.details.threadId === other.id)).toEqual([]);
			expect(session.loops.filter((e) => e.details.threadId === thread.id)).toEqual([]);
		} finally {
			cleanup.dispose();
		}
	}, 60_000);
});

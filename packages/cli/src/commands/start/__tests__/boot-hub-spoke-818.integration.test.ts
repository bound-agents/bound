/**
 * #818 across real processes: a web thread's loop is live on the spoke (A),
 * held mid-run by its provider. A notify for that thread is routed on the hub
 * (B). Web threads have no client session, so B must find the loop host from
 * the thread's synced turns and relay the wakeup to A, where the live loop
 * yields at its next tool boundary and the re-batched run injects the
 * notification. B never starts a loop, A never runs two at once, and the
 * thread gets one reply.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BoundClient } from "@bound/client";
import { listMessagesByThread } from "@bound/core";
import { bootHubAndSpoke, type DaemonPair, waitFor } from "./fixtures/two-daemon-harness.js";

/** Site ids that recorded the thread's turns, oldest-first. */
function turnHosts(db: Database, threadId: string): string[] {
	return (
		db
			.query(
				"SELECT host_origin FROM turns WHERE thread_id = ? AND deleted = 0 ORDER BY created_at",
			)
			.all(threadId) as Array<{ host_origin: string | null }>
	).map((r) => r.host_origin ?? "");
}

const LOGICAL = "m818";
const NOTE = "note-818: the deploy finished";
const REPLY = "final reply 818";

function startProvider() {
	const turnRequests: string[] = [];
	let release: () => void = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let holding = false;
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
			const inTurn = body.tools?.some((tool) => tool.function.name === "query") === true;
			if (!inTurn) return sse({ content: "summary" }, "stop");
			turnRequests.push(JSON.stringify(body.messages));
			const n = turnRequests.length;
			const queryCall = () =>
				sse(
					{
						tool_calls: [
							{
								index: 0,
								id: `call-${id}`,
								type: "function",
								function: { name: "query", arguments: JSON.stringify({ sql: "SELECT 1" }) },
							},
						],
					},
					"tool_calls",
				);
			if (n === 1) return queryCall();
			if (n === 2) {
				holding = true;
				await held;
				return queryCall();
			}
			return sse({ content: REPLY }, "stop");
		},
	});
	return {
		baseUrl: `http://localhost:${server.port}/v1`,
		turnRequests,
		isHolding: () => holding,
		release: () => release(),
		stop: () => server.stop(true),
	};
}

const backend = (id: string, logical: string, baseUrl: string) => ({
	id,
	provider: "openai-compatible",
	model: id,
	logical_model: logical,
	context_window: 8192,
	base_url: baseUrl,
	api_key: "test-key",
});

describe("#818 — a notify routed on another host reaches the live loop", () => {
	let provider: ReturnType<typeof startProvider>;
	let pair: DaemonPair;

	beforeAll(async () => {
		provider = startProvider();
		pair = await bootHubAndSpoke({
			hub: { backends: [backend("hub-model", "hub818", provider.baseUrl)], default: "hub-model" },
			spoke: { backends: [backend("a-model", LOGICAL, provider.baseUrl)], default: "a-model" },
		});
	}, 90_000);

	afterAll(async () => {
		provider?.release();
		await pair?.stop();
		provider?.stop();
	});

	it("one loop on the loop host, none on the notifying host, one reply", async () => {
		const { hub: b, spoke: a, spokeSiteId: aSite } = pair;
		const client = new BoundClient(a.webUrl);
		try {
			await client.connect();
			const thread = await client.createThread({ interface: "web" });
			client.sendMessage(thread.id, "start the 818 loop", { modelId: LOGICAL });

			// The loop's first turn (a tool call) is recorded on A and syncs to B;
			// its second inference is held, so the loop is live when B notifies.
			await waitFor(() => provider.isHolding(), "A's loop held mid-run", 60_000);
			await waitFor(
				() => turnHosts(a.db, thread.id).includes(aSite),
				"A's first turn recorded on A",
				30_000,
			);
			await waitFor(
				() => turnHosts(b.db, thread.id).includes(aSite),
				"A's turn synced to B",
				30_000,
			);

			expect(await b.notify(thread.id, NOTE)).toBe("relayed");
			await waitFor(
				() =>
					a.db
						.query(
							"SELECT 1 FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'notification'",
						)
						.get(thread.id) !== null,
				"notification queued on A",
				30_000,
			);
			provider.release();

			const loopsOn = (node: typeof a) =>
				node.loops.filter((e) => e.details.threadId === thread.id);
			const replies = () =>
				listMessagesByThread(a.db, thread.id).filter(
					(r) => r.role === "assistant" && r.content.includes(REPLY),
				);
			await waitFor(() => replies().length > 0, "the reply", 60_000);
			await waitFor(
				() =>
					loopsOn(a).filter((e) => e.message === "[agent-loop] Completed").length ===
					loopsOn(a).filter((e) => e.message === "[agent-loop] Starting").length,
				"A's loops settled",
				30_000,
			);
			// Give a stray second loop on either host time to show up.
			await Bun.sleep(2_000);

			expect(loopsOn(b)).toEqual([]);
			let depth = 0;
			for (const e of loopsOn(a)) {
				depth += e.message === "[agent-loop] Starting" ? 1 : -1;
				expect(depth).toBeLessThanOrEqual(1);
			}
			expect(replies()).toHaveLength(1);
			// The notification reached the model inside A's loop.
			expect(provider.turnRequests.at(-1)).toContain(NOTE);
			expect(turnHosts(a.db, thread.id).every((h) => h === aSite)).toBe(true);
		} finally {
			client.disconnect();
		}
	}, 240_000);
});

/** Two isolated Bound processes with real sync, inference relay and satellite sockets on loopback. */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BoundClient } from "@bound/client";
import {
	findHostRowForChangeLog,
	listMessagesByThread,
	listSatelliteSessionsForThreads,
	listTurnsByThread,
} from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { encodeKeyringPublicKey, ensureKeypair } from "@bound/sync";
import { writeConfigSection } from "../../../__tests__/helpers/unified-config.js";
import { runInit } from "../../init.js";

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

async function waitFor(check: () => boolean, reason: string, timeoutMs = 15_000) {
	const deadline = performance.now() + timeoutMs;
	while (!check()) {
		if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${reason}`);
		await Bun.sleep(20);
	}
}

interface LoopEvent {
	type: "loop";
	message: string;
	details: { threadId: string; taskId: string | null };
}
interface Ready {
	type: "ready";
	webUrl: string;
	syncPort: number;
}

function launchNode(configDir: string) {
	let ready: Ready | undefined;
	const loops: LoopEvent[] = [];
	const child = Bun.spawn(
		[process.execPath, join(import.meta.dir, "fixtures/relay-acceptance-node.ts"), configDir],
		{
			stdout: "ignore",
			stderr: "inherit",
			ipc(message: Ready | LoopEvent) {
				if (message.type === "ready") ready = message;
				else if (message.type === "loop") loops.push(message);
			},
		},
	);
	return {
		async connect(dataDir: string) {
			await waitFor(
				() => child.exitCode !== null || child.signalCode !== null || ready !== undefined,
				"fixture daemon readiness",
			);
			if (!ready)
				throw new Error(
					`Fixture daemon exited before ready: ${child.exitCode ?? child.signalCode}`,
				);
			return { ...ready, db: new Database(join(dataDir, "bound.db"), { readonly: true }), loops };
		},
		async stop() {
			if (child.exitCode !== null || child.signalCode !== null) return;
			try {
				child.send("stop");
				await Promise.race([child.exited, Bun.sleep(2_000)]);
			} finally {
				if (child.exitCode === null && child.signalCode === null) child.kill();
				await child.exited;
			}
		},
	};
}

type FixtureNode = Awaited<ReturnType<ReturnType<typeof launchNode>["connect"]>>;

/** The data dir startNode derives for a given configDir (sibling `data`). */
function dataDirFor(configDir: string): string {
	return join(dirname(resolve(configDir)), "data");
}

describe("bound start — isolated hub and spoke", () => {
	let hubTemp: string;
	let spokeTemp: string;
	let fake: ReturnType<typeof startFakeOpenAiServer>;
	let hub: FixtureNode | undefined;
	let spoke: FixtureNode | undefined;
	let hubProcess: ReturnType<typeof launchNode> | undefined;
	let spokeProcess: ReturnType<typeof launchNode> | undefined;
	let hubSiteId: string;
	let spokeSiteId: string;

	beforeAll(async () => {
		hubTemp = mkdtempSync(join(tmpdir(), "bound-boot-hub-"));
		spokeTemp = mkdtempSync(join(tmpdir(), "bound-boot-spoke-"));
		const hubConfigDir = join(hubTemp, "config");
		const spokeConfigDir = join(spokeTemp, "config");

		fake = startFakeOpenAiServer();

		await runInit({ ollama: true, name: "operator", configDir: hubConfigDir });
		await runInit({ ollama: true, name: "operator", configDir: spokeConfigDir });

		// Pre-generate both keypairs into each data dir so both site IDs exist
		// before either node boots — the shared keyring needs both public keys up
		// front. startNode's own ensureKeypair call is idempotent and reuses these.
		const hubData = dataDirFor(hubConfigDir);
		const spokeData = dataDirFor(spokeConfigDir);
		mkdirSync(hubData, { recursive: true });
		mkdirSync(spokeData, { recursive: true });
		const hubKp = await ensureKeypair(hubData);
		const spokeKp = await ensureKeypair(spokeData);
		hubSiteId = hubKp.siteId;
		spokeSiteId = spokeKp.siteId;
		const hubPub = encodeKeyringPublicKey(hubKp);
		const spokePub = encodeKeyringPublicKey(spokeKp);

		// Hub model_backends → fake server; spoke has NO local backend so inference
		// must route to the hub (exercises the relay path).
		writeConfigSection(hubConfigDir, "models", {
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
		});
		writeConfigSection(spokeConfigDir, "models", { backends: [], default: "" });

		// Boot the hub first on ephemeral ports so we know its real sync port
		// before writing the spoke's sync config. The hub has no hub URL (it IS
		// the hub); its keyring lists both peers so it accepts the spoke's dial.
		const hubKeyring = {
			hosts: {
				[hubSiteId]: { public_keys: { "ml-dsa-87": hubPub }, url: "http://localhost:0" },
				[spokeSiteId]: { public_keys: { "ml-dsa-87": spokePub }, url: "http://localhost:0" },
			},
		};
		writeFileSync(join(hubConfigDir, "keyring.json"), `${JSON.stringify(hubKeyring, null, 2)}\n`);
		// Hub sync.json with no hub URL marks it as the hub (isHub = !syncConfig.hub).
		writeFileSync(join(hubConfigDir, "sync.json"), `${JSON.stringify({}, null, 2)}\n`);

		hubProcess = launchNode(hubConfigDir);
		hub = await hubProcess.connect(hubData);

		const hubSyncUrl = `http://localhost:${hub.syncPort}`;

		// Now write the spoke's keyring (hub entry carries the REAL sync URL so the
		// spoke dials it) and sync.json pointing at the hub.
		const spokeKeyring = {
			hosts: {
				[hubSiteId]: { public_keys: { "ml-dsa-87": hubPub }, url: hubSyncUrl },
				[spokeSiteId]: { public_keys: { "ml-dsa-87": spokePub }, url: "http://localhost:0" },
			},
		};
		writeFileSync(
			join(spokeConfigDir, "keyring.json"),
			`${JSON.stringify(spokeKeyring, null, 2)}\n`,
		);
		writeFileSync(
			join(spokeConfigDir, "sync.json"),
			`${JSON.stringify({ hub: hubSyncUrl }, null, 2)}\n`,
		);

		spokeProcess = launchNode(spokeConfigDir);
		spoke = await spokeProcess.connect(spokeData);
	}, 60_000);

	afterAll(async () => {
		spoke?.db.close();
		hub?.db.close();
		await spokeProcess?.stop();
		await hubProcess?.stop();
		fake?.stop();
		cleanupTmpDirSync(spokeTemp);
		cleanupTmpDirSync(hubTemp);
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
});

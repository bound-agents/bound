/**
 * Integration tests for BoundAcpAgent over a real in-memory ACP connection.
 *
 * These drive the agent through a real ClientSideConnection (real JSON-RPC
 * framing) backed by a mock BoundClient, asserting on the recorded
 * session/update notifications and resolved responses. See harness.ts.
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message, WsStreamChunk } from "@bound/shared";
import { type MockBoundClient, makeAcpHarness, makeThread, mockBoundClient } from "./harness";

/** Resolves after pending microtasks + a macrotask so wire RPCs settle. */
function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5));
}

/**
 * Awaits a promise expected to reject and returns the rejection. On Bun 1.4.5
 * `await expect(p).rejects.toThrow()` can pin the event loop when `p` settles
 * from a MessageChannel task (the ACP SDK's `Connection.receive()`), so tests
 * catch the rejection explicitly. See docs/gotchas.md.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (err) {
		return err;
	}
	throw new Error("expected promise to reject");
}

const PROTOCOL_VERSION = 1;

async function newSession(mock: MockBoundClient) {
	const { agentProxy, recording } = makeAcpHarness(mock);
	await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
	const session = await agentProxy.newSession({ cwd: "/work", mcpServers: [] });
	return { agentProxy, recording, sessionId: session.sessionId };
}

describe("BoundAcpAgent.initialize", () => {
	it("advertises loadSession and prompt capabilities", async () => {
		const mock = mockBoundClient();
		const { agentProxy } = makeAcpHarness(mock);
		const res = await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
		expect(res.agentCapabilities?.loadSession).toBe(true);
		expect(res.agentCapabilities?.sessionCapabilities?.close).toEqual({});
		expect(res.agentCapabilities?.sessionCapabilities?.list).toEqual({});
		expect(res.agentCapabilities?.promptCapabilities?.image).toBe(true);
		expect(res.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
		expect(res.agentInfo?.name).toBe("boundless");
	});
});

describe("BoundAcpAgent.newSession", () => {
	it("creates a thread, subscribes, configures tools, and returns model options", async () => {
		const mock = mockBoundClient();
		const { agentProxy } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		const session = await agentProxy.newSession({ cwd: "/work", mcpServers: [] });
		const sessionId = session.sessionId;
		expect(sessionId).toBe("thread-1");
		expect(mock.calls.createThread).toBe(1);
		expect(mock.calls.subscribe).toContain("thread-1");
		expect(mock.calls.configureTools).toBeGreaterThanOrEqual(1);
		expect(session.configOptions).toMatchObject([
			{
				id: "model",
				name: "Model",
				category: "model",
				type: "select",
				currentValue: "model-default",
			},
			{
				id: "mode",
				name: "Mode",
				category: "mode",
				type: "select",
				currentValue: "default",
			},
		]);
	});
});

describe("BoundAcpAgent.listSessions", () => {
	it("lists locally remembered ACP sessions with their cwd", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "bound-acp-list-"));
		try {
			const mock = mockBoundClient();
			const { agentProxy } = makeAcpHarness(mock, { configDir });
			await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
			const session = await agentProxy.newSession({ cwd: "/work", mcpServers: [] });
			if (!agentProxy.listSessions) throw new Error("listSessions not implemented");

			const response = await agentProxy.listSessions({});

			expect(mock.calls.listThreads).toBe(1);
			expect(response.sessions).toEqual([
				{
					sessionId: session.sessionId,
					cwd: "/work",
					title: null,
					updatedAt: new Date(0).toISOString(),
				},
			]);
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	});

	it("records loaded sessions and filters by cwd", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "bound-acp-list-"));
		try {
			const mock = mockBoundClient();
			const loadedThread = makeThread("loaded-thread");
			mock.setThreads([loadedThread, makeThread("other-thread")]);
			const { agentProxy } = makeAcpHarness(mock, { configDir });
			await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
			await agentProxy.loadSession?.({ sessionId: "loaded-thread", cwd: "/repo", mcpServers: [] });
			if (!agentProxy.listSessions) throw new Error("listSessions not implemented");

			expect((await agentProxy.listSessions({ cwd: "/repo" })).sessions).toEqual([
				{
					sessionId: "loaded-thread",
					cwd: "/repo",
					title: null,
					updatedAt: new Date(0).toISOString(),
				},
			]);
			expect((await agentProxy.listSessions({ cwd: "/elsewhere" })).sessions).toEqual([]);
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	});
});

describe("BoundAcpAgent.prompt", () => {
	it("streams text/thinking in order and resolves end_turn on idle", async () => {
		const mock = mockBoundClient();
		const { agentProxy, recording, sessionId } = await newSession(mock);

		const promptP = agentProxy.prompt({
			sessionId,
			prompt: [{ type: "text", text: "hello" }],
		});
		await flush();

		// The user message reached bound.
		expect(mock.calls.sendMessage).toEqual([{ threadId: sessionId, content: "hello" }]);

		mock.emitThreadStatus(sessionId, true);
		mock.emitStreamChunk(sessionId, { type: "thinking", content: "hmm" });
		mock.emitStreamChunk(sessionId, { type: "text", content: "hi " });
		mock.emitStreamChunk(sessionId, { type: "text", content: "there" });
		await flush();
		mock.emitThreadStatus(sessionId, false);

		const res = await promptP;
		expect(res.stopReason).toBe("end_turn");

		const kinds = recording.notifications.map((n) => n.update.sessionUpdate);
		expect(kinds).toEqual(["agent_thought_chunk", "agent_message_chunk", "agent_message_chunk"]);
		const texts = recording.notifications
			.filter((n) => n.update.sessionUpdate === "agent_message_chunk")
			.map((n) => (n.update as { content: { text: string } }).content.text);
		expect(texts.join("")).toBe("hi there");
	});

	it("rejects the prompt when a turn-fatal alert ends the turn with no output", async () => {
		const mock = mockBoundClient();
		const { agentProxy, recording, sessionId } = await newSession(mock);

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
		await flush();

		mock.emitThreadStatus(sessionId, true);
		mock.emitMessageCreated({
			thread_id: sessionId,
			role: "alert",
			content: "Error: inference timed out after 300s",
		});
		await flush();
		mock.emitThreadStatus(sessionId, false);

		// The failed turn surfaces as a JSON-RPC error, not a silent end_turn.
		expect(String(await rejectionOf(promptP))).toMatch(/inference timed out/);

		// And the alert text reached the editor as assistant content.
		const texts = recording.notifications
			.filter((n) => n.update.sessionUpdate === "agent_message_chunk")
			.map((n) => (n.update as { content: { text: string } }).content.text);
		expect(texts.some((t) => t.includes("inference timed out"))).toBe(true);
	});

	it("does not resolve on a stale idle status before the turn goes active", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "x" }] });
		await flush();

		// Idle BEFORE active must be ignored.
		mock.emitThreadStatus(sessionId, false);
		await flush();
		let resolved = false;
		void promptP.then(() => {
			resolved = true;
		});
		await flush();
		expect(resolved).toBe(false);

		mock.emitThreadStatus(sessionId, true);
		mock.emitThreadStatus(sessionId, false);
		const res = await promptP;
		expect(res.stopReason).toBe("end_turn");
	});

	it("fails an in-flight prompt on session:evicted and resubscribes on the next prompt (#695)", async () => {
		const mock = mockBoundClient();
		const { agentProxy, recording, sessionId } = await newSession(mock);
		const subscribesBefore = mock.calls.subscribe.length;

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "go" }] });
		await flush();
		mock.emitThreadStatus(sessionId, true);
		mock.emitSessionEvicted(sessionId);

		expect(String(await rejectionOf(promptP))).toMatch(/took over this thread/);
		const texts = recording.notifications
			.filter((n) => n.update.sessionUpdate === "agent_message_chunk")
			.map((n) => (n.update as { content: { text: string } }).content.text);
		expect(texts.some((t) => t.includes("took over this thread"))).toBe(true);
		expect(mock.calls.subscribe.length).toBe(subscribesBefore);

		const nextP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "again" }] });
		await flush();
		expect(mock.calls.subscribe.slice(subscribesBefore)).toEqual([sessionId]);
		mock.emitThreadStatus(sessionId, true);
		mock.emitThreadStatus(sessionId, false);
		expect((await nextP).stopReason).toBe("end_turn");

		// A later prompt with no new eviction does not resubscribe again.
		const thirdP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "third" }] });
		await flush();
		expect(mock.calls.subscribe.length).toBe(subscribesBefore + 1);
		mock.emitThreadStatus(sessionId, true);
		mock.emitThreadStatus(sessionId, false);
		await thirdP;
	});
});

describe("BoundAcpAgent.cancel", () => {
	it("cancels the thread and resolves the turn with cancelled", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "long task" }] });
		await flush();
		mock.emitThreadStatus(sessionId, true);

		await agentProxy.cancel({ sessionId });
		// session/cancel is a notification: it resolves once written, not handled.
		await flush();
		expect(mock.calls.cancelThread).toContain(sessionId);

		mock.emitThreadStatus(sessionId, false);
		const res = await promptP;
		expect(res.stopReason).toBe("cancelled");
	});
});

describe("BoundAcpAgent.setSessionConfigOption", () => {
	it("switches the model used for later prompts", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);
		if (!agentProxy.setSessionConfigOption) {
			throw new Error("setSessionConfigOption not implemented");
		}

		const response = await agentProxy.setSessionConfigOption({
			sessionId,
			configId: "model",
			value: "model-alt",
		});

		expect(response.configOptions[0]).toMatchObject({
			id: "model",
			currentValue: "model-alt",
		});

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
		await flush();
		expect(mock.calls.sendMessage).toEqual([
			{ threadId: sessionId, content: "hello", modelId: "model-alt" },
		]);
		mock.emitThreadStatus(sessionId, true);
		mock.emitThreadStatus(sessionId, false);
		await promptP;
	});

	it("switches the session mode and echoes it back as the current value", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);
		if (!agentProxy.setSessionConfigOption) {
			throw new Error("setSessionConfigOption not implemented");
		}

		const response = await agentProxy.setSessionConfigOption({
			sessionId,
			configId: "mode",
			value: "bypassPermissions",
		});

		const modeOption = response.configOptions.find((option) => option.id === "mode");
		expect(modeOption).toMatchObject({
			id: "mode",
			category: "mode",
			currentValue: "bypassPermissions",
		});
		// The model option still rides alongside, unchanged.
		expect(response.configOptions.find((option) => option.id === "model")).toBeDefined();
	});

	it("rejects an unknown mode value", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);
		if (!agentProxy.setSessionConfigOption) {
			throw new Error("setSessionConfigOption not implemented");
		}

		const err = await rejectionOf(
			agentProxy.setSessionConfigOption({
				sessionId,
				configId: "mode",
				value: "nonsense-mode",
			}),
		);
		expect(err).toBeDefined();
	});
});

describe("BoundAcpAgent.closeSession", () => {
	it("cancels active work and releases the thread subscription", async () => {
		const mock = mockBoundClient();
		const { agentProxy, sessionId } = await newSession(mock);
		if (!agentProxy.closeSession) throw new Error("closeSession not implemented");

		const promptP = agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "long task" }] });
		await flush();
		mock.emitThreadStatus(sessionId, true);

		await agentProxy.closeSession({ sessionId });

		expect(mock.calls.cancelThread).toContain(sessionId);
		expect(mock.calls.unsubscribe).toContain(sessionId);
		const err = await rejectionOf(
			agentProxy.prompt({ sessionId, prompt: [{ type: "text", text: "after close" }] }),
		);
		expect(String(err)).toContain("Unknown session");

		mock.emitThreadStatus(sessionId, false);
		expect((await promptP).stopReason).toBe("cancelled");
	});
});

describe("BoundAcpAgent daemon-side tool calls", () => {
	it("surfaces native tool_use as tool_call/update and closes at turn end", async () => {
		const mock = mockBoundClient();
		const { agentProxy, recording, sessionId } = await newSession(mock);

		const promptP = agentProxy.prompt({
			sessionId,
			prompt: [{ type: "text", text: "use a tool" }],
		});
		await flush();
		mock.emitThreadStatus(sessionId, true);

		const chunks: WsStreamChunk[] = [
			{ type: "tool_use_start", id: "tu-1", name: "memory" },
			{ type: "tool_use_args", id: "tu-1", partial_json: '{"action":' },
			{ type: "tool_use_args", id: "tu-1", partial_json: '"store"}' },
			{ type: "tool_use_end", id: "tu-1" },
		];
		for (const c of chunks) mock.emitStreamChunk(sessionId, c);
		await flush();
		mock.emitThreadStatus(sessionId, false);
		await promptP;

		const toolCallUpdates = recording.notifications.filter(
			(n) =>
				n.update.sessionUpdate === "tool_call" || n.update.sessionUpdate === "tool_call_update",
		);
		const created = toolCallUpdates.find((n) => n.update.sessionUpdate === "tool_call");
		expect(created).toBeDefined();
		// The ACP id is namespaced per turn (Responses-API ids reset per request);
		// resolve the minted id rather than asserting the raw stream id "tu-1".
		const toolCallId = (created?.update as { toolCallId: string }).toolCallId;
		expect(toolCallId.startsWith("tu-1")).toBe(true);
		// No permission prompt for daemon-side tools.
		expect(recording.permissionRequests.length).toBe(0);
		// Closed completed by turn end.
		const completed = toolCallUpdates.some(
			(n) =>
				n.update.sessionUpdate === "tool_call_update" &&
				(n.update as { toolCallId: string; status?: string }).toolCallId === toolCallId &&
				(n.update as { status?: string }).status === "completed",
		);
		expect(completed).toBe(true);
	});
});

describe("BoundAcpAgent.loadSession", () => {
	it("replays history as session/update notifications", async () => {
		const mock = mockBoundClient();
		const history: Message[] = [msg("1", "user", "hi"), msg("2", "assistant", "hello")];
		mock.setMessages(history);

		const { agentProxy, recording } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		if (!agentProxy.loadSession) throw new Error("loadSession not implemented");
		await agentProxy.loadSession({ sessionId: "existing-thread", cwd: "/work", mcpServers: [] });

		const kinds = recording.notifications.map((n) => n.update.sessionUpdate);
		expect(kinds).toEqual(["user_message_chunk", "agent_message_chunk"]);
	});

	it("replays an interrupted call as failed when an earlier round reused its id", async () => {
		const mock = mockBoundClient();
		const content = '[{"type":"tool_use","id":"0","name":"read","input":{}}]';
		mock.setMessages([
			msg("1", "tool_call", content),
			{ ...msg("2", "tool_result", "done"), tool_name: "0" },
			msg("3", "tool_call", content),
		]);
		const { agentProxy, recording } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		if (!agentProxy.loadSession) throw new Error("loadSession not implemented");
		await agentProxy.loadSession({ sessionId: "existing-thread", cwd: "/work", mcpServers: [] });
		const calls = recording.notifications.flatMap(({ update }) =>
			update.sessionUpdate === "tool_call" ? [[update.toolCallId, update.status]] : [],
		);
		expect(calls).toEqual([
			["0-r1", "completed"],
			["0-r2", "failed"],
		]);
	});

	it("adopts the thread's most recently-used model as the session model", async () => {
		const mock = mockBoundClient();
		mock.setMessages([
			msg("1", "user", "hi"),
			{ ...msg("2", "assistant", "hello"), model_id: "model-alt" },
			msg("3", "user", "thanks"),
		]);

		const { agentProxy } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		if (!agentProxy.loadSession) throw new Error("loadSession not implemented");
		const res = await agentProxy.loadSession({
			sessionId: "existing-thread",
			cwd: "/work",
			mcpServers: [],
		});

		// The load response advertises the thread's model as the current value —
		// the agent is the source of truth during session resumption.
		const modelOption = res.configOptions?.find((option) => option.id === "model");
		expect(modelOption).toMatchObject({ type: "select", currentValue: "model-alt" });

		// And subsequent prompts ride that model.
		const promptP = agentProxy.prompt({
			sessionId: "existing-thread",
			prompt: [{ type: "text", text: "continue" }],
		});
		await flush();
		expect(mock.calls.sendMessage).toEqual([
			{ threadId: "existing-thread", content: "continue", modelId: "model-alt" },
		]);
		mock.emitThreadStatus("existing-thread", true);
		mock.emitStreamChunk("existing-thread", { type: "text", content: "ok" });
		await flush();
		mock.emitThreadStatus("existing-thread", false);
		await promptP;
	});

	it("keeps the configured model when history carries none, or an unknown one", async () => {
		const mock = mockBoundClient();
		mock.setMessages([msg("1", "user", "hi"), msg("2", "assistant", "hello")]);

		const { agentProxy } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		if (!agentProxy.loadSession) throw new Error("loadSession not implemented");
		const res = await agentProxy.loadSession({
			sessionId: "existing-thread",
			cwd: "/work",
			mcpServers: [],
		});
		const modelOption = res.configOptions?.find((option) => option.id === "model");
		expect(modelOption).toMatchObject({ type: "select", currentValue: "model-default" });

		// A model that has since left the roster must not be adopted either:
		// prompts would fail daemon-side on an unknown alias.
		const mock2 = mockBoundClient();
		mock2.setMessages([{ ...msg("2", "assistant", "hello"), model_id: "model-retired" }]);
		const harness2 = makeAcpHarness(mock2);
		await harness2.agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		const res2 = await harness2.agentProxy.loadSession?.({
			sessionId: "existing-thread",
			cwd: "/work",
			mcpServers: [],
		});
		const modelOption2 = res2?.configOptions?.find((option) => option.id === "model");
		expect(modelOption2).toMatchObject({ type: "select", currentValue: "model-default" });

		const promptP = harness2.agentProxy.prompt({
			sessionId: "existing-thread",
			prompt: [{ type: "text", text: "continue" }],
		});
		await flush();
		// No modelId key at all — the daemon default applies, not the retired alias.
		expect(mock2.calls.sendMessage).toEqual([{ threadId: "existing-thread", content: "continue" }]);
		mock2.emitThreadStatus("existing-thread", true);
		mock2.emitStreamChunk("existing-thread", { type: "text", content: "ok" });
		await flush();
		mock2.emitThreadStatus("existing-thread", false);
		await promptP;
	});
});

// ---- helpers ----

function msg(id: string, role: Message["role"], content: string): Message {
	return {
		id,
		thread_id: "existing-thread",
		role,
		content,
		model_id: null,
		tool_name: null,
		created_at: new Date(0).toISOString(),
		modified_at: null,
		host_origin: "",
		deleted: 0,
		exit_code: null,
		metadata: null,
	};
}

describe("BoundAcpAgent model option display names (#423)", () => {
	it("labels each model with its display name and keeps the id as the value", async () => {
		const mock = mockBoundClient();
		mock.models.models.push({
			id: "copilot-gemini-4-neon",
			provider: "copilot",
			host: "local",
			via: "local",
			status: "local",
			display_name: "Gemini 4 Neon",
		});
		mock.models.models.push({
			id: "legacy-model",
			provider: "ollama",
			host: "local",
			via: "local",
			status: "local",
		});
		const { agentProxy } = makeAcpHarness(mock);
		await agentProxy.initialize({ protocolVersion: PROTOCOL_VERSION });
		const session = await agentProxy.newSession({ cwd: "/work", mcpServers: [] });
		const modelOption = session.configOptions?.find((option) => option.id === "model");
		if (modelOption?.type !== "select") throw new Error("no model option");
		const options = modelOption.options as Array<{
			value: string;
			name: string;
			description?: string;
		}>;
		const byValue = new Map(options.map((option) => [option.value, option]));

		expect(byValue.get("copilot-gemini-4-neon")).toEqual({
			value: "copilot-gemini-4-neon",
			name: "Gemini 4 Neon",
			description: "copilot-gemini-4-neon · copilot via local",
		});
		expect(byValue.get("model-alt")?.name).toBe("Model Alt");
		// An older server without display_name falls back to the id.
		expect(byValue.get("legacy-model")).toEqual({
			value: "legacy-model",
			name: "legacy-model",
			description: "ollama via local",
		});
		// Only the id-only fallback may echo the internal id as its label.
		for (const option of options) {
			if (option.value !== "legacy-model") expect(option.name).not.toBe(option.value);
		}
	});
});

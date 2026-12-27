/**
 * A cancelled prompt while a scheduled run stays live on the thread (#981): no
 * idle status arrives when the cancelled turn ends, because the thread is busy.
 */

import { describe, expect, it } from "bun:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import type { CancelResult } from "@bound/client";
import { AcpSession, type AcpSessionDeps } from "../session";

type Permission = Awaited<ReturnType<AcpSessionDeps["conn"]["requestPermission"]>>;

function setup() {
	const updates: SessionNotification["update"][] = [];
	const errors: string[] = [];
	const permissions: Array<(answer: Permission) => void> = [];
	const state = {
		accept: true,
		cancel: async (): Promise<void> => {},
		/** What the daemon adds to its answer. */
		result: {} as Partial<CancelResult>,
	};
	const session = new AcpSession({
		sessionId: "t1",
		cwd: "/work",
		hostname: "h",
		shell: { toolName: "boundless_bash" } as AcpSessionDeps["shell"],
		conn: {
			sessionUpdate: async (params) => void updates.push(params.update),
			requestPermission: (_params, options) =>
				new Promise((resolve, reject) => {
					permissions.push(resolve);
					options?.cancellationSignal?.addEventListener("abort", () =>
						reject(new Error("request withdrawn")),
					);
				}),
		},
		client: {
			sendMessage: () => state.accept,
			cancelThread: async (threadId: string) => {
				await state.cancel();
				return { cancelled: true as const, thread_id: threadId, ...state.result };
			},
		} as unknown as AcpSessionDeps["client"],
		toolHandlers: new Map(),
		clientToolNames: new Set(["boundless_read"]),
		modelId: null,
		logger: {
			info: () => {},
			warn: () => {},
			error: (event: string) => errors.push(event),
		} as unknown as AcpSessionDeps["logger"],
	});
	/** Start a prompt; `outcome()` is its stop reason, its error, or "open". */
	const prompt = (text: string) => {
		let outcome = "open";
		session.runPrompt(text).then(
			(response) => {
				outcome = response.stopReason;
			},
			(error: unknown) => {
				outcome = `error: ${error instanceof Error ? error.message : String(error)}`;
			},
		);
		return () => outcome;
	};
	const text = () =>
		updates
			.map((u) =>
				u.sessionUpdate === "agent_message_chunk" && u.content.type === "text"
					? u.content.text
					: "",
			)
			.join("");
	return { session, state, updates, errors, permissions, prompt, text };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("AcpSession cancel while a scheduled run is live", () => {
	it("resolves the prompt once the daemon has taken the cancel, without an idle status", async () => {
		const { session, prompt } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		await flush();
		expect(first()).toBe("cancelled");
	});

	it("keeps the cancelled turn's late idle, text and alert out of the next prompt", async () => {
		const { session, prompt, text } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		const second = prompt("two");
		await session.handleStreamChunk({ type: "text", content: "stale" });
		session.handleAlert("stale alert");
		session.handleThreadStatus(false);
		await flush();
		expect(first()).toBe("cancelled");
		expect(second()).toBe("open");

		session.handleThreadStatus(true);
		await session.handleStreamChunk({ type: "text", content: "fresh" });
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");
		expect(text()).toBe("fresh");
	});

	it("does not let a late alert fail a next prompt that produces no text", async () => {
		const { session, prompt } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		const second = prompt("two");
		session.handleAlert("stale alert");
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");
	});

	it("drops late text after the prompt was answered, and shows a later turn's", async () => {
		const { session, prompt, text } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		await session.handleStreamChunk({ type: "text", content: "stale" });
		session.handleThreadStatus(true);
		await session.handleStreamChunk({ type: "text", content: "from another client" });
		expect(text()).toBe("from another client");
	});

	it("settles as cancelled and says so when the cancel request fails", async () => {
		const { session, state, prompt, errors, text } = setup();
		state.cancel = async () => {
			throw new Error("socket closed");
		};
		const first = prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		await flush();
		expect(first()).toBe("cancelled");
		expect(errors).toContain("acp_cancel_failed");
		expect(text()).toContain("may still be running");
	});

	it("settles the first prompt when the next starts before the cancel returns", async () => {
		const { session, state, prompt } = setup();
		const open = Promise.withResolvers<void>();
		state.cancel = () => open.promise;
		const first = prompt("one");
		session.handleThreadStatus(true);
		const cancelling = session.cancel();
		const second = prompt("two");
		await flush();
		expect(first()).toBe("cancelled");
		open.resolve();
		await cancelling;
		await flush();
		expect(second()).toBe("open");
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");
	});

	it("settles a prompt that is replaced without a cancel", async () => {
		const { session, prompt } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		const second = prompt("two");
		await flush();
		expect(first()).toBe("cancelled");
		expect(second()).toBe("open");
	});

	it("leaves the open prompt alone when the next one is not accepted", async () => {
		const { session, state, prompt } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		state.accept = false;
		const second = prompt("two");
		await flush();
		expect(second()).toContain("Not connected");
		expect(first()).toBe("open");
		session.handleThreadStatus(false);
		await flush();
		expect(first()).toBe("end_turn");
	});

	it("does not let the cancelled turn's permission request hold or cancel the next prompt", async () => {
		const { session, prompt, permissions } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		const oldCall = session.handleToolCall({
			call_id: "call_1",
			thread_id: "t1",
			tool_name: "boundless_read",
			arguments: { file_path: "a.txt" },
		});
		await flush();
		expect(permissions).toHaveLength(1);
		await session.cancel();

		const second = prompt("two");
		session.handleThreadStatus(true);
		permissions[0]?.({ outcome: { outcome: "cancelled" } });
		await oldCall;
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");

		const third = prompt("three");
		session.handleThreadStatus(true);
		session.handleToolCall({
			call_id: "call_1",
			thread_id: "t1",
			tool_name: "boundless_read",
			arguments: { file_path: "a.txt" },
		});
		await flush();
		await session.cancel();
		const fourth = prompt("four");
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(third()).toBe("cancelled");
		expect(fourth()).toBe("end_turn");
	});
});

/** A client tool call on the test thread. */
const readCall = (callId = "call_1") => ({
	call_id: callId,
	thread_id: "t1",
	tool_name: "boundless_read",
	arguments: { file_path: "a.txt" },
});

describe("AcpSession client calls belong to their own turn (#986)", () => {
	it("does not hold the next prompt for a call that arrived after the cancel", async () => {
		const { session, prompt, permissions } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		void session.handleToolCall(readCall());
		await flush();
		expect(permissions).toHaveLength(1);

		const second = prompt("two");
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");
	});

	it("does not cancel the next prompt when a late call's request is dismissed", async () => {
		const { session, prompt, permissions } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		await session.cancel();
		const second = prompt("two");
		const late = session.handleToolCall(readCall());
		await flush();
		permissions[0]?.({ outcome: { outcome: "cancelled" } });
		await late;
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(second()).toBe("end_turn");
	});

	it("still holds a prompt for its own open request", async () => {
		const { session, prompt, permissions } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		const call = session.handleToolCall(readCall());
		session.handleThreadStatus(false);
		await flush();
		expect(first()).toBe("open");
		permissions[0]?.({ outcome: { outcome: "selected", optionId: "reject_once" } });
		await call;
		expect(first()).toBe("open");
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(first()).toBe("end_turn");
	});

	it("settles when another client cancels the thread while a request is open", async () => {
		const { session, prompt } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		void session.handleToolCall(readCall());
		await flush();
		session.handleThreadStatus(false);
		session.handleToolCancel("call_1", "dispatch_expired");
		await flush();
		expect(first()).toBe("open");
		session.handleToolCancel("call_1", "thread_canceled");
		await flush();
		expect(first()).toBe("cancelled");

		// The same frame again must not touch the next prompt.
		const second = prompt("two");
		session.handleToolCancel("call_1", "thread_canceled");
		await flush();
		expect(second()).toBe("open");
	});

	it("ignores a cancel that names another call with the same ID (#1012)", async () => {
		const { session, prompt } = setup();
		const first = prompt("one");
		session.handleThreadStatus(true);
		void session.handleToolCall({ ...readCall(), entry_id: "row-2" });
		await flush();
		session.handleToolCancel("call_1", "thread_canceled", "row-1");
		await flush();
		expect(first()).toBe("open");
		session.handleToolCancel("call_1", "thread_canceled", "row-2");
		await flush();
		expect(first()).toBe("cancelled");
	});

	it("withdraws the request when the daemon cancels the call", async () => {
		const { session, prompt, errors } = setup();
		prompt("one");
		session.handleThreadStatus(true);
		const daemon = new AbortController();
		let result = "open";
		void session.handleToolCall(readCall(), daemon.signal).then((r) => {
			result = String(r.content);
		});
		await flush();
		daemon.abort();
		await flush();
		expect(result).toBe("Tool call cancelled by the daemon");
		expect(errors).toEqual([]);
	});
});

describe("AcpSession after a failed cancel (#986)", () => {
	async function failedCancel() {
		const t = setup();
		t.state.cancel = async () => {
			throw new Error("socket closed");
		};
		t.prompt("one");
		t.session.handleThreadStatus(true);
		await t.session.cancel();
		t.updates.length = 0;
		return t;
	}

	it("shows the text that still arrives", async () => {
		const { session, text } = await failedCancel();
		await session.handleStreamChunk({ type: "text", content: "still going" });
		expect(text()).toBe("still going");
	});

	it("keeps that text and its calls out of the next prompt", async () => {
		const { session, prompt, text } = await failedCancel();
		const second = prompt("two");
		await session.handleStreamChunk({ type: "text", content: "stale" });
		session.handleAlert("stale alert");
		void session.handleToolCall(readCall());
		session.handleThreadStatus(true);
		await session.handleStreamChunk({ type: "text", content: "fresh" });
		session.handleThreadStatus(false);
		await flush();
		expect(text()).toBe("fresh");
		expect(second()).toBe("end_turn");
	});

	it("can be retried, and says so again when the retry fails", async () => {
		const { session, state, text } = await failedCancel();
		await session.cancel();
		expect(text()).toContain("may still be running");
		let reached = 0;
		state.cancel = async () => void reached++;
		await session.cancel();
		expect(reached).toBe(1);
		const before = text();
		await session.handleStreamChunk({ type: "text", content: "late" });
		expect(text()).toBe(before);
	});

	it("says the text is hidden when the next prompt was sent before the request failed", async () => {
		const { session, state, prompt, text } = setup();
		const open = Promise.withResolvers<void>();
		state.cancel = () => open.promise;
		prompt("one");
		session.handleThreadStatus(true);
		const cancelling = session.cancel();
		const second = prompt("two");
		open.reject(new Error("socket closed"));
		await cancelling;
		expect(text()).toContain("hidden");
		expect(second()).toBe("open");
	});
});

describe("AcpSession says what a cancel did not stop (#993)", () => {
	async function cancelWith(result: Partial<CancelResult>) {
		const t = setup();
		t.state.result = result;
		const first = t.prompt("one");
		t.session.handleThreadStatus(true);
		await t.session.cancel();
		await flush();
		expect(first()).toBe("cancelled");
		return t;
	}

	it("tells the client when no run was stopped", async () => {
		const { text } = await cancelWith({ run_stopped: false });
		expect(text()).toContain("No run was stopped on this host");
	});

	it("tells it when only a background tool was stopped", async () => {
		const { text } = await cancelWith({ run_stopped: true, stopped: ["background_tool"] });
		expect(text()).toContain("Background tools were stopped");
		expect(text()).toContain("No run was stopped on this host");
	});

	it("tells it when the cancel was incomplete", async () => {
		const { text } = await cancelWith({
			run_stopped: true,
			stopped: ["run"],
			failed_steps: ["queued_work"],
		});
		expect(text()).toContain("may still run");
	});

	it("says nothing when a run was stopped, or when an older daemon omits the field", async () => {
		for (const result of [{}, { run_stopped: true }, { run_stopped: true, stopped: ["run"] }])
			expect((await cancelWith(result as Partial<CancelResult>)).text()).toBe("");
	});

	it("says nothing when the session closes, or inside a prompt sent meanwhile", async () => {
		const closing = setup();
		closing.state.result = { run_stopped: false };
		await closing.session.close();
		expect(closing.text()).toBe("");

		const { session, state, prompt, text } = setup();
		state.result = { run_stopped: false };
		const open = Promise.withResolvers<void>();
		state.cancel = () => open.promise;
		prompt("one");
		session.handleThreadStatus(true);
		const cancelling = session.cancel();
		const second = prompt("two");
		open.resolve();
		await cancelling;
		await flush();
		expect(text()).toBe("");
		expect(second()).toBe("open");
	});
});

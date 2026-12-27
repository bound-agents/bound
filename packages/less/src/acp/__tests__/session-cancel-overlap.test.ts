/**
 * A cancelled prompt while a scheduled run stays live on the thread (#981): no
 * idle status arrives when the cancelled turn ends, because the thread is busy.
 */

import { describe, expect, it } from "bun:test";
import type { SessionNotification } from "@agentclientprotocol/sdk";
import { AcpSession, type AcpSessionDeps } from "../session";

type Permission = Awaited<ReturnType<AcpSessionDeps["conn"]["requestPermission"]>>;

function setup() {
	const updates: SessionNotification["update"][] = [];
	const errors: string[] = [];
	const permissions: Array<(answer: Permission) => void> = [];
	const state = { accept: true, cancel: async (): Promise<void> => {} };
	const session = new AcpSession({
		sessionId: "t1",
		cwd: "/work",
		hostname: "h",
		shell: { toolName: "boundless_bash" } as AcpSessionDeps["shell"],
		conn: {
			sessionUpdate: async (params) => void updates.push(params.update),
			requestPermission: () => new Promise((resolve) => permissions.push(resolve)),
		},
		client: {
			sendMessage: () => state.accept,
			cancelThread: async (threadId: string) => {
				await state.cancel();
				return { cancelled: true as const, thread_id: threadId };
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

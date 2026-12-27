import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerManager } from "../mcp/manager";
import { type CancelDeps, CancelStateMachine } from "../session/cancel";
import { App } from "../tui/App";
import { useCancelHandler } from "../tui/hooks/useCancelHandler";

/** Counts ticks, because these tests hold `Date.now` still. */
async function waitFor(ready: () => boolean, { message }: { message: string }) {
	for (let tick = 0; !ready(); tick++) {
		if (tick > 400) throw new Error(`timed out waiting for ${message}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const CTRL_C = "\x03";

function eventClient() {
	const listeners = new Map<string, Set<(data: unknown) => void>>();
	const client = {
		listThreads: vi.fn().mockResolvedValue([]),
		listModels: vi.fn().mockResolvedValue({ models: [], default: "" }),
		subscribe: vi.fn(),
		onToolCall: vi.fn(),
		sendMessage: vi.fn().mockReturnValue(true),
		connectionState: "connected",
		cancelThread: vi.fn(async () => {}),
		on: (event: string, handler: (data: unknown) => void) => {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)?.add(handler);
		},
		off: (event: string, handler: (data: unknown) => void) => {
			listeners.get(event)?.delete(handler);
		},
	};
	return {
		client,
		listening: () => (listeners.get("thread:status")?.size ?? 0) > 0,
		status: (active: boolean) => {
			for (const handler of listeners.get("thread:status") ?? []) {
				handler({ thread_id: "t1", active });
			}
		},
	};
}

/** A scheduled run stays live on the thread throughout, so no idle frame arrives (#981). */
describe("Ctrl-C while a scheduled run is live", () => {
	let restoreClock: (() => void) | undefined;
	afterEach(() => {
		restoreClock?.();
		restoreClock = undefined;
	});

	/** The real hook and state machine; `log` holds what each press did. */
	async function mount() {
		let now = 1_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		restoreClock = () => clock.mockRestore();
		const events = eventClient();
		const log: string[] = [];
		events.client.cancelThread = vi.fn(async () => {
			log.push("cancel");
		});
		let machine: CancelStateMachine | undefined;
		function Harness() {
			machine = useCancelHandler({
				client: events.client as unknown as BoundClient,
				threadId: "t1",
				abortAll: () => {},
				dismissModal: () => false,
				showHint: () => log.push("hint"),
				onGracefulExit: async () => {
					log.push("exit");
				},
			}).stateMachine;
			return React.createElement(Text, null, "ok");
		}
		const view = render(React.createElement(Harness));
		await waitFor(events.listening, { message: "status listener" });
		return {
			...events,
			log,
			press: async (afterMs: number) => {
				now += afterMs;
				await machine?.onCtrlC();
			},
			unmount: view.unmount,
		};
	}

	it("cancels the next turn when it is pressed again after the exit window", async () => {
		const t = await mount();
		t.status(true);
		await t.press(0);
		t.status(true);
		await t.press(5_000);
		expect(t.log).toEqual(["cancel", "cancel"]);
		await t.press(1_000);
		expect(t.log).toEqual(["cancel", "cancel", "exit"]);
		t.unmount();
	});

	it("still exits on a double press when an active frame lands between the presses", async () => {
		const t = await mount();
		t.status(true);
		await t.press(0);
		t.status(true);
		await t.press(1_000);
		expect(t.log).toEqual(["cancel", "exit"]);
		t.unmount();
	});

	it("still exits after the hint when an active frame lands between the presses", async () => {
		const t = await mount();
		t.status(true);
		await t.press(0);
		await t.press(5_000);
		t.status(true);
		await t.press(1_000);
		expect(t.log).toEqual(["cancel", "hint", "exit"]);
		t.unmount();
	});

	it("cancels a correction sent within the exit window", async () => {
		const events = eventClient();
		const mcpManager = {
			getServerStates: () => new Map(),
			getRunningTools: () => new Map(),
			ensureAllEnabled: () => {},
		} as unknown as McpServerManager;
		const { stdin, lastFrame, unmount } = render(
			React.createElement(App, {
				client: events.client as unknown as BoundClient,
				threadId: "t1",
				configDir: "/config",
				cwd: "/work",
				hostname: "localhost",
				mcpManager,
				mcpConfigs: [],
				logger: { info: () => {}, error: () => {} } as never,
				initialMessages: [],
				model: "gpt-4",
				toolHandlers: new Map(),
			}),
		);
		await waitFor(() => (lastFrame() ?? "").includes("gpt-4"), { message: "chat view" });
		// Hold the clock still, so every press is inside the window.
		const clock = spyOn(Date, "now").mockReturnValue(Date.now());
		restoreClock = () => clock.mockRestore();
		events.status(true);
		stdin.write(CTRL_C);
		await waitFor(() => events.client.cancelThread.mock.calls.length === 1, { message: "cancel" });
		stdin.write("fix");
		await waitFor(() => (lastFrame() ?? "").includes("fix"), { message: "typed text" });
		stdin.write("\r");
		await waitFor(() => events.client.sendMessage.mock.calls.length === 1, { message: "send" });
		events.status(true);
		stdin.write(CTRL_C);
		await waitFor(() => events.client.cancelThread.mock.calls.length === 2, {
			message: "second cancel",
		});
		expect(events.client.cancelThread).toHaveBeenCalledTimes(2);
		unmount();
	});
});

describe("CancelStateMachine while the cancel request is open", () => {
	function machine(cancelThread: CancelDeps["cancelThread"]) {
		const log: string[] = [];
		const sm = new CancelStateMachine(
			"t1",
			{
				cancelThread: async (id) => {
					log.push("cancel");
					await cancelThread(id);
				},
				abortInFlightTools: () => {},
				gracefulExit: async () => void log.push("exit"),
				dismissModal: () => false,
				showHint: () => log.push("hint"),
			},
			() => 10_000,
		);
		sm.turnActive = true;
		return { sm, log };
	}

	it("cancels the next turn when the idle frame overtakes the response", async () => {
		const open = Promise.withResolvers<void>();
		const { sm, log } = machine(() => open.promise);
		const first = sm.onCtrlC();
		sm.resetTurn();
		open.resolve();
		await first;
		sm.turnActive = true;
		await sm.onCtrlC();
		expect(log).toEqual(["cancel", "cancel"]);
	});

	it("cancels again after a request that failed", async () => {
		let fail = true;
		const { sm, log } = machine(async () => {
			if (fail) throw new Error("offline");
		});
		await expect(sm.onCtrlC()).rejects.toThrow("offline");
		fail = false;
		await sm.onCtrlC();
		expect(log).toEqual(["cancel", "cancel"]);
	});
});

import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import { Text } from "ink";
import { render } from "ink-testing-library";
import React from "react";
import { installFatalProcessHandlers } from "../boundless";
import type { McpServerManager } from "../mcp/manager";
import { type CancelDeps, CancelStateMachine } from "../session/cancel";
import { App } from "../tui/App";
import { STOP_SENT_HINT, useCancelHandler } from "../tui/hooks/useCancelHandler";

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
				// The "Stop sent" hint before each request (#1077) is not part of the press sequence.
				showHint: (message: string) => {
					if (message !== STOP_SENT_HINT) log.push("hint");
				},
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

	/** The real App. */
	async function mountApp() {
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
		return { events, stdin, lastFrame, unmount };
	}

	it("shows a failed cancel, stays open and cancels again on a later press (#986)", async () => {
		// Before mounting: the state machine takes its clock when it is built.
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		restoreClock = () => clock.mockRestore();
		const { events, stdin, lastFrame, unmount } = await mountApp();
		const fatal: string[] = [];
		const uninstall = installFatalProcessHandlers({
			logger: { error: (event) => void fatal.push(event) },
			threadId: null,
			configDir: "/config",
			terminalTitle: { restore: () => {} },
			writeStderr: () => {},
			fatalExit: async () => void fatal.push("exit"),
		});
		try {
			await waitFor(() => (lastFrame() ?? "").includes("gpt-4"), { message: "chat view" });
			events.client.cancelThread.mockRejectedValueOnce(new Error("daemon offline"));
			events.status(true);
			stdin.write(CTRL_C);
			await waitFor(() => fatal.length > 0 || (lastFrame() ?? "").includes("daemon offline"), {
				message: "the error",
			});
			expect(fatal).toEqual([]);
			expect(lastFrame()).toContain("Cancel failed");
			now += 3_000;
			stdin.write(CTRL_C);
			await waitFor(() => events.client.cancelThread.mock.calls.length === 2, {
				message: "the retry",
			});
		} finally {
			uninstall();
			unmount();
		}
	});

	it("cancels a correction sent within the exit window", async () => {
		const { events, stdin, lastFrame, unmount } = await mountApp();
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
		const time = { now: 10_000 };
		const sm = new CancelStateMachine(
			"t1",
			{
				cancelThread: async (id) => {
					log.push("cancel");
					return cancelThread(id);
				},
				abortInFlightTools: () => {},
				gracefulExit: async () => void log.push("exit"),
				dismissModal: () => false,
				showHint: () => log.push("hint"),
				showError: (message) => log.push(message.includes("offline") ? "error" : message),
			},
			() => time.now,
		);
		sm.turnActive = true;
		return { sm, log, time };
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
		const { sm, log, time } = machine(async () => {
			if (fail) throw new Error("offline");
		});
		await sm.onCtrlC();
		fail = false;
		time.now += 2_000;
		await sm.onCtrlC();
		expect(log).toEqual(["cancel", "error", "cancel"]);
	});

	it("exits on a double press even when each cancel fails at once (#986)", async () => {
		const { sm, log, time } = machine(async () => {
			throw new Error("offline");
		});
		await sm.onCtrlC();
		time.now += 200;
		await sm.onCtrlC();
		expect(log).toEqual(["cancel", "error", "exit"]);
	});

	for (const ended of [false, true]) {
		it(`retries a cancel that was only partly done, ${ended ? "after" : "before"} the turn ends (#993)`, async () => {
			let complete = false;
			const { sm, log, time } = machine((async () => complete) as never);
			await sm.onCtrlC();
			if (ended) sm.resetTurn();
			time.now += 2_000;
			complete = true;
			await sm.onCtrlC();
			sm.resetTurn();
			time.now += 2_000;
			await sm.onCtrlC();
			expect(log).toEqual(["cancel", "cancel", "hint"]);
		});
	}

	it("exits on a double press after a partly done cancel (#986, #993)", async () => {
		const { sm, log, time } = machine((async () => false) as never);
		await sm.onCtrlC();
		time.now += 200;
		await sm.onCtrlC();
		expect(log).toEqual(["cancel", "exit"]);
	});

	it("does not report a failure once the turn has ended (#986)", async () => {
		const open = Promise.withResolvers<void>();
		const { sm, log } = machine(() => open.promise);
		const first = sm.onCtrlC();
		sm.resetTurn();
		open.reject(new Error("offline"));
		await first;
		expect(log).toEqual(["cancel"]);
	});
});

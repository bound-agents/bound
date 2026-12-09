import { describe, expect, it, mock } from "bun:test";
import { BoundApiError, type BoundClient } from "@bound/client";
import type { Thread } from "@bound/shared";
import { resolveStartupThread } from "../boundless";
import type { AppLogger } from "../logging";
import { DaemonWaitError } from "../session/daemon-readiness";
import { runWorkspaceWorker } from "../workspace/run";

const thread: Thread = { id: "t1", title: "T", created_at: "" } as unknown as Thread;

describe("resolveStartupThread (#533)", () => {
	it("reports Thread not found only for a BoundApiError 404 on --attach", async () => {
		const client = {
			getThread: mock(async () => {
				throw new BoundApiError("missing", 404);
			}),
		} as unknown as BoundClient;
		expect(await resolveStartupThread(client, "abc")).toEqual({
			ok: false,
			message: "Thread not found: abc",
		});
	});

	it("surfaces transport and non-404 failures instead of masking them as not found", async () => {
		const client = {
			getThread: mock(async () => {
				throw new BoundApiError("boom", 500);
			}),
		} as unknown as BoundClient;
		const result = await resolveStartupThread(client, "abc");
		expect(result.ok).toBe(false);
		expect(!result.ok && result.message).toBe("Could not load thread abc: boom");
	});

	it("does not re-POST createThread after a timed-out request", async () => {
		const createThread = mock(() => new Promise<Thread>(() => {}));
		const client = { createThread } as unknown as BoundClient;
		const result = await resolveStartupThread(client, null, 10);
		expect(result.ok).toBe(false);
		expect(!result.ok && result.message).toContain("Timed out creating a thread");
		expect(createThread).toHaveBeenCalledTimes(1);
	});

	it("returns the thread on success", async () => {
		const client = { createThread: mock(async () => thread) } as unknown as BoundClient;
		expect(await resolveStartupThread(client, null)).toEqual({ ok: true, thread });
	});
});

function fakeSignals() {
	const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
	return {
		handlers,
		once: (event: string, fn: (signal: NodeJS.Signals) => void) => {
			handlers.set(event, fn);
		},
		off: (event: string) => {
			handlers.delete(event);
		},
	};
}

const logger = { info: () => {}, warn: () => {}, error: () => {} } as unknown as AppLogger;

function baseOpts(signals: ReturnType<typeof fakeSignals>, statusLines: string[]) {
	const client = {
		connect: mock(async () => {}),
		disconnect: mock(() => {}),
	} as unknown as BoundClient;
	return {
		client,
		opts: {
			repoPath: "/tmp/repo",
			name: "repo",
			idleTtlMs: 1000,
			url: "http://localhost:3001",
			hostname: "h",
			shell: {} as never,
			sandboxSetting: undefined,
			logger,
			signals: signals as never,
			writeStatus: (t: string) => statusLines.push(t),
			createClient: () => client,
		},
	};
}

describe("runWorkspaceWorker readiness (#533)", () => {
	it("wires SIGINT/SIGTERM before the daemon wait and stops cleanly when cancelled mid-wait", async () => {
		const signals = fakeSignals();
		const lines: string[] = [];
		const { client, opts } = baseOpts(signals, lines);
		let sawHandlersDuringWait = false;
		await runWorkspaceWorker({
			...opts,
			waitForDaemon: async (w) => {
				sawHandlersDuringWait = signals.handlers.has("SIGINT") && signals.handlers.has("SIGTERM");
				w.onStatus?.({ phase: "waiting", elapsedMs: 0, lastStatus: "connection refused" });
				w.onStatus?.({ phase: "waiting", elapsedMs: 250, lastStatus: "connection refused" });
				signals.handlers.get("SIGINT")?.("SIGINT");
				expect(w.signal?.aborted).toBe(true);
				throw new DaemonWaitError("cancelled", "cancelled");
			},
		});
		expect(sawHandlersDuringWait).toBe(true);
		expect(lines).toEqual([
			"Waiting up to 2m for Bound daemon at http://localhost:3001 (connection refused)...\n",
		]);
		expect(client.disconnect).toHaveBeenCalled();
		expect(signals.handlers.size).toBe(0);
	});

	it("propagates fatal readiness failures and unwires signals", async () => {
		const signals = fakeSignals();
		const { opts } = baseOpts(signals, []);
		const err = await runWorkspaceWorker({
			...opts,
			waitForDaemon: async () => {
				throw new DaemonWaitError("fatal", "HTTP 401");
			},
		}).catch((e) => e);
		expect((err as Error).message).toBe("HTTP 401");
		expect(signals.handlers.size).toBe(0);
	});
});

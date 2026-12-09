import { describe, expect, it } from "bun:test";
import { installFatalProcessHandlers, shutdownBeforeFatalExit } from "../boundless";

describe("boundless fatal shutdown", () => {
	it("awaits telemetry shutdown before exiting", async () => {
		const calls: string[] = [];
		await shutdownBeforeFatalExit(
			async () => {
				await Promise.resolve();
				calls.push("shutdown");
			},
			(code) => calls.push(`exit:${code}`),
		);
		expect(calls).toEqual(["shutdown", "exit:1"]);
	});

	it("still exits when telemetry shutdown fails", async () => {
		const calls: string[] = [];
		await shutdownBeforeFatalExit(
			async () => {
				calls.push("shutdown");
				throw new Error("export failed");
			},
			(code) => calls.push(`exit:${code}`),
		);
		expect(calls).toEqual(["shutdown", "exit:1"]);
	});
});

type Listener = (error: unknown) => void;

function fakeProcess() {
	const listeners = new Map<string, Set<Listener>>();
	return {
		listeners,
		on(event: string, listener: Listener) {
			if (!listeners.has(event)) listeners.set(event, new Set());
			listeners.get(event)?.add(listener);
		},
		off(event: string, listener: Listener) {
			listeners.get(event)?.delete(listener);
		},
		emit(event: string, error: unknown) {
			for (const l of listeners.get(event) ?? []) l(error);
		},
	};
}

function fatalHarness(overrides: { releaseThrows?: boolean; loggerThrows?: boolean } = {}) {
	const calls: string[] = [];
	const logged: Array<{ event: string; fields: Record<string, unknown> }> = [];
	const target = fakeProcess();
	const uninstall = installFatalProcessHandlers(
		{
			logger: {
				error(event: string, fields: Record<string, unknown> = {}) {
					if (overrides.loggerThrows) throw new Error("EBADF");
					logged.push({ event, fields });
					calls.push(`log:${event}`);
				},
			},
			threadId: "thread-1",
			configDir: "/cfg",
			terminalTitle: { restore: () => calls.push("title") },
			releaseLock: (configDir, threadId) => {
				calls.push(`release:${configDir}:${threadId}`);
				if (overrides.releaseThrows) throw new Error("lock gone");
			},
			writeStderr: () => calls.push("stderr"),
			fatalExit: async () => {
				calls.push("exit");
			},
		},
		target,
	);
	return { calls, logged, target, uninstall };
}

describe("installFatalProcessHandlers", () => {
	it("logs an unhandled rejection, releases the lock, restores the title, then exits", () => {
		const { calls, logged, target } = fatalHarness();
		target.emit("unhandledRejection", new Error("stderr destroyed"));
		expect(calls).toEqual([
			"log:fatal_unhandled_rejection",
			"release:/cfg:thread-1",
			"title",
			"stderr",
			"exit",
		]);
		expect(logged[0]?.fields.threadId).toBe("thread-1");
		expect(logged[0]?.fields.error).toBe("stderr destroyed");
		expect(typeof logged[0]?.fields.stack).toBe("string");
	});

	it("logs an uncaught exception under its own event name", () => {
		const { logged, target } = fatalHarness();
		target.emit("uncaughtException", "plain string");
		expect(logged[0]?.event).toBe("fatal_uncaught_exception");
		expect(logged[0]?.fields).toEqual({ threadId: "thread-1", error: "plain string" });
	});

	it("runs the shutdown once; later fatals are logged only", () => {
		const { calls, target } = fatalHarness();
		target.emit("unhandledRejection", new Error("first"));
		target.emit("uncaughtException", new Error("second"));
		expect(calls.filter((c) => c === "exit")).toHaveLength(1);
		expect(calls.filter((c) => c.startsWith("release"))).toHaveLength(1);
		expect(calls.at(-1)).toBe("log:fatal_uncaught_exception");
	});

	it("keeps going when the logger and lock release throw", () => {
		const { calls, target } = fatalHarness({ loggerThrows: true, releaseThrows: true });
		target.emit("unhandledRejection", new Error("boom"));
		expect(calls).toEqual(["release:/cfg:thread-1", "title", "stderr", "exit"]);
	});

	it("uninstall detaches both listeners", () => {
		const { target, uninstall } = fatalHarness();
		expect(target.listeners.get("uncaughtException")?.size).toBe(1);
		expect(target.listeners.get("unhandledRejection")?.size).toBe(1);
		uninstall();
		expect(target.listeners.get("uncaughtException")?.size).toBe(0);
		expect(target.listeners.get("unhandledRejection")?.size).toBe(0);
	});

	it("a draft session (#541) holds no lock: the shutdown skips the release", () => {
		const calls: string[] = [];
		const target = fakeProcess();
		installFatalProcessHandlers(
			{
				logger: { error: () => {} },
				threadId: () => null,
				configDir: "/cfg",
				terminalTitle: { restore: () => calls.push("title") },
				releaseLock: () => calls.push("release"),
				writeStderr: () => calls.push("stderr"),
				fatalExit: async () => {
					calls.push("exit");
				},
			},
			target,
		);
		target.emit("unhandledRejection", new Error("boom"));
		expect(calls).toEqual(["title", "stderr", "exit"]);
	});
});

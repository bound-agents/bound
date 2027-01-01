import { describe, expect, it } from "bun:test";
import { type BashEventLogger, type BashSpawner, bashToolWithStreaming } from "../bash";
import type { SandboxSpawnResult } from "../sandbox-policy";

// #1109: on a new Windows host the lowbox helper can spend minutes on first-run permission setup
// before `spawn` resolves. A timeout or cancel landing in that window must return promptly, and the
// command must be stopped once the helper hands it over, never left running.

interface FakeSpawn {
	spawner: BashSpawner;
	killed: string[];
	resolvedAt: () => number | undefined;
}

function delayedSpawner(delayMs: number, opts: { exitOnHandover?: boolean } = {}): FakeSpawn {
	const killed: string[] = [];
	let resolvedAt: number | undefined;
	const spawner: BashSpawner = () =>
		new Promise((resolve) => {
			setTimeout(() => {
				resolvedAt = Date.now();
				let closeStdout: () => void = () => {};
				const stdout = new ReadableStream<Uint8Array>({
					start(controller) {
						closeStdout = () => {
							try {
								controller.close();
							} catch {
								// already closed
							}
						};
					},
				});
				let settleExit: (code: number) => void = () => {};
				const exited = new Promise<number>((r) => {
					settleExit = r;
				});
				const proc: SandboxSpawnResult = {
					stdout,
					stderr: null,
					exited,
					pid: 4242,
					kill: (signal) => {
						killed.push(String(signal ?? "SIGTERM"));
						closeStdout();
						settleExit(143);
					},
				};
				if (opts.exitOnHandover) {
					closeStdout();
					settleExit(0);
				}
				resolve({ proc });
			}, delayMs);
		});
	return { spawner, killed, resolvedAt: () => resolvedAt };
}

function spyLogger(): BashEventLogger & {
	events: { event: string; fields?: Record<string, unknown> }[];
} {
	const events: { event: string; fields?: Record<string, unknown> }[] = [];
	return {
		events,
		info: (event, fields) => events.push({ event, fields }),
		warn: (event, fields) => events.push({ event, fields }),
	};
}

const text = (result: { content: { type: string; text?: string }[] }) =>
	result.content.map((c) => c.text ?? "").join("\n");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("bashToolWithStreaming abort during a slow sandbox spawn (#1109)", () => {
	it("returns promptly on a timeout during setup and stops the command once it is handed over", async () => {
		const fake = delayedSpawner(400);
		const logger = spyLogger();
		const started = Date.now();
		const result = await bashToolWithStreaming(
			{ command: "sleep 100", timeout: 50 },
			new AbortController().signal,
			"/",
			{ spawn: fake.spawner, logger },
		);
		expect(Date.now() - started).toBeLessThan(300);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(
			"timed out after 0.05s while the sandbox was still being prepared",
		);
		expect(text(result)).toContain("did not start");
		expect(fake.killed).toEqual([]);

		await sleep(500);
		expect(fake.resolvedAt()).toBeDefined();
		expect(fake.killed[0]).toBe("SIGTERM");
		expect(logger.events.some((e) => e.event === "sandbox_spawn_abandoned")).toBe(true);
	});

	it("returns promptly on a cancel during setup and stops the command once it is handed over", async () => {
		const fake = delayedSpawner(400);
		const controller = new AbortController();
		const started = Date.now();
		const pending = bashToolWithStreaming({ command: "sleep 100" }, controller.signal, "/", {
			spawn: fake.spawner,
		});
		await sleep(20);
		controller.abort();
		const result = await pending;
		expect(Date.now() - started).toBeLessThan(300);
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("cancelled while the sandbox was still being prepared");

		await sleep(500);
		expect(fake.killed[0]).toBe("SIGTERM");
	});

	it("absorbs a spawn that rejects after the caller has already been answered", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const spawner: BashSpawner = () =>
				new Promise((_, reject) => setTimeout(() => reject(new Error("helper failed")), 100));
			const result = await bashToolWithStreaming(
				{ command: "x", timeout: 20 },
				new AbortController().signal,
				"/",
				{ spawn: spawner },
			);
			expect(result.isError).toBe(true);
			await sleep(200);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("logs and reports a slow setup that finishes before the timeout", async () => {
		const fake = delayedSpawner(120, { exitOnHandover: true });
		const logger = spyLogger();
		const result = await bashToolWithStreaming(
			{ command: "echo" },
			new AbortController().signal,
			"/",
			{ spawn: fake.spawner, logger, sandboxSetupNoticeMs: 40 },
		);
		expect(fake.killed).toEqual([]);
		expect(result.isError).toBeUndefined();
		expect(text(result)).toContain("Exit code: 0");
		expect(text(result)).toMatch(/\[sandbox\] Preparing the sandbox took \d+\.\ds/);
		expect(logger.events.find((e) => e.event === "sandbox_setup_pending")?.fields?.waitedMs).toBe(
			40,
		);
		expect(logger.events.some((e) => e.event === "sandbox_setup_slow")).toBe(true);
	});

	it("adds no setup note to a fast spawn", async () => {
		const fake = delayedSpawner(0, { exitOnHandover: true });
		const logger = spyLogger();
		const result = await bashToolWithStreaming(
			{ command: "echo" },
			new AbortController().signal,
			"/",
			{ spawn: fake.spawner, logger },
		);
		expect(text(result)).not.toContain("Preparing the sandbox");
		expect(logger.events.some((e) => e.event.startsWith("sandbox_setup"))).toBe(false);
	});
});

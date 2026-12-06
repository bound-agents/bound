import { describe, expect, it } from "bun:test";
import { timePhase, timeStep, timeStepAsync } from "../phase-timing";

function recordingLogger() {
	const lines: Array<{ level: string; message: string; context?: Record<string, unknown> }> = [];
	return {
		lines,
		logger: {
			info: (message: string, context?: Record<string, unknown>) =>
				lines.push({ level: "info", message, context }),
			warn: (message: string, context?: Record<string, unknown>) =>
				lines.push({ level: "warn", message, context }),
		},
	};
}

describe("phase timing", () => {
	it("timePhase logs start before running and completion with duration_ms", async () => {
		const { lines, logger } = recordingLogger();
		let startedBeforeRun = false;
		const result = await timePhase(logger, "mcp", async () => {
			startedBeforeRun = lines.length === 1;
			await Bun.sleep(5);
			return 42;
		});
		expect(result).toBe(42);
		expect(startedBeforeRun).toBe(true);
		expect(lines.map((l) => l.message)).toEqual(["[startup] mcp: starting", "[startup] mcp: done"]);
		expect(lines[1]?.context?.duration_ms).toBeGreaterThanOrEqual(4);
	});

	it("timePhase logs failure with duration_ms and rethrows", async () => {
		const { lines, logger } = recordingLogger();
		await expect(
			timePhase(logger, "sync", () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(lines[1]).toMatchObject({
			level: "warn",
			message: "[startup] sync: failed",
			context: { phase: "sync", duration_ms: expect.any(Number) },
		});
	});

	it("timeStep and timeStepAsync log one completion line with duration_ms", async () => {
		const { lines, logger } = recordingLogger();
		expect(timeStep(logger, "crash-recovery scan", () => "ok")).toBe("ok");
		expect(await timeStepAsync(logger, "VFS hydration", async () => 7)).toBe(7);
		expect(lines).toEqual([
			{
				level: "info",
				message: "[startup] crash-recovery scan",
				context: { step: "crash-recovery scan", duration_ms: expect.any(Number) },
			},
			{
				level: "info",
				message: "[startup] VFS hydration",
				context: { step: "VFS hydration", duration_ms: expect.any(Number) },
			},
		]);
	});
});

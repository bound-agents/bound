import { expect, spyOn, test } from "bun:test";
import type { Logger } from "@bound/shared";
import { logSlowStep } from "../slow-step";

test("slow steps warn once at the threshold with correlation fields", () => {
	const records: unknown[] = [];
	const logger = { warn: (...args: unknown[]) => records.push(args) } as unknown as Logger;
	using _clock = spyOn(performance, "now").mockReturnValue(200);
	logSlowStep(logger, "slow", "fast", 101);
	logSlowStep(logger, "slow", "audit", 100, { taskId: "task" });
	expect(records).toEqual([["slow", { taskId: "task", step: "audit", durationMs: 100 }]]);
});

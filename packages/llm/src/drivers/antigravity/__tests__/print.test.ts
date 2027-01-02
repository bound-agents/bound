import { describe, expect, it } from "bun:test";
import { classifyAgyPrintOutput, parseAgyPrintResult } from "../print";

const result = (r: Record<string, unknown>) =>
	`${JSON.stringify({ event: "step_update", step_update: { tool_name: "finish" } })}\nnoise\n${JSON.stringify({ event: "result", result: r })}\n`;

const USAGE = {
	input_tokens: 21800,
	output_tokens: 149,
	thinking_tokens: 103,
	cache_read_tokens: 17228,
	total_tokens: 21949,
};

describe("print-mode result (R-ET9, R-ET12)", () => {
	it("reads the last result event, its answer, structured output, and usage", () => {
		const r = parseAgyPrintResult(
			result({ status: "SUCCESS", response: "T", structured_output: { title: "T" }, usage: USAGE }),
		);
		expect(r).toEqual({
			status: "SUCCESS",
			response: "T",
			structured: { title: "T" },
			error: null,
			usage: { input: 21800, output: 149, cacheRead: 17228 },
		});
		expect(parseAgyPrintResult("no events\n")).toBeNull();
		const two = `${result({ status: "ERROR", error: "first" })}${result({ status: "SUCCESS", response: "last" })}`;
		expect(parseAgyPrintResult(two)?.response).toBe("last");
	});
	it("input_tokens is already uncached in agy 1.6.5, so it is taken as is", () => {
		const u = (usage: Record<string, unknown>) =>
			parseAgyPrintResult(result({ status: "SUCCESS", response: "T", usage }))?.usage;
		// Recorded live: a second frame read 10733 tokens from cache on top of 2294 new ones.
		expect(
			u({
				input_tokens: 2294,
				output_tokens: 282,
				thinking_tokens: 172,
				cache_read_tokens: 10733,
				total_tokens: 2576,
			}),
		).toEqual({ input: 2294, output: 282, cacheRead: 10733 });
		expect(u({ input_tokens: -5, cache_read_tokens: 40 })?.input).toBe(0);
	});
});

describe("outcomes (R-ET16, R-ET17)", () => {
	const ok = (r: Record<string, unknown>) => classifyAgyPrintOutput(result(r), 0);

	it("completed with text, or with a structured answer", () => {
		expect(ok({ status: "SUCCESS", response: " hi ", usage: USAGE })).toMatchObject({
			kind: "completed",
			text: " hi ",
			finish: "stop",
		});
		expect(ok({ status: "SUCCESS", response: "", structured_output: { a: 1 } })).toMatchObject({
			kind: "completed",
			structured: { a: 1 },
		});
	});
	it("an empty answer that was neither refused nor cancelled is a route failure", () => {
		expect(ok({ status: "SUCCESS", response: "  \n" })).toMatchObject({ kind: "empty" });
		expect(ok({ status: "SUCCESS", response: "", structured_output: null })).toMatchObject({
			kind: "empty",
		});
	});
	it("maps harness failures to Bound's outcomes", () => {
		const err = (error: string) => ok({ status: "ERROR", error, response: "part" });
		expect(err("A response attempt was blocked by content safety filters").kind).toBe("refused");
		expect(err("RESOURCE_EXHAUSTED: quota").kind).toBe("rate_limited");
		expect(err("QUOTA_EXHAUSTED").kind).toBe("rate_limited");
		expect(err("you are not logged in").kind).toBe("signed_out");
		expect(err("UNAUTHENTICATED").kind).toBe("signed_out");
		expect(err("stopped at MAX_TOKENS")).toMatchObject({
			kind: "completed",
			text: "part",
			finish: "length",
		});
		expect(err("connection reset").kind).toBe("transport");
		expect(ok({ status: "CANCELLED" }).kind).toBe("cancelled");
		expect(ok({ status: "CANCELED" }).kind).toBe("cancelled");
	});
	it("no result event is a transport failure that keeps the exit code", () => {
		expect(classifyAgyPrintOutput("", 3)).toEqual({
			kind: "transport",
			message: "agy printed no result (exit 3)",
		});
	});
	it("a flag error whose help text mentions sign-in is a transport failure, not signed_out", () => {
		for (const line of [
			"Error: flags provided but not defined: -disable-telemetry",
			"Error: flag provided but not defined: -disable-telemetry",
			"Error: unknown flag: --disable-telemetry",
		]) {
			const stderr = `${line}\nUsage: antigravity [flags]\n  login   Sign in to your account\n`;
			expect(classifyAgyPrintOutput("", 2, stderr)).toEqual({
				kind: "transport",
				message: "agy rejected its arguments (exit 2)",
			});
		}
	});
	it("a SUCCESS with an error field and no answer is not completed", () => {
		expect(ok({ status: "SUCCESS", response: "", error: "RESOURCE_EXHAUSTED" }).kind).toBe(
			"rate_limited",
		);
	});
});

import { expect, it } from "bun:test";
import fc from "fast-check";
import { toolCallSignature, toolErrorSignature } from "./loop-guards";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", ":", "\0", "\x01");
const asCall = ([name, argsJson]: readonly [string, string]) => ({
	id: "id",
	name,
	argsJson,
	input: {},
});
const asError = ([name, content]: readonly [string, string]) => ({
	toolCall: { name },
	result: { content, exitCode: 1 },
});

it("frames call names and raw arguments without confusing their boundaries", () => {
	fc.assert(
		fc.property(key, key, key, (name, middle, args) => {
			// Malformed raw arguments are legal here: the pre-execution guard also
			// sees parser-flagged calls, before any attempt to call a tool.
			const left = toolCallSignature([asCall([`${name}:${middle}`, args])]);
			const right = toolCallSignature([asCall([name, `${middle}:${args}`])]);
			expect(left).not.toBe(right);
		}),
		{ numRuns: 60 },
	);
});

it("frames error turns even when a result contains raw control characters", () => {
	fc.assert(
		fc.property(key, key, key, key, (name, content, secondName, secondContent) => {
			const pair = [asError([name, content]), asError([secondName, secondContent])];
			const one = [asError([name, `${content}\x01${secondName}\0${secondContent}`])];
			expect(toolErrorSignature(pair)).not.toBe(toolErrorSignature(one));
		}),
		{ numRuns: 60 },
	);
});

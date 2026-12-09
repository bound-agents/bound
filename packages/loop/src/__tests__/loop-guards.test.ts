import { expect, it } from "bun:test";
import { toolCallSignature, toolErrorSignature } from "../loop-guards";

it("does not mistake a colon in a tool name for the argument separator", () => {
	const call = { id: "1", input: {}, truncated: true };
	expect(toolCallSignature([{ ...call, name: "a:b", argsJson: "c" }])).not.toBe(
		toolCallSignature([{ ...call, name: "a", argsJson: "b:c" }]),
	);
});

it("does not mistake a single error body for two errors", () => {
	const failed = (name: string, content: string) => ({
		toolCall: { name },
		result: { content, exitCode: 1 },
	});
	expect(toolErrorSignature([failed("a", "x\x01b\0y")])).not.toBe(
		toolErrorSignature([failed("a", "x"), failed("b", "y")]),
	);
});

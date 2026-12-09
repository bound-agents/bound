import { expect, test } from "bun:test";
import type { Message } from "@bound/shared";
import { collectToolCallPairing } from "./tool-call-pairing";

test("a result in an earlier tool round does not complete a reused id", () => {
	const call: Message = {
		id: "first",
		thread_id: "fixture",
		role: "tool_call",
		content: '[{"type":"tool_use","id":"0","name":"read","input":{}}]',
		model_id: null,
		tool_name: null,
		created_at: "2026-01-01T00:00:00Z",
		modified_at: null,
		host_origin: "fixture",
		deleted: 0,
		exit_code: null,
		metadata: null,
	};
	const result: Message = {
		...call,
		id: "result",
		role: "tool_result",
		tool_name: "0",
		content: "done",
	};
	const replay = collectToolCallPairing([call, result, { ...call, id: "second" }]);
	expect(replay.unpairedIds).toEqual(["0"]);
});

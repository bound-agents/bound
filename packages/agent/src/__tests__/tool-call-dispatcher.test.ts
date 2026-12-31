/**
 * #1089: the dispatcher reads its owner's state on every call. A copy taken at
 * construction would go stale when the loop moves to its next turn.
 */
import { describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import type { BashLike } from "../bound-agent-loop";
import { ToolCallDispatcher } from "../tool-call-dispatcher";
import type { AgentLoopConfig, RegisteredTool } from "../types";

const PARAMS = { type: "object", properties: {}, required: [] };
function ctx(): AppContext {
	const db = createDatabase(":memory:");
	applySchema(db);
	return {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: new TypedEventEmitter(),
		hostName: "test-host",
		siteId: "test-site-id",
		optionalConfig: {},
	} as unknown as AppContext;
}

function platform(name: string, out: string): [string, RegisteredTool] {
	return [
		name,
		{
			kind: "platform",
			toolDefinition: {
				type: "function",
				function: { name, description: name, parameters: PARAMS },
			},
			execute: async () => out,
		} as RegisteredTool,
	];
}

describe("ToolCallDispatcher reads state at call time (#1089)", () => {
	it("sees the loop's current turn id, not the one at construction", () => {
		const loop = new MainAgentLoop(ctx(), {} as never, {} as never, {
			threadId: "t",
			userId: "u",
		});
		const internals = loop as unknown as {
			currentTurnId: string | null;
			toolDispatcher: { currentTurnId: string | null };
		};
		expect(internals.toolDispatcher.currentTurnId).toBeNull();
		internals.currentTurnId = "turn-1";
		expect(internals.toolDispatcher.currentTurnId).toBe("turn-1");
		internals.currentTurnId = "turn-2";
		expect(internals.toolDispatcher.currentTurnId).toBe("turn-2");
	});

	it("dispatches against the source's current config and sandbox", async () => {
		let config: AgentLoopConfig = {
			threadId: "t",
			userId: "u",
			toolRegistry: new Map([platform("probe", "first")]),
		};
		let sandbox: BashLike = {};
		const c = ctx();
		const dispatcher = new ToolCallDispatcher({
			ctx: () => c,
			sandbox: () => sandbox,
			config: () => config,
			currentTurnId: () => null,
		});
		const call = { id: "c1", name: "probe", input: {} };
		expect(await dispatcher.dispatch(call)).toMatchObject({ content: "first", exitCode: 0 });

		config = { ...config, toolRegistry: new Map([platform("probe", "second")]) };
		expect(await dispatcher.dispatch(call)).toMatchObject({ content: "second", exitCode: 0 });

		// No registry: the bash fallback reads the sandbox it is given now.
		config = { threadId: "t", userId: "u" };
		const bash = { id: "c2", name: "bash", input: { command: "echo hi" } };
		expect(await dispatcher.dispatch(bash)).toMatchObject({
			content: "Error: sandbox execution not available",
			exitCode: 1,
		});
		const seen: Array<Record<string, unknown> | undefined> = [];
		sandbox = {
			exec: async (_cmd, options) => {
				seen.push(options);
				return { stdout: "hi", stderr: "", exitCode: 0 };
			},
		};
		const controller = new AbortController();
		expect(await dispatcher.dispatch(bash, { signal: controller.signal })).toMatchObject({
			exitCode: 0,
		});
		expect(seen[0]?.signal).toBe(controller.signal);
	});
});

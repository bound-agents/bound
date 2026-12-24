import { describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { isLiveShellToolName, isShellToolName } from "../tools/shell";
import {
	addDaemonEntry,
	dropAuxEntries,
	dropDaemonEntries,
	type InFlightTool,
	localAbortControllers,
} from "../tui/hooks/useToolCalls";
import { toolResultInspectTarget } from "../tui/util/tool-result-inspect";

const started = {
	thread_id: "t1",
	call_id: "call-bms",
	tool: "bms_bash",
	args: { command: "sleep 5" },
};

function result(content: string): Pick<Message, "role" | "content"> {
	return { role: "tool_result", content };
}

describe("live shell classification (#655)", () => {
	it("accepts bms_bash for display without selecting the local executor", () => {
		expect(isLiveShellToolName("bms_bash")).toBe(true);
		expect(isLiveShellToolName("boundless_shell")).toBe(true);
		expect(isLiveShellToolName("bms_read")).toBe(false);
		expect(isShellToolName("bms_bash")).toBe(false);
	});
});

describe("daemon-owned in-flight cards (#655)", () => {
	it("adds a controller-less card keyed by call_id", () => {
		const next = addDaemonEntry(new Map(), started, 1000);
		const card = next.get("call-bms");
		expect(card).toMatchObject({
			daemonOwned: true,
			toolName: "bms_bash",
			startTime: 1000,
			threadId: "t1",
			args: { command: "sleep 5" },
		});
		expect(card?.controller).toBeUndefined();
	});

	it("never replaces an entry already in flight", () => {
		const prev = new Map<string, InFlightTool>([
			["call-bms", { controller: new AbortController(), toolName: "x", startTime: 1, args: {} }],
		]);
		expect(addDaemonEntry(prev, started, 2)).toBe(prev);
	});

	it("clears on the matching result and leaves client cards alone", () => {
		const local: InFlightTool = {
			controller: new AbortController(),
			toolName: "boundless_shell",
			startTime: 1,
			args: {},
		};
		const prev = addDaemonEntry(new Map([["call-local", local]]), started, 1);
		const next = dropDaemonEntries(prev, (id) => id === "call-bms");
		expect([...next.keys()]).toEqual(["call-local"]);
		expect(dropDaemonEntries(next, () => true)).toBe(next);
	});

	it("clears on thread switch / reconnect with the aux cards", () => {
		const prev = addDaemonEntry(new Map(), started, 1);
		expect(dropAuxEntries(prev).size).toBe(0);
	});

	it("is never aborted locally", () => {
		const controller = new AbortController();
		const prev = addDaemonEntry(
			new Map([
				["call-local", { controller, toolName: "boundless_shell", startTime: 1, args: {} }],
			]),
			started,
			1,
		);
		expect(localAbortControllers(prev)).toEqual([["call-local", controller]]);
	});
});

describe("committed bms_bash results open the inspector (#655)", () => {
	it("a 40-line result is inspectable", () => {
		const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
		expect(toolResultInspectTarget(result(body), 100, "bms_bash")?.kind).toBe("truncated");
	});

	it("an offloaded result is inspectable", () => {
		const stub =
			'[Tool result offloaded: 90000 characters from "bms_bash"] saved to: /.tool-results/call-bms.txt';
		expect(toolResultInspectTarget(result(stub), 100, "bms_bash")).toEqual({
			kind: "offloaded",
			path: "/.tool-results/call-bms.txt",
			chars: "90,000",
		});
	});
});

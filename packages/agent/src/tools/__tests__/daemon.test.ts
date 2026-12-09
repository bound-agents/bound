import { describe, expect, it } from "bun:test";
import type { DaemonControl, DaemonControlResult } from "@bound/shared";
import type { ToolContext } from "../../types.js";
import { createDaemonTool } from "../daemon.js";

function ctxWith(daemonControl?: DaemonControl | null): ToolContext {
	return {
		db: {} as ToolContext["db"],
		siteId: "site",
		eventBus: { emit: () => {} } as unknown as ToolContext["eventBus"],
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		threadId: "thread-1",
		daemonControl,
	};
}

function fakeControl(results: Partial<Record<"restart" | "rollover", DaemonControlResult>> = {}) {
	const calls: string[] = [];
	const control: DaemonControl = {
		status: () => ({
			supervised: false,
			reason: "this daemon is not running under `bound supervise`",
			pid: 9,
			binary: "/bin/bound",
			lastRollover: null,
		}),
		restart: async () => {
			calls.push("restart");
			return results.restart ?? { ok: true, message: "Restart requested (daemon pid 9)." };
		},
		rollover: async (path) => {
			calls.push(`rollover:${path}`);
			return results.rollover ?? { ok: true, message: "Rollover to bound 1.0 started" };
		},
	};
	return { control, calls };
}

describe("daemon tool (#532)", () => {
	it("is a builtin named daemon with an action enum", () => {
		const tool = createDaemonTool(ctxWith());
		expect(tool.kind).toBe("builtin");
		expect(tool.toolDefinition.function.name).toBe("daemon");
		const params = tool.toolDefinition.function.parameters as {
			properties: { action: { enum: string[] } };
		};
		expect(params.properties.action.enum).toEqual(["status", "restart", "rollover"]);
	});

	it("reports unavailable when no daemon control is wired", async () => {
		const result = await createDaemonTool(ctxWith()).execute({ action: "restart" });
		expect(result).toContain("not available");
	});

	it("returns status as JSON", async () => {
		const { control } = fakeControl();
		const result = await createDaemonTool(ctxWith(control)).execute({ action: "status" });
		expect(JSON.parse(result as string)).toMatchObject({ supervised: false, pid: 9 });
	});

	it("passes restart and rollover through and surfaces refusals as errors", async () => {
		const { control, calls } = fakeControl();
		const tool = createDaemonTool(ctxWith(control));
		expect(await tool.execute({ action: "restart" })).toContain("Restart requested");
		expect(await tool.execute({ action: "rollover", path: "/repo/dist" })).toContain("started");
		expect(calls).toEqual(["restart", "rollover:/repo/dist"]);

		const refused = fakeControl({
			restart: { ok: false, kind: "refused", error: "restart refused: not supervised" },
		});
		expect(await createDaemonTool(ctxWith(refused.control)).execute({ action: "restart" })).toBe(
			"Error: restart refused: not supervised",
		);
	});

	it("requires a path for rollover and rejects unknown actions", async () => {
		const { control, calls } = fakeControl();
		const tool = createDaemonTool(ctxWith(control));
		expect(await tool.execute({ action: "rollover", path: null })).toContain("needs path");
		expect(await tool.execute({ action: "reboot" })).toContain("invalid parameters");
		expect(calls).toEqual([]);
	});
});

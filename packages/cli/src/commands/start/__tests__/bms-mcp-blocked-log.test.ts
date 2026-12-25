import { describe, expect, it } from "bun:test";
import type { UnkernelExecutorOptions } from "@bound/sandbox";
import { createBmsMcpHost } from "../bms-mcp-host";

type Warn = [string, Record<string, unknown> | undefined];

/** A host whose only server VM hands its `onNetworkBlocked` back to the test. */
async function hostWithBlockedCallback() {
	const warns: Warn[] = [];
	let onBlocked: UnkernelExecutorOptions["onNetworkBlocked"];
	const host = createBmsMcpHost({
		clusterFs: {} as never,
		logger: {
			warn: (msg: string, ctx?: Record<string, unknown>) => warns.push([msg, ctx]),
			info() {},
			debug() {},
		} as never,
		networkPolicy: () => "allow",
		createExecutor: (options) => {
			onBlocked = options.onNetworkBlocked;
			return {
				network: options.network,
				warm: true,
				subprocessCount: 1,
				async setNetwork() {},
				async syncWorkspace() {},
				async exec() {
					return { stdout: "", stderr: "", exitCode: 0, timedOut: false, aborted: false };
				},
				async spawn() {
					return { pid: 1 } as never;
				},
				async dispose() {},
			} as never;
		},
	});
	await host.spawnerFor({ name: "srv", transport: "bms", command: "./server", network: "allow" })();
	if (!onBlocked) throw new Error("no onNetworkBlocked");
	return { host, warns, onBlocked };
}

describe("BMS MCP blocked-connect log", () => {
	it("a spawned server varying ports and spellings cannot grow the log without limit", async () => {
		const { host, warns, onBlocked } = await hostWithBlockedCallback();
		const spellings = ["169.254.169.254", "::ffff:a9fe:a9fe", "2852039166", "fd00:ec2::254"];
		for (let port = 1; port <= 2_000; port++) {
			onBlocked(spellings[port % spellings.length] as string, port, "metadata");
		}
		expect(warns.length).toBeLessThanOrEqual(5);
		expect(warns.length).toBeGreaterThan(0);
		await host.dispose();
	});

	it("ignores other refusal reasons and escapes control characters in the target", async () => {
		const { host, warns, onBlocked } = await hostWithBlockedCallback();
		onBlocked("example.com", 443, "not-allowed");
		onBlocked("evil\n[mcp-bms] forged line\u001b[2J", 80, "metadata");
		expect(warns).toHaveLength(1);
		const target = String(warns[0]?.[1]?.target);
		expect([...target].some((c) => /\p{Cc}/u.test(c))).toBe(false);
		expect(target).toContain("evil\\x0a[mcp-bms] forged line\\x1b[2J");
		await host.dispose();
	});
});
describe("createBlockedConnectLog", () => {
	it("logs a few per window, then one suppressed count when the next window opens", async () => {
		const { createBlockedConnectLog } = await import("../bms-mcp-host");
		const warns: Warn[] = [];
		let t = 0;
		const log = createBlockedConnectLog(
			{ warn: (msg: string, ctx?: Record<string, unknown>) => warns.push([msg, ctx]) } as never,
			"srv",
			() => t,
		);
		for (let i = 0; i < 100; i++) log("169.254.169.254", 80 + i, "metadata");
		expect(warns.map(([m]) => m)).toEqual(
			Array(3).fill("[mcp-bms] guest connect blocked by policy"),
		);
		t = 60_000;
		log("169.254.169.254", 80, "metadata");
		expect(warns[3]).toEqual([
			"[mcp-bms] more guest connects blocked by policy",
			{ server: "srv", suppressed: 97, reason: "cloud instance metadata address" },
		]);
		expect(warns).toHaveLength(5);
	});
});

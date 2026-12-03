import { describe, expect, it } from "bun:test";
import { bashToolWithStreaming } from "../tools/bash";
import {
	type DetailedProcessEntry,
	parseDetailedProcessTable,
	parseElapsed,
	readDetailedProcessTable,
	SessionProcessTracker,
} from "../tools/process-tree";
import { createProcessesTool, type ProcessRow } from "../tools/processes";
import { DISABLED_SANDBOX } from "../tools/sandbox-policy";
import { resolveShell } from "../tools/shell";
import type { ToolResult } from "../tools/types";

const SELF = 100;
const UID = 501;
const T0 = 1_000_000_000; // ms; the moment the tracked root was spawned

function proc(
	pid: number,
	ppid: number,
	pgid: number,
	elapsedSeconds: number,
	command: string,
	args: string,
	uid = UID,
): DetailedProcessEntry {
	return { pid, ppid, pgid, uid, elapsed: `${elapsedSeconds}`, elapsedSeconds, command, args };
}

// Snapshot taken 5 s after T0. 100 = boundless (pgid 100, old). 300 = the
// tracked shell (own group 300, started at T0) -> 301 dev server -> 302 worker.
// 999 is unrelated, 888 belongs to another user, 50 is boundless's parent.
const NOW = T0 + 5000;
const TABLE: DetailedProcessEntry[] = [
	proc(1, 0, 1, 99999, "launchd", "/sbin/launchd", 0),
	proc(50, 1, 50, 20000, "zsh", "-zsh"),
	proc(SELF, 50, SELF, 10000, "bun", "bun boundless"),
	proc(300, SELF, 300, 5, "sh", "sh -c bun run dev"),
	proc(301, 300, 300, 4, "bun", "bun run dev --port 3001"),
	proc(302, 301, 300, 3, "node", "/usr/local/bin/node worker.js"),
	proc(999, 1, 999, 700, "sleep", "sleep 300"),
	proc(888, 1, 888, 4, "sleep", "sleep 300", 0),
	proc(777, SELF, SELF, 0, "ps", "ps -A -ww -o pid=,ppid=,pgid=,uid=,etime=,args="),
];

function tracked(rootPid = 300) {
	let now = T0;
	const tracker = new SessionProcessTracker({ now: () => now, selfPid: SELF });
	tracker.track(rootPid);
	now = NOW;
	return { tracker, setNow: (ms: number) => (now = ms) };
}

function tool(
	tracker: SessionProcessTracker,
	tables: DetailedProcessEntry[][] | (() => DetailedProcessEntry[] | null),
	extra: { platform?: NodeJS.Platform; now?: () => number } = {},
) {
	let call = 0;
	const sent: Array<[number, string]> = [];
	const readTable =
		typeof tables === "function" ? tables : () => tables[Math.min(call++, tables.length - 1)];
	const run = createProcessesTool("test", tracker, {
		readTable,
		kill: (pid, signal) => {
			sent.push([pid, signal]);
		},
		uid: UID,
		selfPid: SELF,
		now: extra.now ?? (() => NOW),
		platform: extra.platform ?? "darwin",
	});
	return {
		sent,
		call: (args: Record<string, unknown>) => run(args, new AbortController().signal, "/work"),
	};
}

function textOf(r: ToolResult): string {
	return r.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.at(-1) as string;
}

function rows(r: ToolResult): ProcessRow[] {
	expect(r.isError).toBeFalsy();
	return JSON.parse(textOf(r)).processes;
}

describe("parseElapsed", () => {
	it("parses every ps etime shape", () => {
		expect(parseElapsed("00:07")).toBe(7);
		expect(parseElapsed("12:34")).toBe(754);
		expect(parseElapsed("1:02:03")).toBe(3723);
		expect(parseElapsed("2-01:02:03")).toBe(2 * 86400 + 3723);
		expect(parseElapsed("abc")).toBeNull();
		expect(parseElapsed("1:99")).toBeNull();
	});
});

describe("parseDetailedProcessTable", () => {
	it("keeps spaces in command lines, joins comm names and skips malformed lines", () => {
		const main = [
			"    1     0     1     0 2-03:04:05 /sbin/launchd",
			"  421     1   421   501    01:02 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=gpu  --flag",
			"  422   421   421   501    00:03",
			"garbage line",
			"  423   421   x     501    00:03 sh",
			"  424   421   421   501   notime sh",
			"",
		].join("\n");
		const comm = [
			"    1 /sbin/launchd",
			"  421 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"  422 zsh",
		].join("\n");
		const parsed = parseDetailedProcessTable(main, comm);
		expect(parsed.map((e) => e.pid)).toEqual([1, 421, 422]);
		expect(parsed[0]).toMatchObject({
			uid: 0,
			elapsedSeconds: 2 * 86400 + 11045,
			command: "launchd",
		});
		expect(parsed[1]).toMatchObject({
			ppid: 1,
			pgid: 421,
			uid: 501,
			elapsed: "01:02",
			elapsedSeconds: 62,
			command: "Google Chrome",
			args: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=gpu  --flag",
		});
		expect(parsed[2]).toMatchObject({ command: "zsh", args: "" });
	});

	it("falls back to argv[0]'s basename when the comm table is missing", () => {
		const [e] = parseDetailedProcessTable("  9  1  9  501  00:01 /bin/sleep 300\n");
		expect(e.command).toBe("sleep");
	});
});

describe("SessionProcessTracker", () => {
	it("marks descendants of a tracked root and nothing else", () => {
		const { tracker } = tracked();
		const { descendants } = tracker.observe(TABLE, NOW);
		expect([...descendants.keys()].sort((a, b) => a - b)).toEqual([300, 301, 302]);
	});

	it("rejects a tracked root pid that was recycled before the first snapshot", () => {
		const { tracker } = tracked();
		// pid 300 is now an old, unrelated process.
		const table = [proc(SELF, 50, SELF, 10000, "bun", "bun"), proc(300, 1, 300, 9000, "x", "x")];
		expect(tracker.observe(table, NOW).descendants.size).toBe(0);
		expect(tracker.trackedRoots()).toEqual([]);
	});

	it("keeps a descendant reparented to init after its shell exits", () => {
		const { tracker } = tracked();
		tracker.observe(TABLE, NOW);
		const later = NOW + 10_000;
		const after = [
			proc(SELF, 50, SELF, 10010, "bun", "bun"),
			proc(301, 1, 300, 14, "bun", "bun run dev"),
			proc(999, 1, 999, 710, "sleep", "sleep 300"),
		];
		expect([...tracker.observe(after, later).descendants.keys()]).toEqual([301]);
	});

	it("treats orphans in boundless's own group started after the first command as descendants", () => {
		let now = T0;
		const tracker = new SessionProcessTracker({ now: () => now, selfPid: SELF });
		tracker.track(200); // unsandboxed sh, shares boundless's group, already exited
		now = NOW;
		const table = [
			proc(50, 1, 50, 20000, "zsh", "-zsh"),
			proc(SELF, 50, SELF, 10000, "bun", "bun"),
			proc(400, 1, SELF, 4, "sleep", "sleep 300"), // `sleep 300 &` orphan
			proc(401, 1, SELF, 9999, "tee", "tee log"), // pipeline sibling from before the session
			proc(402, SELF, SELF, 2, "node", "mcp-server"), // boundless's own child
		];
		expect([...tracker.observe(table, NOW).descendants.keys()]).toEqual([400]);
	});
});

describe("boundless_processes list", () => {
	it("scopes to the current uid, hides its own ps probe and flags descendants", async () => {
		const { tracker } = tracked();
		const list = rows(await tool(tracker, [TABLE]).call({}));
		const pids = list.map((r) => r.pid);
		expect(pids).not.toContain(1);
		expect(pids).not.toContain(888);
		expect(pids).not.toContain(777);
		expect(list.find((r) => r.pid === 301)).toMatchObject({
			ppid: 300,
			pgid: 300,
			uid: UID,
			command: "bun",
			args: "bun run dev --port 3001",
			is_session_descendant: true,
		});
		expect(list.find((r) => r.pid === 999)?.is_session_descendant).toBe(false);
	});

	it("filters by exact executable name", async () => {
		const { tracker } = tracked();
		const t = tool(tracker, [TABLE]);
		expect(rows(await t.call({ name: "node" })).map((r) => r.pid)).toEqual([302]);
		expect(rows(await t.call({ name: "nod" }))).toEqual([]);
	});

	it("filters by regex or substring over the command line", async () => {
		const { tracker } = tracked();
		const t = tool(tracker, [TABLE]);
		expect(rows(await t.call({ pattern: "--port \\d+" })).map((r) => r.pid)).toEqual([301]);
		// Invalid regex falls back to a literal substring.
		expect(rows(await t.call({ pattern: "dev --port 3001(" }))).toEqual([]);
		expect(rows(await t.call({ pattern: "sleep 300" })).map((r) => r.pid)).toEqual([999]);
	});

	it("descendants_only drops unrelated processes", async () => {
		const { tracker } = tracked();
		const list = rows(await tool(tracker, [TABLE]).call({ descendants_only: true }));
		expect(list.map((r) => r.pid)).toEqual([300, 301, 302]);
	});

	it("reports an unreadable process table as an error", async () => {
		const { tracker } = tracked();
		const r = await tool(tracker, () => null).call({});
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("could not read");
	});

	it("returns a typed unsupported error on Windows", async () => {
		const { tracker } = tracked();
		const r = await tool(tracker, [TABLE], { platform: "win32" }).call({ action: "list" });
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("unsupported on Windows");
	});
});

describe("boundless_processes kill", () => {
	it("signals a session descendant with SIGTERM by default", async () => {
		const { tracker } = tracked();
		const t = tool(tracker, [TABLE]);
		const r = await t.call({ action: "kill", pid: 302 });
		expect(r.isError).toBeFalsy();
		expect(t.sent).toEqual([[302, "SIGTERM"]]);
	});

	it("passes SIGKILL and SIGINT through and rejects other signals", async () => {
		const { tracker } = tracked();
		const t = tool(tracker, [TABLE]);
		await t.call({ action: "kill", pid: 301, signal: "SIGKILL" });
		await t.call({ action: "kill", pid: 301, signal: "SIGINT" });
		const bad = await t.call({ action: "kill", pid: 301, signal: "SIGSTOP" });
		expect(bad.isError).toBe(true);
		expect(t.sent).toEqual([
			[301, "SIGKILL"],
			[301, "SIGINT"],
		]);
	});

	it("refuses non-descendants, boundless itself and unknown pids", async () => {
		const { tracker } = tracked();
		const t = tool(tracker, [TABLE]);
		for (const pid of [999, 50, SELF, 4242]) {
			const r = await t.call({ action: "kill", pid });
			expect(r.isError).toBe(true);
		}
		expect(textOf(await t.call({ action: "kill", pid: 999 }))).toContain("not a descendant");
		expect(t.sent).toEqual([]);
	});

	it("refuses a descendant pid that was recycled into another group", async () => {
		const { tracker } = tracked();
		const recycled = [
			proc(SELF, 50, SELF, 10003, "bun", "bun"),
			proc(301, 1, 4242, 1, "vim", "vim notes.txt"),
		];
		tracker.observe(TABLE, NOW); // the list that saw 301 as a descendant
		const t = tool(tracker, [recycled], { now: () => NOW + 3000 });
		const r = await t.call({ action: "kill", pid: 301 });
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("now belongs to a different process");
		expect(t.sent).toEqual([]);
	});

	it("refuses a descendant pid recycled within the same group but a later start", async () => {
		const { tracker } = tracked();
		const later = NOW + 60_000;
		// 302 died and its pid was reused by a new process that happened to land in
		// pgid 300 after the group emptied and was recreated: start time differs.
		const recycled = [
			proc(SELF, 50, SELF, 10060, "bun", "bun"),
			proc(302, 1, 300, 1, "cat", "cat"),
		];
		tracker.observe(TABLE, NOW);
		const t = tool(tracker, [recycled], { now: () => later });
		const r = await t.call({ action: "kill", pid: 302 });
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("now belongs to a different process");
		expect(t.sent).toEqual([]);
	});

	it("surfaces kill failures", async () => {
		const { tracker } = tracked();
		const run = createProcessesTool("test", tracker, {
			readTable: () => TABLE,
			kill: () => {
				throw Object.assign(new Error("no such process"), { code: "ESRCH" });
			},
			uid: UID,
			selfPid: SELF,
			now: () => NOW,
			platform: "linux",
		});
		const r = await run({ action: "kill", pid: 301 }, new AbortController().signal, "/w");
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("ESRCH");
	});
});

// Live: needs a readable host process table and permission to signal our own
// children. Inside the boundless shell sandbox `ps` is denied, so this runs on
// CI and in a developer's terminal.
const liveTable = process.platform === "win32" ? null : readDetailedProcessTable();
const canRunLive =
	liveTable?.some((e) => e.pid === process.pid) === true && process.getuid !== undefined;

async function waitDead(pid: number): Promise<boolean> {
	for (let i = 0; i < 50; i++) {
		try {
			process.kill(pid, 0);
		} catch {
			return true;
		}
		await Bun.sleep(100);
	}
	return false;
}

describe.skipIf(!canRunLive)("boundless_processes live", () => {
	it("finds a spawned sleep 300 and kills it", async () => {
		const tracker = new SessionProcessTracker();
		const child = Bun.spawn(["sleep", "300"], { stdout: "ignore", stderr: "ignore" });
		try {
			tracker.track(child.pid);
			const run = createProcessesTool("test", tracker);
			const signal = new AbortController().signal;
			const found = rows(
				await run({ name: "sleep", pattern: "^sleep 300$", descendants_only: true }, signal, "."),
			);
			expect(found.map((r) => r.pid)).toContain(child.pid);
			expect(found.find((r) => r.pid === child.pid)?.is_session_descendant).toBe(true);
			const killed = await run({ action: "kill", pid: child.pid }, signal, ".");
			expect(killed.isError).toBeFalsy();
			expect(await child.exited).not.toBe(0);
		} finally {
			child.kill("SIGKILL");
		}
	}, 15_000);

	it("finds and kills a sleep backgrounded by an unsandboxed bash call that already exited", async () => {
		const tracker = new SessionProcessTracker();
		const result = await bashToolWithStreaming(
			{ command: "sleep 301 >/dev/null 2>&1 & echo $!" },
			new AbortController().signal,
			process.cwd(),
			{
				hostname: "test",
				shell: resolveShell(undefined),
				sandbox: DISABLED_SANDBOX,
				processTracker: tracker,
			},
		);
		const pid = Number(/stdout:\n(\d+)/.exec(textOf(result))?.[1]);
		expect(pid).toBeGreaterThan(0);
		try {
			const run = createProcessesTool("test", tracker);
			const signal = new AbortController().signal;
			const found = rows(await run({ pattern: "sleep 301", descendants_only: true }, signal, "."));
			expect(found.map((r) => r.pid)).toContain(pid);
			const killed = await run({ action: "kill", pid, signal: "SIGKILL" }, signal, ".");
			expect(killed.isError).toBeFalsy();
			expect(await waitDead(pid)).toBe(true);
		} finally {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	}, 15_000);
});

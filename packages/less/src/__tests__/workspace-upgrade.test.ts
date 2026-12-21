import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoundClient, type ToolCallRequest, type ToolCallResult } from "@bound/client";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import type { AppLogger } from "../logging";
import type { ReexecOptions } from "../session/reexec-handoff";
import { DISABLED_SANDBOX } from "../tools/sandbox-policy";
import { resolveShell } from "../tools/shell";
import { reexecWorkspaceWorker, runWorkspaceWorker } from "../workspace/run";
import { type WorkspaceClient, WorkspaceWorker } from "../workspace/worker";

type Listener = (event: unknown) => void;

/** Stand-in client that, like BoundClient, sends `tool:result` in the handler's continuation. */
class FakeClient {
	daemonVersionChanged = false;
	sent: string[] = [];
	listeners = new Map<string, Set<Listener>>();
	handler: ((call: ToolCallRequest, signal: AbortSignal) => Promise<ToolCallResult>) | null = null;
	configureTools(): void {}
	registerWorkspace(): void {}
	onToolCall(handler: (call: ToolCallRequest, signal: AbortSignal) => Promise<ToolCallResult>) {
		this.handler = handler;
	}
	on(event: string, fn: Listener): void {
		const set = this.listeners.get(event) ?? new Set();
		set.add(fn);
		this.listeners.set(event, set);
	}
	off(event: string, fn: Listener): void {
		this.listeners.get(event)?.delete(fn);
	}
	emit(event: string, payload: unknown): void {
		for (const fn of this.listeners.get(event) ?? []) fn(payload);
	}
	getBaseUrl(): string {
		return "http://localhost:3001";
	}
	connect = mock(async () => {});
	disconnect = mock(() => {});
	dispatch(callId: string): Promise<void> {
		if (!this.handler) throw new Error("no handler");
		const call: ToolCallRequest = {
			call_id: callId,
			thread_id: "t1",
			tool_name: "boundless_read",
			arguments: {},
		};
		return this.handler(call, new AbortController().signal).then((result) => {
			this.sent.push(result.call_id);
		});
	}
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
const versionChange = {
	previous: { version: "0.0.326", commit_hash: "aaa" },
	current: { version: "0.0.327", commit_hash: "bbb" },
};

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

let repo: string;
let worker: WorkspaceWorker | null;

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), "ws-upgrade-"));
	worker = null;
});

afterEach(() => {
	worker?.stop();
	cleanupTmpDirSync(repo);
});

function startWorker(client: WorkspaceClient, onReady: () => void): WorkspaceWorker {
	worker = new WorkspaceWorker({
		client,
		name: "demo",
		repoPath: repo,
		hostname: "test-host",
		shell: resolveShell(undefined),
		resolveSandbox: () => DISABLED_SANDBOX,
		idleTtlMs: 60_000,
		sweepIntervalMs: 3_600_000,
		logger: silentLogger,
		onDaemonUpgradeReady: onReady,
	});
	worker.start();
	return worker;
}

describe("workspace worker daemon-upgrade re-exec (#807)", () => {
	it("an idle worker asks for the re-exec once per upgrade", async () => {
		const client = new FakeClient();
		const ready = mock(() => {});
		startWorker(client as unknown as WorkspaceClient, ready);
		client.emit("daemon:version_changed", versionChange);
		client.emit("daemon:version_changed", versionChange);
		await tick();
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it("waits for an in-flight call's result to be sent before asking", async () => {
		const client = new FakeClient();
		const order: string[] = [];
		const ready = mock(() => {
			order.push(`ready:${client.sent.join(",")}`);
		});
		const w = startWorker(client as unknown as WorkspaceClient, ready);
		const gate = deferred<ToolCallResult>();
		w.handleToolCall = async (call) => {
			await gate.promise;
			return { call_id: call.call_id, thread_id: call.thread_id, content: "ok" };
		};
		const pending = client.dispatch("c1");
		client.emit("daemon:version_changed", versionChange);
		await tick();
		expect(ready).not.toHaveBeenCalled();
		gate.resolve({ call_id: "c1", thread_id: "t1", content: "ok" });
		await pending;
		await tick();
		expect(client.sent).toEqual(["c1"]);
		expect(ready).toHaveBeenCalledTimes(1);
		expect(order).toEqual(["ready:c1"]);
	});

	it("a reconnect that reaches a different daemon build triggers the re-exec", async () => {
		const client = new BoundClient("http://localhost:3001");
		const ready = mock(() => {});
		startWorker(client, ready);
		client.handleWsMessage(
			JSON.stringify({ type: "session:welcome", version: "0.0.326", commit_hash: "aaa" }),
		);
		await tick();
		expect(ready).not.toHaveBeenCalled();
		client.handleWsMessage(
			JSON.stringify({ type: "session:welcome", version: "0.0.327", commit_hash: "bbb" }),
		);
		await tick();
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it("re-execs at start when the client already reconnected onto another build", async () => {
		const client = new FakeClient();
		client.daemonVersionChanged = true;
		const ready = mock(() => {});
		startWorker(client as unknown as WorkspaceClient, ready);
		await tick();
		expect(ready).toHaveBeenCalledTimes(1);
	});

	it("a reconnect to the same daemon build triggers nothing", async () => {
		const client = new BoundClient("http://localhost:3001");
		const ready = mock(() => {});
		startWorker(client, ready);
		const welcome = JSON.stringify({
			type: "session:welcome",
			version: "0.0.327",
			commit_hash: "bbb",
		});
		client.handleWsMessage(welcome);
		client.handleWsMessage(welcome);
		await tick();
		expect(ready).not.toHaveBeenCalled();
	});
});

describe("runWorkspaceWorker upgrade exit and re-exec (#807)", () => {
	it("returns upgrade, disconnects, and re-execs once with the same argv", async () => {
		const client = new FakeClient();
		const statuses: string[] = [];
		const signals = { once: () => {}, off: () => {} };
		const run = runWorkspaceWorker({
			repoPath: repo,
			name: "demo",
			idleTtlMs: 60_000,
			url: "http://localhost:3001",
			hostname: "h",
			shell: resolveShell(undefined),
			sandboxSetting: false,
			logger: silentLogger as unknown as AppLogger,
			signals: signals as never,
			writeStatus: (t) => statuses.push(t),
			waitForDaemon: async () => {},
			createClient: () => client as unknown as BoundClient,
		});
		await tick();
		client.emit("daemon:version_changed", versionChange);
		expect(await run).toBe("upgrade");
		expect(client.disconnect).toHaveBeenCalledTimes(1);
		expect(statuses.at(-1)).toBe('Daemon upgraded; restarting boundless workspace "demo".\n');

		const args = ["--workspace", repo, "--workspace-name", "demo", "--idle-ttl", "6h"];
		const calls: ReexecOptions[] = [];
		const code = await reexecWorkspaceWorker({
			args,
			execPath: "/opt/bin/boundless",
			main: "/$bunfs/root/boundless",
			env: { HOME: "/home/user" },
			reexec: async (options) => {
				calls.push(options);
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.threadId).toBeNull();
		expect(calls[0]?.buildArgv(null)).toEqual(["/opt/bin/boundless", ...args]);
		expect(calls[0]?.env).toEqual({ HOME: "/home/user" });
	});

	it("an operator stop returns stopped", async () => {
		const client = new FakeClient();
		const handlers = new Map<string, (s: NodeJS.Signals) => void>();
		const signals = {
			once: (event: string, fn: (s: NodeJS.Signals) => void) => handlers.set(event, fn),
			off: (event: string) => handlers.delete(event),
		};
		const run = runWorkspaceWorker({
			repoPath: repo,
			name: "demo",
			idleTtlMs: 60_000,
			url: "http://localhost:3001",
			hostname: "h",
			shell: resolveShell(undefined),
			sandboxSetting: false,
			logger: silentLogger as unknown as AppLogger,
			signals: signals as never,
			writeStatus: () => {},
			waitForDaemon: async () => {},
			createClient: () => client as unknown as BoundClient,
		});
		await tick();
		handlers.get("SIGTERM")?.("SIGTERM");
		expect(await run).toBe("stopped");
	});
});

describe("workspace worker waits for the installed binary (#814)", () => {
	it("does not ask for the re-exec while the binary is stale, then warns when the window expires", async () => {
		const client = new FakeClient();
		const ready = mock(() => {});
		const warnings: Array<[string, unknown]> = [];
		const stale = deferred<"ready" | "stale" | "cancelled">();
		const builds: unknown[] = [];
		worker = new WorkspaceWorker({
			client: client as unknown as WorkspaceClient,
			name: "demo",
			repoPath: repo,
			hostname: "test-host",
			shell: resolveShell(undefined),
			resolveSandbox: () => DISABLED_SANDBOX,
			idleTtlMs: 60_000,
			sweepIntervalMs: 3_600_000,
			logger: {
				...silentLogger,
				warn: (event: string, data: unknown) => warnings.push([event, data]),
			},
			onDaemonUpgradeReady: ready,
			awaitInstalledBuild: (build) => {
				builds.push(build);
				return stale.promise;
			},
		});
		worker.start();
		client.emit("daemon:version_changed", versionChange);
		await tick();
		expect(builds).toEqual([versionChange.current]);
		expect(ready).not.toHaveBeenCalled();
		stale.resolve("stale");
		await tick();
		expect(ready).not.toHaveBeenCalled();
		expect(warnings.map(([event]) => event)).toEqual(["workspace_worker_upgrade_binary_stale"]);
	});

	it("asks for the re-exec once the binary reports the new build", async () => {
		const client = new FakeClient();
		const ready = mock(() => {});
		const installed = deferred<"ready" | "stale" | "cancelled">();
		worker = new WorkspaceWorker({
			client: client as unknown as WorkspaceClient,
			name: "demo",
			repoPath: repo,
			hostname: "test-host",
			shell: resolveShell(undefined),
			resolveSandbox: () => DISABLED_SANDBOX,
			idleTtlMs: 60_000,
			sweepIntervalMs: 3_600_000,
			logger: silentLogger,
			onDaemonUpgradeReady: ready,
			awaitInstalledBuild: () => installed.promise,
		});
		worker.start();
		client.emit("daemon:version_changed", versionChange);
		client.emit("daemon:version_changed", versionChange);
		await tick();
		expect(ready).not.toHaveBeenCalled();
		installed.resolve("ready");
		await tick();
		expect(ready).toHaveBeenCalledTimes(1);
	});
});

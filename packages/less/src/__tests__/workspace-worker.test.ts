import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCallRequest, ToolCallResult, ToolDefinition } from "@bound/client";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { parseArgs } from "../boundless";
import { DISABLED_SANDBOX, type ResolvedSandboxConfig } from "../tools/sandbox-policy";
import { resolveShell } from "../tools/shell";
import { DEFAULT_WORKSPACE_IDLE_TTL_MS, resolveWorkspaceArgs } from "../workspace/run";
import { type WorkspaceClient, WorkspaceWorker } from "../workspace/worker";
import { WorkspaceWorktreeManager, worktreeDirName } from "../workspace/worktree-manager";

type Listener = (event: never) => void;

/** In-memory stand-in for the BoundClient surface the worker drives. */
class FakeClient {
	tools: ToolDefinition[] = [];
	systemPromptAddition: string | undefined;
	registered: string[] = [];
	toolCallHandler: ((call: ToolCallRequest) => Promise<ToolCallResult>) | null = null;
	listeners = new Map<string, Set<Listener>>();
	configureTools(tools: ToolDefinition[], options?: { systemPromptAddition?: string }): void {
		this.tools = tools;
		this.systemPromptAddition = options?.systemPromptAddition;
	}
	registerWorkspace(name: string): void {
		this.registered.push(name);
	}
	onToolCall(handler: (call: ToolCallRequest) => Promise<ToolCallResult>): void {
		this.toolCallHandler = handler;
	}
	on(event: string, handler: Listener): void {
		const set = this.listeners.get(event) ?? new Set();
		set.add(handler);
		this.listeners.set(event, set);
	}
	off(event: string, handler: Listener): void {
		this.listeners.get(event)?.delete(handler);
	}
	emit(event: string, payload: unknown): void {
		for (const handler of this.listeners.get(event) ?? [])
			(handler as (p: unknown) => void)(payload);
	}
	getBaseUrl(): string {
		return "http://localhost:3001";
	}
	call(threadId: string, toolName: string, args: Record<string, unknown>, callId = "c1") {
		if (!this.toolCallHandler) throw new Error("no tool call handler");
		return this.toolCallHandler({
			call_id: callId,
			thread_id: threadId,
			tool_name: toolName,
			arguments: args,
		});
	}
}

function git(cwd: string, ...args: string[]): string {
	const proc = Bun.spawnSync(["git", "-C", cwd, ...args], {
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
	});
	if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
	return proc.stdout.toString();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "ws-worker-"));
	git(dir, "init", "-q");
	git(dir, "config", "user.email", "t@example.com");
	git(dir, "config", "user.name", "t");
	git(dir, "config", "commit.gpgsign", "false");
	writeFileSync(join(dir, "README.md"), "hello\n");
	writeFileSync(join(dir, ".gitignore"), ".worktrees/\n");
	git(dir, "add", ".");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}

function text(result: ToolCallResult): string {
	return typeof result.content === "string"
		? result.content
		: result.content.map((b) => ("text" in b ? b.text : "")).join("");
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

let repo: string;
let client: FakeClient;
let worker: WorkspaceWorker;
let clock: number;
let sandboxCwds: string[];

beforeEach(() => {
	repo = initRepo();
	client = new FakeClient();
	clock = 1_000_000;
	sandboxCwds = [];
	worker = new WorkspaceWorker({
		client: client as unknown as WorkspaceClient,
		name: "demo",
		repoPath: repo,
		hostname: "test-host",
		shell: resolveShell(undefined),
		resolveSandbox: (cwd): ResolvedSandboxConfig => {
			sandboxCwds.push(cwd);
			return DISABLED_SANDBOX;
		},
		idleTtlMs: 60_000,
		sweepIntervalMs: 3_600_000,
		logger: silentLogger,
		now: () => clock,
	});
	worker.start();
});

afterEach(() => {
	worker.stop();
	cleanupTmpDirSync(repo);
});

describe("WorkspaceWorker (#342)", () => {
	it("registers the boundless tool set under the workspace name", () => {
		expect(client.registered).toEqual(["demo"]);
		const names = client.tools.map((t) => t.function.name);
		expect(names).toContain("boundless_read");
		expect(names).toContain("boundless_write");
		expect(names).toContain(resolveShell(undefined).toolName);
		expect(client.systemPromptAddition).toContain('headless boundless workspace "demo"');
	});

	it("creates a worktree lazily on a thread's first tool call", async () => {
		const path = join(repo, ".worktrees", worktreeDirName("t1"));
		expect(existsSync(path)).toBe(false);
		const result = await client.call("t1", "boundless_read", { file_path: "README.md" });
		expect(result.is_error).toBeUndefined();
		expect(text(result)).toContain("hello");
		expect(existsSync(join(path, ".git"))).toBe(true);
		// The sandbox policy is resolved against the fresh worktree, not the repo.
		expect(sandboxCwds).toContain(path);
	});

	it("isolates concurrent threads in separate worktrees", async () => {
		const [w1, w2] = await Promise.all([
			client.call("t1", "boundless_write", { file_path: "a.txt", content: "from t1\n" }, "c1"),
			client.call("t2", "boundless_write", { file_path: "b.txt", content: "from t2\n" }, "c2"),
		]);
		expect(w1.is_error).toBeUndefined();
		expect(w2.is_error).toBeUndefined();
		const p1 = join(repo, ".worktrees", worktreeDirName("t1"));
		const p2 = join(repo, ".worktrees", worktreeDirName("t2"));
		expect(readFileSync(join(p1, "a.txt"), "utf8")).toBe("from t1\n");
		expect(existsSync(join(p2, "a.txt"))).toBe(false);
		expect(existsSync(join(p1, "b.txt"))).toBe(false);
		// The main checkout sees neither thread's uncommitted file.
		expect(existsSync(join(repo, "a.txt"))).toBe(false);

		const missing = await client.call("t2", "boundless_read", { file_path: "a.txt" }, "c3");
		expect(missing.is_error).toBe(true);
	});

	it("runs shell commands with cwd set to the thread's worktree", async () => {
		const shell = resolveShell(undefined).toolName;
		await client.call("t1", "boundless_write", { file_path: "new.txt", content: "x\n" });
		const status = await client.call("t1", shell, { command: "git status --porcelain" }, "c2");
		expect(text(status)).toContain("new.txt");
		const other = await client.call("t2", shell, { command: "git status --porcelain" }, "c3");
		expect(text(other)).not.toContain("new.txt");
		const pwd = await client.call("t1", shell, { command: "pwd" }, "c4");
		expect(text(pwd)).toContain(worktreeDirName("t1"));
	});

	it("rejects tools it does not serve", async () => {
		const result = await client.call("t1", "boundless_nope", {});
		expect(result.is_error).toBe(true);
		expect(text(result)).toContain("not found");
	});

	it("removes idle clean worktrees and keeps dirty ones", async () => {
		await client.call("t1", "boundless_read", { file_path: "README.md" }, "c1");
		await client.call("t2", "boundless_write", { file_path: "dirty.txt", content: "y\n" }, "c2");
		clock += 30_000;
		expect(await worker.sweepIdle()).toEqual([]);
		clock += 60_000;
		expect(await worker.sweepIdle()).toEqual(["t1"]);
		expect(existsSync(join(repo, ".worktrees", worktreeDirName("t1")))).toBe(false);
		expect(existsSync(join(repo, ".worktrees", worktreeDirName("t2"), "dirty.txt"))).toBe(true);

		// A later call recreates the swept worktree.
		const again = await client.call("t1", "boundless_read", { file_path: "README.md" }, "c3");
		expect(again.is_error).toBeUndefined();
		expect(existsSync(join(repo, ".worktrees", worktreeDirName("t1"), ".git"))).toBe(true);
	});

	it("force-removes a thread's worktree when the daemon unbinds it", async () => {
		await client.call("t1", "boundless_write", { file_path: "w.txt", content: "z\n" });
		const path = join(repo, ".worktrees", worktreeDirName("t1"));
		expect(existsSync(path)).toBe(true);
		expect(await worker.releaseThread("t1")).toBe(true);
		expect(existsSync(path)).toBe(false);
		expect(git(repo, "worktree", "list")).not.toContain(worktreeDirName("t1"));
	});

	it("releases on the workspace:thread_unbound frame", async () => {
		await client.call("t1", "boundless_read", { file_path: "README.md" });
		const path = join(repo, ".worktrees", worktreeDirName("t1"));
		client.emit("workspace:thread_unbound", { type: "workspace:thread_unbound", thread_id: "t1" });
		for (let i = 0; i < 50 && existsSync(path); i++) await Bun.sleep(20);
		expect(existsSync(path)).toBe(false);
	});

	it("cancels only the named one of two calls that share a call ID (#1012)", async () => {
		const shell = resolveShell(undefined).toolName;
		const run = (entry_id: string) =>
			worker.handleToolCall({
				call_id: "c1",
				entry_id,
				thread_id: "t1",
				tool_name: shell,
				arguments: { command: "sleep 60" },
			});
		const inFlight = (worker as unknown as { inFlight: Map<string, AbortController> }).inFlight;
		const first = run("row-1");
		const second = run("row-2");
		for (let i = 0; i < 500 && inFlight.size < 2; i++) await Bun.sleep(10);
		const signals = [...inFlight.values()].map((controller) => controller.signal);
		client.emit("tool:cancel", { callId: "c1", threadId: "t1", entryId: "row-1" });
		expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
		await first;
		expect(inFlight.size).toBe(1);
		worker.stop();
		await second;
	});

	it("refuses calls after stop and detaches its listeners", async () => {
		worker.stop();
		const result = await client.call("t1", "boundless_read", { file_path: "README.md" });
		expect(result.is_error).toBe(true);
		expect(text(result)).toContain("shutting down");
		expect(client.listeners.get("tool:cancel")?.size ?? 0).toBe(0);
		expect(client.listeners.get("workspace:thread_unbound")?.size ?? 0).toBe(0);
	});
});

describe("WorkspaceWorktreeManager", () => {
	it("shares one creation between concurrent ensure calls", async () => {
		const calls: string[][] = [];
		const manager = new WorkspaceWorktreeManager({
			repoPath: repo,
			idleTtlMs: 1000,
			git: async (args) => {
				calls.push(args);
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		const [a, b] = await Promise.all([manager.ensure("t1"), manager.ensure("t1")]);
		expect(a).toBe(b);
		expect(calls.filter((c) => c[1] === "add")).toHaveLength(1);
	});

	it("surfaces git failures and retries on the next call", async () => {
		let fail = true;
		const manager = new WorkspaceWorktreeManager({
			repoPath: repo,
			idleTtlMs: 1000,
			git: async () =>
				fail
					? { exitCode: 128, stdout: "", stderr: "fatal: boom" }
					: { exitCode: 0, stdout: "", stderr: "" },
		});
		await expect(manager.ensure("t1")).rejects.toThrow("fatal: boom");
		fail = false;
		expect(await manager.ensure("t1")).toBe(manager.pathFor("t1"));
	});

	it("honors a custom base directory and sanitizes thread ids", () => {
		const manager = new WorkspaceWorktreeManager({
			repoPath: repo,
			baseDir: join(repo, "wt"),
			idleTtlMs: 1000,
		});
		expect(manager.pathFor("a/b c")).toBe(join(repo, "wt", "ws-a_b_c"));
	});
});

describe("--workspace CLI flags", () => {
	it("parses the workspace flags", async () => {
		const parsed = await parseArgs([
			"--workspace",
			repo,
			"--workspace-name",
			"bound",
			"--idle-ttl",
			"6h",
			"--worktree-dir",
			"/tmp/wt",
		]);
		expect(parsed?.workspace).toBe(repo);
		expect(parsed?.workspaceName).toBe("bound");
		expect(parsed?.idleTtl).toBe("6h");
		expect(parsed?.worktreeDir).toBe("/tmp/wt");
	});

	it("defaults the name to the repo basename and the TTL to 24h", () => {
		const resolved = resolveWorkspaceArgs({
			repoPath: repo,
			name: null,
			idleTtl: null,
			worktreeDir: null,
		});
		expect(resolved.name).toBe(repo.split(/[\\/]/).pop() as string);
		expect(resolved.idleTtlMs).toBe(DEFAULT_WORKSPACE_IDLE_TTL_MS);
	});

	it("accepts duration strings and milliseconds for --idle-ttl", () => {
		const base = { repoPath: repo, name: "x", worktreeDir: null };
		expect(resolveWorkspaceArgs({ ...base, idleTtl: "PT30M" }).idleTtlMs).toBe(1_800_000);
		expect(resolveWorkspaceArgs({ ...base, idleTtl: "5000" }).idleTtlMs).toBe(5000);
	});

	it("rejects a missing repo path and an invalid name", () => {
		expect(() =>
			resolveWorkspaceArgs({
				repoPath: join(repo, "nope"),
				name: null,
				idleTtl: null,
				worktreeDir: null,
			}),
		).toThrow("not a directory");
		expect(() =>
			resolveWorkspaceArgs({ repoPath: repo, name: "has space", idleTtl: null, worktreeDir: null }),
		).toThrow("invalid workspace name");
	});
});

import type {
	BoundClient,
	ToolCallRequest,
	ToolCallResult,
	ToolCancelEvent,
	ToolDefinition,
} from "@bound/client";
import { SATELLITE_FEATURES } from "@bound/shared";
import type { AppLogger } from "../logging";
import {
	createInstalledBuildCheck,
	type DaemonBuild,
	type InstalledBuildCheck,
} from "../session/installed-build";
import { UpgradeReexecGate } from "../session/upgrade-reexec";
import { readDetailedProcessTable, SessionProcessTracker } from "../tools/process-tree";
import { buildToolSet } from "../tools/registry";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import type { ToolHandler } from "../tools/types";
import { type GitRunner, WorkspaceWorktreeManager } from "./worktree-manager";

/** The BoundClient surface a workspace worker drives (narrow for tests). */
export type WorkspaceClient = Pick<
	BoundClient,
	| "configureTools"
	| "registerWorkspace"
	| "onToolCall"
	| "on"
	| "off"
	| "getBaseUrl"
	| "daemonVersionChanged"
	| "daemonBuild"
>;

export interface WorkspaceWorkerOptions {
	client: WorkspaceClient;
	/** Workspace name threads bind to (`task workspace=<name>`). */
	name: string;
	/** Main checkout; per-thread worktrees are linked from it. */
	repoPath: string;
	hostname: string;
	shell: ResolvedShell;
	/**
	 * Sandbox policy for one worktree. Called once per worktree right after
	 * `git worktree add`, before any tool runs in it, so the captured linked
	 * worktree git metadata is the fresh checkout's (fail-closed as in a TUI
	 * session).
	 */
	resolveSandbox: (cwd: string) => ResolvedSandboxConfig;
	/** Worktrees untouched this long are removed. */
	idleTtlMs: number;
	/** Directory for per-thread worktrees (default `<repo>/.worktrees`). */
	worktreeBaseDir?: string;
	/** How often idle worktrees are swept (default min(idleTtlMs, 60s)). */
	sweepIntervalMs?: number;
	logger: Pick<AppLogger, "info" | "warn" | "error">;
	contextFiles?: string[];
	git?: GitRunner;
	now?: () => number;
	/**
	 * Called once after the daemon came back on a different build (#807) and no
	 * tool call is in flight, after the last call's result went to the client.
	 * The caller stops the worker and re-execs onto the installed binary.
	 */
	onDaemonUpgradeReady?: () => void;
	/**
	 * Waits until the binary the re-exec runs reports the daemon's new build
	 * (#814); defaults to probing `process.execPath --version` for a compiled
	 * boundless. When it gives up, the worker logs a warning and keeps serving.
	 */
	awaitInstalledBuild?: InstalledBuildCheck;
}

interface ThreadTools {
	cwd: string;
	handlers: Map<string, ToolHandler>;
}

/**
 * Headless boundless workspace session (`boundless --workspace <repo>`, #342).
 *
 * Registers the standard boundless tool set with the daemon under a workspace
 * name. The daemon attaches this connection to every thread bound to that name,
 * so unattended threads (scheduled tasks, webhooks, heartbeats) get
 * `boundless_*` tools; a loop on another host reaches it through the normal
 * `client_tool` / `client_result` relay (invariant #21).
 *
 * Each thread's calls run with `cwd` set to its own linked worktree, built by
 * the same `buildToolSet` the TUI uses with a sandbox policy resolved for that
 * worktree — the `.git/config` / `.git/hooks` pins, DB guard, and daemon-side
 * result cap and admission cap (#315) apply unchanged.
 */
export class WorkspaceWorker {
	readonly worktrees: WorkspaceWorktreeManager;
	private readonly opts: WorkspaceWorkerOptions;
	private readonly processTracker = new SessionProcessTracker({
		readTable: readDetailedProcessTable,
		pollIntervalMs: 1500,
	});
	private readonly threadTools = new Map<string, Promise<ThreadTools>>();
	private readonly inFlight = new Map<string, AbortController>();
	private toolNames = new Set<string>();
	private sweepTimer: ReturnType<typeof setInterval> | null = null;
	private stopped = false;
	/** Calls between dispatch and their handler returning, including worktree setup. */
	private activeCalls = 0;
	private settleTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly upgradeGate: UpgradeReexecGate;

	private readonly onDaemonUpgraded = (change: { current?: Partial<DaemonBuild> }): void => {
		this.opts.logger.info("workspace_daemon_upgraded", {
			workspace: this.opts.name,
			version: change.current?.version,
			activeCalls: this.activeCalls,
		});
		this.upgradeGate.noteDaemonUpgraded(toDaemonBuild(change.current));
	};

	private readonly onCancel = (event: ToolCancelEvent): void => {
		this.inFlight.get(JSON.stringify([event.threadId, event.callId]))?.abort();
	};
	private readonly onUnbound = (event: { thread_id: string }): void => {
		void this.releaseThread(event.thread_id);
	};
	private readonly onBound = (event: { thread_id: string }): void => {
		this.opts.logger.info("workspace_thread_bound", {
			workspace: this.opts.name,
			threadId: event.thread_id,
		});
	};

	constructor(opts: WorkspaceWorkerOptions) {
		this.opts = opts;
		this.upgradeGate = new UpgradeReexecGate(
			() => {
				if (this.stopped) return;
				this.opts.logger.info("workspace_worker_upgrade_reexec", { workspace: this.opts.name });
				this.opts.onDaemonUpgradeReady?.();
			},
			{
				awaitInstalledBuild: opts.awaitInstalledBuild ?? createInstalledBuildCheck(),
				onStale: (build) => {
					if (this.stopped) return;
					this.opts.logger.warn("workspace_worker_upgrade_binary_stale", {
						workspace: this.opts.name,
						daemonVersion: build.version,
						daemonCommit: build.commit_hash,
						execPath: process.execPath,
						message:
							"installed boundless never reported the daemon's build; staying on the running build",
					});
				},
			},
		);
		this.worktrees = new WorkspaceWorktreeManager({
			repoPath: opts.repoPath,
			baseDir: opts.worktreeBaseDir,
			idleTtlMs: opts.idleTtlMs,
			logger: opts.logger,
			git: opts.git,
			now: opts.now,
		});
	}

	/** Tool definitions advertised to the daemon. */
	toolDefinitions(): ToolDefinition[] {
		return this.buildTools(this.opts.resolveSandbox(this.worktrees.repoPath)).tools;
	}

	/** Configure tools, register the workspace name, and start the idle sweep. */
	start(): void {
		const tools = this.toolDefinitions();
		this.toolNames = new Set(tools.map((t) => t.function.name));
		const { client } = this.opts;
		client.onToolCall((call, signal) => this.serveToolCall(call, signal));
		client.on("tool:cancel", this.onCancel);
		client.on("workspace:thread_bound", this.onBound);
		client.on("workspace:thread_unbound", this.onUnbound);
		client.on("daemon:version_changed", this.onDaemonUpgraded);
		client.configureTools(tools, {
			systemPromptAddition: this.systemPromptAddition(),
			satellite: {
				name: this.opts.name,
				cwd: this.worktrees.repoPath,
				os: process.platform,
				shell: this.opts.shell.kind,
				features: [...SATELLITE_FEATURES],
			},
		});
		client.registerWorkspace(this.opts.name);
		const interval = this.opts.sweepIntervalMs ?? Math.min(this.opts.idleTtlMs, 60_000);
		this.sweepTimer = setInterval(() => void this.sweepIdle(), interval);
		this.opts.logger.info("workspace_worker_started", {
			workspace: this.opts.name,
			repoPath: this.worktrees.repoPath,
			worktreeBaseDir: this.worktrees.baseDir,
		});
		// A reconnect that already reached another build before the worker started.
		if (client.daemonVersionChanged) {
			this.upgradeGate.noteDaemonUpgraded(toDaemonBuild(client.daemonBuild ?? undefined));
		}
	}

	/**
	 * Stop serving: abort in-flight calls and detach listeners. The caller then
	 * disconnects the client; the daemon reaps this session and fails pending
	 * calls with the existing lost-session result. Worktrees stay on disk.
	 */
	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.upgradeGate.dispose();
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		this.sweepTimer = null;
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = null;
		for (const controller of this.inFlight.values()) controller.abort();
		this.inFlight.clear();
		const { client } = this.opts;
		client.off("tool:cancel", this.onCancel);
		client.off("workspace:thread_bound", this.onBound);
		client.off("workspace:thread_unbound", this.onUnbound);
		client.off("daemon:version_changed", this.onDaemonUpgraded);
		this.processTracker.dispose();
	}

	/**
	 * The client's tool-call handler: counts the call as in flight until its
	 * handler returns, so a pending upgrade waits for it (#807).
	 */
	private async serveToolCall(
		call: ToolCallRequest,
		signal?: AbortSignal,
	): Promise<ToolCallResult> {
		this.activeCalls++;
		this.upgradeGate.setTurnActive(true);
		try {
			return await this.handleToolCall(call, signal);
		} finally {
			this.activeCalls--;
			if (this.activeCalls === 0) this.scheduleIdleCheck();
		}
	}

	/**
	 * The client sends `tool:result` in a promise continuation of the handler.
	 * Re-check idleness a macrotask later, after those continuations ran, so a
	 * pending upgrade never swaps the process before the result is on the socket.
	 */
	private scheduleIdleCheck(): void {
		if (this.settleTimer || this.stopped) return;
		this.settleTimer = setTimeout(() => {
			this.settleTimer = null;
			if (!this.stopped) this.upgradeGate.setTurnActive(this.activeCalls > 0);
		}, 0);
	}

	/** Execute one daemon-dispatched client tool call in the thread's worktree. */
	async handleToolCall(call: ToolCallRequest, signal?: AbortSignal): Promise<ToolCallResult> {
		const fail = (text: string): ToolCallResult => ({
			call_id: call.call_id,
			thread_id: call.thread_id,
			content: [{ type: "text", text }],
			is_error: true,
		});
		if (this.stopped) return fail("Error: boundless workspace is shutting down");
		if (signal?.aborted) return fail("Error: tool call cancelled by the daemon");
		if (!this.toolNames.has(call.tool_name)) {
			return fail(`Error: Tool '${call.tool_name}' not found`);
		}
		let tools: ThreadTools;
		try {
			tools = await this.toolsForThread(call.thread_id);
		} catch (error) {
			return fail(`Error: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (this.stopped || signal?.aborted) return fail("Error: tool call cancelled");
		const handler = tools.handlers.get(call.tool_name);
		if (!handler) return fail(`Error: Tool '${call.tool_name}' not found`);

		const controller = new AbortController();
		const key = JSON.stringify([call.thread_id, call.call_id]);
		this.inFlight.set(key, controller);
		const releaseHold = this.worktrees.acquire(call.thread_id);
		try {
			const executionSignal = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;
			const result = await handler(call.arguments ?? {}, executionSignal, tools.cwd);
			return {
				call_id: call.call_id,
				thread_id: call.thread_id,
				content: result.content,
				...(result.isError ? { is_error: true } : {}),
			};
		} catch (error) {
			return fail(`Error: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			releaseHold();
			if (this.inFlight.get(key) === controller) this.inFlight.delete(key);
		}
	}

	/** Remove idle worktrees and drop their cached tool sets. */
	async sweepIdle(): Promise<string[]> {
		const removed = await this.worktrees.sweepIdle();
		for (const threadId of removed) this.threadTools.delete(threadId);
		return removed;
	}

	/** Force-remove a thread's worktree (unbound or deleted thread). */
	async releaseThread(threadId: string): Promise<boolean> {
		this.threadTools.delete(threadId);
		const removed = await this.worktrees.release(threadId);
		this.opts.logger.info("workspace_thread_released", {
			workspace: this.opts.name,
			threadId,
			removed,
		});
		return removed;
	}

	private toolsForThread(threadId: string): Promise<ThreadTools> {
		const cached = this.threadTools.get(threadId);
		if (cached && this.worktrees.threads().includes(threadId)) return cached;
		const built = this.worktrees.ensure(threadId).then((cwd) => ({
			cwd,
			handlers: this.buildTools(this.opts.resolveSandbox(cwd)).handlers,
		}));
		this.threadTools.set(threadId, built);
		built.catch(() => {
			if (this.threadTools.get(threadId) === built) this.threadTools.delete(threadId);
		});
		return built;
	}

	private buildTools(sandbox: ResolvedSandboxConfig) {
		return buildToolSet({
			hostname: this.opts.hostname,
			boundUrl: this.opts.client.getBaseUrl(),
			shell: this.opts.shell,
			sandbox,
			logger: this.opts.logger,
			contextFiles: this.opts.contextFiles,
			processTracker: this.processTracker,
		});
	}

	private systemPromptAddition(): string {
		return `You are connected to a headless boundless workspace "${this.opts.name}" (no terminal is attached; nobody is watching tool calls live).
Host: ${this.opts.hostname}
Repository: ${this.worktrees.repoPath}
Working directory: each thread runs in its own linked git worktree, ${this.worktrees.baseDir}/ws-<thread-id>, created detached at the repository's HEAD on the thread's first tool call. Tools default to that directory and writes are confined to it; other threads cannot see its uncommitted changes. Idle worktrees are removed after a while unless they hold uncommitted changes, so commit or push work you want to keep.
Tool results include provenance metadata showing which host and directory produced them.`;
	}
}

function toDaemonBuild(build: Partial<DaemonBuild> | undefined): DaemonBuild | null {
	return typeof build?.version === "string" && typeof build.commit_hash === "string"
		? { version: build.version, commit_hash: build.commit_hash }
		: null;
}

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Client, Tool } from "@modelcontextprotocol/client";
import {
	createTaskSessionEndpointId,
	createTaskSessionFromClient,
	resultFromTaskOutcome,
	type SerializedTaskReference,
	type TaskEnabledSession,
	type ToolExecution,
	taskViewFromExecutionEvent,
	toolDeclarationFromMcpTool,
} from "@modelcontextprotocol/ext-tasks/client";
import type { JsonValue } from "@modelcontextprotocol/ext-tasks/core";
import type { AppLogger } from "../logging";

/**
 * MCP Tasks (`io.modelcontextprotocol/tasks`, #516) for boundless. One
 * {@link McpTaskRunner} wraps one connected SDK `Client` in an ext-tasks
 * session; task-backed calls record a reference in local state so a task can
 * outlive the turn or the process and still be listed, resumed, or cancelled.
 */

type McpTaskRefStatus = "active" | "detached";

/** One persisted MCP task reference. */
export interface McpTaskRef {
	server: string;
	taskId: string;
	tool: string;
	status: McpTaskRefStatus;
	reference: SerializedTaskReference;
	createdAt: string;
	updatedAt: string;
}

/** Storage for task references. */
export interface McpTaskRefStore {
	list(server?: string): McpTaskRef[];
	get(server: string, taskId: string): McpTaskRef | undefined;
	put(ref: McpTaskRef): void;
	remove(server: string, taskId: string): void;
}

/** One task state transition forwarded to live tool-call status. */
export interface McpTaskStatusUpdate {
	taskId: string;
	status: string;
	statusMessage?: string;
}

export interface McpTaskCallOptions {
	/** Aborting cancels the remote task (`tasks/cancel`), not just local waiting. */
	signal?: AbortSignal;
	onTaskStatus?: (update: McpTaskStatusUpdate) => void;
}

/** Render a task status update as a short status line. */
export function formatMcpTaskStatus(update: McpTaskStatusUpdate): string {
	const head = `task ${update.taskId} ${update.status}`;
	return update.statusMessage ? `${head}: ${update.statusMessage}` : head;
}

function isRef(value: unknown): value is McpTaskRef {
	if (!value || typeof value !== "object") return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.server === "string" &&
		typeof v.taskId === "string" &&
		typeof v.tool === "string" &&
		(v.status === "active" || v.status === "detached") &&
		typeof v.reference === "object" &&
		v.reference !== null
	);
}

/** Default local state file for boundless task references. */
export function defaultMcpTaskRefsPath(): string {
	return join(homedir(), ".bound", "less", "mcp-tasks.json");
}

/**
 * JSON-file task-reference store. Every mutation rewrites the file atomically
 * (temp file + rename); a missing or malformed file reads as empty.
 */
export function createFileMcpTaskRefStore(
	path: string = defaultMcpTaskRefsPath(),
): McpTaskRefStore {
	const read = (): McpTaskRef[] => {
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			const tasks = (parsed as { tasks?: unknown } | null)?.tasks;
			return Array.isArray(tasks) ? tasks.filter(isRef) : [];
		} catch {
			return [];
		}
	};
	const write = (refs: McpTaskRef[]): void => {
		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify({ tasks: refs }, null, "\t")}\n`);
		renameSync(tmp, path);
	};
	const same = (ref: McpTaskRef, server: string, taskId: string) =>
		ref.server === server && ref.taskId === taskId;
	return {
		list: (server) => read().filter((ref) => server === undefined || ref.server === server),
		get: (server, taskId) => read().find((ref) => same(ref, server, taskId)),
		put: (ref) => {
			write([...read().filter((r) => !same(r, ref.server, ref.taskId)), ref]);
		},
		remove: (server, taskId) => {
			const refs = read();
			const next = refs.filter((r) => !same(r, server, taskId));
			if (next.length !== refs.length) write(next);
		},
	};
}

/** Connection identity that scopes serialized task references. */
interface McpTaskEndpointDescriptor {
	name: string;
	transport: string;
	command?: string;
	args?: string[];
	url?: string;
}

interface McpTaskRunnerOptions {
	server: string;
	endpoint: McpTaskEndpointDescriptor;
	store: McpTaskRefStore;
	logger: AppLogger;
}

type CallExecution = ToolExecution<unknown>;

/** Strip `outputSchema` so the task result codec never drops a mismatched payload. */
function declarationFor(tool: Tool): ReturnType<typeof toolDeclarationFromMcpTool> {
	const { outputSchema: _omit, ...rest } = tool;
	return toolDeclarationFromMcpTool(rest as Tool);
}

/**
 * Owns the ext-tasks session for one connected `Client`. Closing detaches
 * in-flight tasks and marks their references `detached` for later resume.
 */
export class McpTaskRunner {
	private readonly inFlight = new Map<string, CallExecution>();
	/** Settles when each task-backed drive has finished its bookkeeping. */
	private readonly draining = new Set<Promise<void>>();
	private closing = false;

	private constructor(
		private readonly session: TaskEnabledSession,
		private readonly options: McpTaskRunnerOptions,
	) {}

	/**
	 * Build a runner for a connected client, or undefined when no session can
	 * be created (e.g. a `2026-07-28` connection needing raw V2 dispatch).
	 */
	static async open(
		client: Client,
		options: McpTaskRunnerOptions,
	): Promise<McpTaskRunner | undefined> {
		try {
			const endpointId = await createTaskSessionEndpointId("boundless-mcp", options.endpoint);
			const session = createTaskSessionFromClient(client, {
				endpointId,
				onError: (error) =>
					options.logger.warn("mcp_tasks_session_error", {
						serverName: options.server,
						error: error.message,
					}),
			});
			return new McpTaskRunner(session, options);
		} catch (error) {
			options.logger.debug("mcp_tasks_session_unavailable", {
				serverName: options.server,
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/** True when the server runs tasks and the tool declares task support. */
	handles(tool: Tool | undefined): tool is Tool {
		if (!tool || !this.session.capabilities.execution) return false;
		const support = (tool as { execution?: { taskSupport?: unknown } }).execution?.taskSupport;
		return support === "optional" || support === "required";
	}

	/** Call a tool through the task session and return the raw `CallToolResult`. */
	async call(
		tool: Tool,
		args: Record<string, unknown>,
		options: McpTaskCallOptions = {},
	): Promise<unknown> {
		const execution = await this.session.callTool(
			tool.name,
			args as Readonly<Record<string, JsonValue>>,
			{
				declaration: declarationFor(tool),
				task: { preference: "prefer" },
				...(options.signal && { signal: options.signal }),
			},
		);
		return this.drive(execution, tool.name, options);
	}

	/** Every persisted reference for this server. */
	list(): McpTaskRef[] {
		return this.options.store.list(this.options.server);
	}

	/** Re-attach to a persisted task and wait for its result. */
	async resume(taskId: string, options: McpTaskCallOptions = {}): Promise<unknown> {
		const ref = this.options.store.get(this.options.server, taskId);
		if (!ref) throw new Error(`No MCP task ${taskId} recorded for ${this.options.server}`);
		if (this.inFlight.has(taskId)) throw new Error(`MCP task ${taskId} is already running`);
		const execution = await this.session.resumeTask(ref.reference, {
			...(options.signal && { signal: options.signal }),
		});
		return this.drive(execution, ref.tool, options, ref);
	}

	/** Send `tasks/cancel` and drop the reference. */
	async cancel(taskId: string): Promise<void> {
		const live = this.inFlight.get(taskId);
		if (live) await live.cancel();
		else await this.session.cancelTask(taskId as never);
		this.options.store.remove(this.options.server, taskId);
	}

	/** Detach in-flight tasks (keeping their references) and close the session. */
	async close(): Promise<void> {
		this.closing = true;
		for (const [taskId, execution] of this.inFlight) {
			this.markDetached(taskId);
			await execution.detach().catch(() => {});
		}
		// Let detached settlements land first: closing the session while a task is
		// still unsettled makes ext-tasks send tasks/cancel for it.
		await Promise.allSettled([...this.draining]);
		this.inFlight.clear();
		await this.session.close().catch(() => {});
	}

	private async drive(
		execution: CallExecution,
		toolName: string,
		options: McpTaskCallOptions,
		existing?: McpTaskRef,
	): Promise<unknown> {
		const { signal, onTaskStatus } = options;
		let taskId: string | undefined;
		if (execution.kind === "task") {
			taskId = execution.handle.taskId;
			const now = new Date().toISOString();
			this.options.store.put({
				server: this.options.server,
				taskId,
				tool: toolName,
				status: "active",
				reference: execution.serializeReference(),
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			});
			this.inFlight.set(taskId, execution);
		}
		let release: () => void = () => {};
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.draining.add(done);
		let cancelling: Promise<boolean> | undefined;
		const onAbort = () => {
			cancelling = execution.cancel().then(
				() => true,
				(error: unknown) => {
					this.options.logger.warn("mcp_tasks_cancel_failed", {
						serverName: this.options.server,
						taskId,
						error: error instanceof Error ? error.message : String(error),
					});
					return false;
				},
			);
		};
		if (signal?.aborted) onAbort();
		else signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const { outcome } = await execution.settle({
				...(signal && { signal }),
				// Never auto-close: closing an unsettled task sends tasks/cancel, which would
				// kill a task this runner just detached for later resume.
				close: false,
				onEvent: (event) => {
					const view = taskViewFromExecutionEvent(event);
					if (!view || !onTaskStatus) return;
					onTaskStatus({
						taskId: view.taskId,
						status: view.status,
						...(view.statusMessage && { statusMessage: view.statusMessage }),
					});
				},
			});
			return resultFromTaskOutcome(outcome);
		} finally {
			signal?.removeEventListener("abort", onAbort);
			if (taskId !== undefined) {
				this.inFlight.delete(taskId);
				// A refused tasks/cancel keeps the reference so the task stays inspectable.
				const cancelled = cancelling ? await cancelling : true;
				if (!cancelled) this.markDetached(taskId);
				else if (!this.closing) this.options.store.remove(this.options.server, taskId);
			}
			this.draining.delete(done);
			release();
		}
	}

	private markDetached(taskId: string | undefined): void {
		if (taskId === undefined) return;
		const ref = this.options.store.get(this.options.server, taskId);
		if (ref) {
			this.options.store.put({ ...ref, status: "detached", updatedAt: new Date().toISOString() });
		}
	}
}

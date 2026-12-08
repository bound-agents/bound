/**
 * Minimal 2025-11-25 MCP Tasks server over InMemoryTransport for tests
 * (#516). Speaks raw JSON-RPC so task-augmented `tools/call`, `tasks/get`,
 * `tasks/result`, `tasks/cancel`, and `tasks/list` run end to end through the
 * real SDK Client and the ext-tasks session.
 */

import { InMemoryTransport } from "@modelcontextprotocol/client";

type Json = Record<string, unknown>;

interface FakeTask {
	taskId: string;
	status: "working" | "input_required" | "completed" | "failed" | "cancelled";
	statusMessage?: string;
	createdAt: string;
	lastUpdatedAt: string;
	result?: Json;
	waiters: Array<() => void>;
}

export interface FakeTasksServer {
	clientTransport: InMemoryTransport;
	tasks: Map<string, FakeTask>;
	calls: Array<{ method: string; params: Json }>;
	/** Finish a working task with a text result. */
	complete(taskId: string, text: string, isError?: boolean): void;
	/** Update a working task's status message. */
	setStatus(taskId: string, statusMessage: string): void;
	waitForTask(): Promise<string>;
}

export interface FakeTasksServerOptions {
	/** Advertise `capabilities.tasks` (defaults to true). */
	tasksCapability?: boolean;
	/** Reject `tasks/cancel` with an error. */
	rejectCancel?: boolean;
	tools?: Json[];
}

const DEFAULT_FAKE_TOOLS: Json[] = [
	{
		name: "slow",
		inputSchema: { type: "object" },
		outputSchema: { type: "object" },
		execution: { taskSupport: "optional" },
	},
	{ name: "plain", inputSchema: { type: "object" } },
];

export async function startFakeTasksServer(
	options: FakeTasksServerOptions = {},
): Promise<FakeTasksServer> {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const tasks = new Map<string, FakeTask>();
	const calls: Array<{ method: string; params: Json }> = [];
	const taskListeners: Array<(id: string) => void> = [];
	let counter = 0;

	const view = (task: FakeTask) => ({
		taskId: task.taskId,
		status: task.status,
		...(task.statusMessage && { statusMessage: task.statusMessage }),
		createdAt: task.createdAt,
		lastUpdatedAt: task.lastUpdatedAt,
		ttl: null,
		pollInterval: 10,
	});
	const send = (message: Json) => {
		void serverTransport.send({ jsonrpc: "2.0", ...message } as never);
	};
	const settle = (task: FakeTask) => {
		for (const waiter of task.waiters.splice(0)) waiter();
	};

	serverTransport.onmessage = (raw) => {
		const message = raw as Json & { id?: number | string; method?: string; params?: Json };
		if (message.id === undefined || typeof message.method !== "string") return;
		const id = message.id;
		const params = message.params ?? {};
		calls.push({ method: message.method, params });
		const reply = (result: Json) => send({ id, result });
		const fail = (code: number, msg: string) => send({ id, error: { code, message: msg } });
		const task = typeof params.taskId === "string" ? tasks.get(params.taskId) : undefined;
		switch (message.method) {
			case "initialize":
				return reply({
					protocolVersion: params.protocolVersion,
					capabilities: {
						tools: {},
						...(options.tasksCapability !== false && {
							tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
						}),
					},
					serverInfo: { name: "fake-tasks", version: "1.0.0" },
				});
			case "tools/list":
				return reply({ tools: options.tools ?? DEFAULT_FAKE_TOOLS });
			case "tools/call": {
				if (params.task === undefined) {
					return reply({ content: [{ type: "text", text: `immediate ${String(params.name)}` }] });
				}
				const now = new Date().toISOString();
				const created: FakeTask = {
					taskId: `task-${++counter}`,
					status: "working",
					createdAt: now,
					lastUpdatedAt: now,
					waiters: [],
				};
				tasks.set(created.taskId, created);
				reply({ task: view(created) });
				for (const listener of taskListeners.splice(0)) listener(created.taskId);
				return;
			}
			case "tasks/get":
				return task ? reply(view(task)) : fail(-32602, "unknown task");
			case "tasks/list":
				return reply({ tasks: [...tasks.values()].map(view) });
			case "tasks/result": {
				if (!task) return fail(-32602, "unknown task");
				const respond = () => {
					if (task.status === "completed" && task.result) reply(task.result);
					else fail(-32603, `task ${task.status}`);
				};
				if (task.status === "working") task.waiters.push(respond);
				else respond();
				return;
			}
			case "tasks/cancel": {
				if (!task) return fail(-32602, "unknown task");
				if (options.rejectCancel) return fail(-32603, "cancel refused");
				task.status = "cancelled";
				task.lastUpdatedAt = new Date().toISOString();
				reply(view(task));
				settle(task);
				return;
			}
			case "ping":
				return reply({});
			default:
				return fail(-32601, `Method not found: ${message.method}`);
		}
	};
	await serverTransport.start();

	return {
		clientTransport,
		tasks,
		calls,
		complete(taskId, text, isError = false) {
			const task = tasks.get(taskId);
			if (!task) throw new Error(`no task ${taskId}`);
			task.status = "completed";
			task.lastUpdatedAt = new Date().toISOString();
			task.result = {
				content: [{ type: "text", text }],
				structuredContent: { text },
				...(isError && { isError: true }),
			};
			settle(task);
		},
		setStatus(taskId, statusMessage) {
			const task = tasks.get(taskId);
			if (!task) throw new Error(`no task ${taskId}`);
			task.statusMessage = statusMessage;
			task.lastUpdatedAt = new Date().toISOString();
		},
		waitForTask() {
			return new Promise((resolve) => taskListeners.push(resolve));
		},
	};
}

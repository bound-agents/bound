/**
 * In-memory ACP test harness.
 *
 * Wires a real SDK client app to a {@link BoundAcpAgent} agent app over
 * a crossed pair of byte streams (no stdio, no subprocess), so tests exercise
 * the real JSON-RPC framing and serialization rather than a stub. The bound
 * daemon is replaced by a {@link MockBoundClient} whose `emit*` helpers inject
 * the WebSocket events the agent routes (stream chunks, thread status, tool
 * calls), and whose method calls are recorded for assertions.
 *
 * Topology (two byte pipes):
 *   agent → client : `a2c`   client → agent : `c2a`
 *   agent app  reads c2a, writes a2c
 *   client app reads a2c, writes c2a
 * {@link agentProxyFor} wraps the client connection's peer context, so calling
 * `initialize` / `newSession` / `prompt` on it sends those requests across the
 * wire to the BoundAcpAgent and returns its responses.
 */

import { onTestFinished } from "bun:test";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentRequestMethod,
	type AgentRequestParamsByMethod,
	client as acpClient,
	type CancelNotification,
	type ClientContext,
	methods,
	ndJsonStream,
	type RequestPermissionRequest,
	type SessionNotification,
} from "@agentclientprotocol/sdk";
import type {
	BoundClient,
	ModelsResponse,
	SendMessageOptions,
	ToolCallRequest,
	ToolCallResult,
	ToolCancelEvent,
} from "@bound/client";
import type { Message, Thread, WsStreamChunk } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { BoundAcpAgent, type BoundAcpAgentOptions, createBoundAcpApp } from "../server";

/** A no-op AppLogger stand-in (the real one writes to files). */
function fakeLogger(): BoundAcpAgentOptions["logger"] {
	return {
		info: () => {},
		warn: () => {},
		error: () => {},
		close: () => {},
	} as unknown as BoundAcpAgentOptions["logger"];
}

export interface MockBoundClient {
	client: BoundClient;
	calls: {
		createThread: number;
		listThreads: number;
		subscribe: string[];
		unsubscribe: string[];
		sendMessage: Array<{ threadId: string; content: string; modelId?: string }>;
		configureTools: number;
		cancelThread: string[];
	};
	models: ModelsResponse;
	/** Drive a stream chunk to the agent's routing. */
	emitStreamChunk(threadId: string, chunk: WsStreamChunk): void;
	/** Drive a thread:status event. */
	emitThreadStatus(threadId: string, active: boolean): void;
	/** Drive a session:evicted event (#695). */
	emitSessionEvicted(threadId: string): void;
	/** Drive a message:created event (e.g. a daemon `role: "alert"` broadcast). */
	emitMessageCreated(message: Partial<Message> & { thread_id: string; role: string }): void;
	/** Invoke the registered tool-call handler and return its result. */
	invokeToolCall(call: ToolCallRequest): Promise<ToolCallResult>;
	/** Set the messages returned by listMessages (for load replay). */
	setMessages(messages: Message[]): void;
	/** Set the threads returned by listThreads. */
	setThreads(threads: Thread[]): void;
	/** Drive the daemon-side tool start, output and socket events (#655). */
	emitToolStarted(event: unknown): void;
	emitToolOutput(event: unknown): void;
	emitConnectionState(state: string): void;
	emitBackgroundCount(threadId: string): void;
	/** Drive a tool:cancel event. */
	emitToolCancel(event: ToolCancelEvent): void;
	/** Set the daemon files returned by getFile. */
	setFiles(files: Record<string, string>): void;
}

/** Builds a mock BoundClient capturing calls and exposing event injectors. */
export function mockBoundClient(): MockBoundClient {
	const listeners = new Map<string, (data: unknown) => void>();
	let toolCallHandler: ((call: ToolCallRequest) => Promise<ToolCallResult>) | null = null;
	let messages: Message[] = [];
	let threads: Thread[] = [];
	let files: Record<string, string> = {};

	const calls: MockBoundClient["calls"] = {
		createThread: 0,
		listThreads: 0,
		subscribe: [],
		unsubscribe: [],
		sendMessage: [],
		configureTools: 0,
		cancelThread: [],
	};
	const models: ModelsResponse = {
		default: "model-default",
		models: [
			{
				id: "model-default",
				display_name: "Model Default",
				provider: "anthropic",
				host: "local",
				via: "local",
				status: "local",
			},
			{
				id: "model-alt",
				display_name: "Model Alt",
				provider: "openai",
				host: "relay",
				via: "relay",
				status: "online",
			},
		],
	};

	const client = {
		connect: () => {},
		disconnect: () => {},
		getBaseUrl: () => "http://localhost:3001",
		createThread: async (): Promise<Thread> => {
			calls.createThread += 1;
			const thread = makeThread(`thread-${calls.createThread}`);
			threads = [thread, ...threads.filter((entry) => entry.id !== thread.id)];
			return thread;
		},
		getThread: async (id: string): Promise<Thread> => makeThread(id),
		listThreads: async (): Promise<Thread[]> => {
			calls.listThreads += 1;
			return threads;
		},
		listMessages: async (): Promise<Message[]> => messages,
		getFile: async (path: string) => {
			if (files[path] === undefined) throw new Error("not found");
			return { content: files[path] };
		},
		subscribe: (id: string) => {
			calls.subscribe.push(id);
		},
		unsubscribe: (id: string) => {
			calls.unsubscribe.push(id);
		},
		configureTools: () => {
			calls.configureTools += 1;
		},
		sendMessage: (threadId: string, content: string, options?: SendMessageOptions) => {
			calls.sendMessage.push({
				threadId,
				content,
				...(options?.modelId ? { modelId: options.modelId } : {}),
			});
			return true;
		},
		cancelThread: async (threadId: string) => {
			calls.cancelThread.push(threadId);
			return { cancelled: true as const, thread_id: threadId };
		},
		listModels: async () => models,
		on: (event: string, handler: (data: unknown) => void) => {
			listeners.set(event, handler);
		},
		off: () => {},
		onToolCall: (handler: (call: ToolCallRequest) => Promise<ToolCallResult>) => {
			toolCallHandler = handler;
		},
	} as unknown as BoundClient;

	return {
		client,
		calls,
		models,
		emitStreamChunk(threadId, chunk) {
			listeners.get("stream:chunk")?.({ thread_id: threadId, chunk });
		},
		emitThreadStatus(threadId, active) {
			listeners.get("thread:status")?.({
				thread_id: threadId,
				active,
				state: active ? "thinking" : "idle",
				tokens: 0,
				model: null,
			});
		},
		emitSessionEvicted(threadId) {
			listeners.get("session:evicted")?.({
				type: "session:evicted",
				thread_id: threadId,
				reason: "superseded_by_new_tool_session",
			});
		},
		emitMessageCreated(message) {
			listeners.get("message:created")?.(message);
		},
		async invokeToolCall(call) {
			if (!toolCallHandler) throw new Error("no tool call handler registered");
			return toolCallHandler(call);
		},
		setMessages(next) {
			messages = next;
		},
		setThreads(next) {
			threads = next;
		},
		emitToolStarted(event) {
			listeners.get("tool:started")?.(event);
		},
		emitToolOutput(event) {
			listeners.get("tool:output")?.(event);
		},
		emitConnectionState(state) {
			listeners.get("connection:state")?.(state);
		},
		emitBackgroundCount(threadId) {
			listeners.get("background:count")?.({ thread_id: threadId, count: 0 });
		},
		emitToolCancel(event) {
			listeners.get("tool:cancel")?.(event);
		},
		setFiles(next) {
			files = next;
		},
	};
}

export function makeThread(id: string): Thread {
	return {
		id,
		user_id: "u",
		interface: "boundless",
		host_origin: "",
		color: 0,
		title: null,
		summary: null,
		summary_through: null,
		summary_model_id: null,
		extracted_through: null,
		created_at: new Date(0).toISOString(),
		last_message_at: new Date(0).toISOString(),
		modified_at: new Date(0).toISOString(),
		deleted: 0,
		model_hint: null,
	} as Thread;
}

/** Records every session/update the agent pushes, and scripts permission answers. */
interface RecordingClient {
	notifications: SessionNotification[];
	/** Resolve each permission request to this option id (FIFO queue, then default). */
	permissionQueue: string[];
	defaultPermission: string;
	permissionRequests: RequestPermissionRequest[];
}

/** Named-method facade over a client-side peer context, mirroring the agent's ACP methods. */
export function agentProxyFor(ctx: ClientContext) {
	const call =
		<M extends AgentRequestMethod>(method: M) =>
		(params: AgentRequestParamsByMethod[M]) =>
			ctx.request(method, params);
	return {
		initialize: call(methods.agent.initialize),
		newSession: call(methods.agent.session.new),
		loadSession: call(methods.agent.session.load),
		listSessions: call(methods.agent.session.list),
		prompt: call(methods.agent.session.prompt),
		closeSession: call(methods.agent.session.close),
		setSessionConfigOption: call(methods.agent.session.setConfigOption),
		cancel: (params: CancelNotification) => ctx.notify(methods.agent.session.cancel, params),
	};
}

export interface AcpHarness {
	/** Client-side proxy — call initialize/newSession/prompt here. */
	agentProxy: ReturnType<typeof agentProxyFor>;
	recording: RecordingClient;
}

/**
 * Spins up the full in-memory stack: a real SDK client app driving a real
 * BoundAcpAgent (served by its SDK agent app) through crossed ndJSON byte streams,
 * backed by the given mock BoundClient. The agent's MCP manager and shell are
 * stubbed so no network or process work happens.
 */
export function makeAcpHarness(
	mock: MockBoundClient,
	overrides?: Partial<BoundAcpAgentOptions>,
): AcpHarness {
	const configDir = join(tmpdir(), `acp-test-config-${randomBytes(4).toString("hex")}`);
	onTestFinished(() => cleanupTmpDir(configDir));

	const a2c = new TransformStream<Uint8Array, Uint8Array>();
	const c2a = new TransformStream<Uint8Array, Uint8Array>();

	const agentStream = ndJsonStream(a2c.writable, c2a.readable);
	const clientStream = ndJsonStream(c2a.writable, a2c.readable);

	const recording: RecordingClient = {
		notifications: [],
		permissionQueue: [],
		defaultPermission: "allow_once",
		permissionRequests: [],
	};

	const clientApp = acpClient({ name: "acp-test-client" })
		.onNotification(methods.client.session.update, ({ params }) => {
			recording.notifications.push(params);
		})
		.onRequest(methods.client.session.requestPermission, ({ params }) => {
			recording.permissionRequests.push(params);
			const optionId = recording.permissionQueue.shift() ?? recording.defaultPermission;
			return { outcome: { outcome: "selected", optionId } };
		});

	// Agent side: BoundAcpAgent under test.
	createBoundAcpApp(
		(conn) =>
			new BoundAcpAgent({
				client: mock.client,
				conn,
				mcpManager: fakeMcpManager(),
				mcpConfigs: [],
				configDir,
				hostname: "testhost",
				shell: fakeShell(),
				sandbox: {
					enabled: false,
					writablePaths: [],
					network: "open",
					onUnavailable: "passthrough",
				},
				logger: fakeLogger(),
				modelId: null,
				...overrides,
			}),
	).connect(agentStream);

	// Client side: the client app's peer context proxies calls across the wire
	// to the BoundAcpAgent.
	const agentProxy = agentProxyFor(clientApp.connect(clientStream).agent);

	return { agentProxy, recording };
}

function fakeShell(): BoundAcpAgentOptions["shell"] {
	return {
		toolName: "boundless_bash",
		label: "bash",
		command: "/bin/sh",
		args: ["-c"],
	} as unknown as BoundAcpAgentOptions["shell"];
}

function fakeMcpManager(): BoundAcpAgentOptions["mcpManager"] {
	return {
		ensureAllEnabled: async () => {},
		getRunningTools: () => new Map(),
		getServerStates: () => new Map(),
		terminateAll: async () => {},
	} as unknown as BoundAcpAgentOptions["mcpManager"];
}

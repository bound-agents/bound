/**
 * ACP client for the Antigravity harness (`agy`), over an injected byte stream.
 *
 * Scope: initialize, new and resumed sessions, model and thinking level with
 * confirmation (R-ET111), prompts with text and image blocks (R-ET98),
 * including a further prompt during a turn, cancel, streamed updates as typed
 * events, the final usage of each prompt (R-ET147: `usage_update` is ignored),
 * and the permission answer from the pure tool policy (R-ET116, R-ET117).
 *
 * Updates go to one event sink per session, set by the caller and independent
 * of prompts: agy overlaps prompts and finishes background work after the
 * prompt that started it has resolved.
 *
 * Seams for later pieces: the byte stream (guest startup), `decidePermission`
 * (hook and written rules share the same decision), and the event sink
 * (database writes, repeat-call guards, R-ET123/R-ET125/R-ET126 results).
 */

import {
	client as acpClient,
	type ClientConnection,
	type ClientContext,
	type ContentBlock,
	methods,
	ndJsonStream,
	type PromptResponse,
	type RequestPermissionRequest,
	type SessionConfigOption,
	type SessionNotification,
	type StopReason,
	type ToolCallContent,
	type ToolCallLocation,
	type Usage,
} from "@agentclientprotocol/sdk/unstable";
import {
	decideToolPermission,
	permissionOutcome,
	type ToolDecision,
	type ToolPolicyContext,
} from "./tool-policy";
import { type AgyModel, parseAgyModels } from "./usage";

interface ByteStream {
	/** Bytes from the harness (its stdout). */
	readable: ReadableStream<Uint8Array>;
	/** Bytes to the harness (its stdin). */
	writable: WritableStream<Uint8Array>;
}

/** The harness's ACP stream ended without our `close()` (process exit or closed pipe). */
export class AgyProcessExitError extends Error {
	override readonly name = "AgyProcessExitError";
}

/** The client was closed by its owner while the request was pending. */
export class AgyClientClosedError extends Error {
	override readonly name = "AgyClientClosedError";
}

/**
 * The harness wrote a line that is not a JSON-RPC message, or one over the
 * size limit. Only the length is kept: the line may hold conversation text.
 */
export class AgyMalformedInputError extends Error {
	override readonly name = "AgyMalformedInputError";
	constructor(readonly length: number) {
		super(`harness wrote a malformed line (${length} bytes)`);
	}
}

/** The harness did not confirm the model; the prompt must not be sent (R-ET111). */
export class AgyConfigNotConfirmedError extends Error {
	override readonly name = "AgyConfigNotConfirmedError";
	constructor(
		readonly configId: string,
		readonly requested: string,
		readonly actual: string | boolean | null,
	) {
		super(`harness did not confirm ${configId}=${requested} (now ${String(actual)})`);
	}
}

interface AgyToolEvent {
	toolCallId: string;
	/** Non-standard programmatic name the harness adds. */
	name: string | null;
	kind: string | null;
	status: string | null;
	title: string | null;
	locations: ToolCallLocation[] | null;
	/** The call's input (`rawInput`), for the stored call and repeat guards (R-ET123, R-ET124). */
	input: unknown;
	/** Non-standard step id the harness adds; groups calls of one model step. */
	messageId: string | null;
	content: ToolCallContent[] | null;
	/** From `rawOutput.exit_code`; status stays `completed` even when non-zero. */
	exitCode: number | null;
	rawOutput: unknown;
}

export type AgyEvent =
	| { type: "text"; text: string }
	| { type: "thinking"; text: string }
	| ({ type: "tool_call" } & AgyToolEvent)
	| ({ type: "tool_call_update" } & AgyToolEvent);

export interface AgyPromptResult {
	stopReason: StopReason;
	/** Usage from this prompt's final response only (R-ET147). */
	usage: Usage | null;
}

export interface AgySessionSettings {
	model: string;
	thoughtLevel: string;
}

/** What the harness actually set. `thoughtLevel` is null when the model offers none. */
export interface AgyAppliedSettings {
	model: string;
	thoughtLevel: string | null;
}

/** A new session and the models the harness advertised with it (R-ET27). */
export interface AgyOpenedSession {
	sessionId: string;
	models: AgyModel[];
}

export interface AgyAcpClientOptions {
	stream: ByteStream;
	/** Permission seam; defaults to the pure policy. */
	decidePermission?: (request: RequestPermissionRequest) => ToolDecision;
	policy?: ToolPolicyContext;
	/** Longest accepted line; longer is malformed input. Defaults to the SDK limit (32 MiB). */
	maxMessageBytes?: number;
}

const MODEL_CONFIG_ID = "model";
const THOUGHT_LEVEL_CONFIG_ID = "thought_level";
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const NEWLINE = 0x0a;

function toolEvent(update: {
	toolCallId: string;
	name?: string | null;
	kind?: string | null;
	status?: string | null;
	title?: string | null;
	locations?: ToolCallLocation[] | null;
	content?: ToolCallContent[] | null;
	rawInput?: unknown;
	rawOutput?: unknown;
}): AgyToolEvent {
	const raw = update.rawOutput;
	const code =
		raw !== null && typeof raw === "object" && "exit_code" in raw
			? (raw as { exit_code: unknown }).exit_code
			: null;
	const messageId = (update as { messageId?: unknown }).messageId;
	return {
		toolCallId: update.toolCallId,
		name: update.name ?? null,
		kind: update.kind ?? null,
		status: update.status ?? null,
		title: update.title ?? null,
		locations: update.locations ?? null,
		input: update.rawInput,
		messageId: typeof messageId === "string" ? messageId : null,
		content: update.content ?? null,
		exitCode: typeof code === "number" ? code : null,
		rawOutput: raw,
	};
}

/** Maps one `session/update` to an event; returns null for updates the turn ignores. */
export function toAgyEvent(notification: SessionNotification): AgyEvent | null {
	const update = notification.update;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			return update.content.type === "text" ? { type: "text", text: update.content.text } : null;
		case "agent_thought_chunk":
			return update.content.type === "text"
				? { type: "thinking", text: update.content.text }
				: null;
		case "tool_call":
			return { type: "tool_call", ...toolEvent(update) };
		case "tool_call_update":
			return { type: "tool_call_update", ...toolEvent(update) };
		default:
			// usage_update and the rest: not summed or stored (R-ET147).
			return null;
	}
}

/**
 * Every path a permission request names: its locations, plus string inputs
 * whose key mentions a path (agy reports `Path`, `AbsolutePath` and similar).
 */
function requestPaths(request: RequestPermissionRequest): string[] {
	const paths = (request.toolCall.locations ?? []).map((location) => location.path);
	const input = request.toolCall.rawInput;
	if (input !== null && typeof input === "object") {
		for (const [key, value] of Object.entries(input)) {
			if (!/path|file|dir/i.test(key)) continue;
			if (typeof value === "string") paths.push(value);
			else if (Array.isArray(value))
				for (const item of value) if (typeof item === "string") paths.push(item);
		}
	}
	return paths;
}

function findOption(
	options: readonly SessionConfigOption[],
	id: string,
): SessionConfigOption | undefined {
	return options.find((entry) => entry.id === id);
}

function currentOf(options: readonly SessionConfigOption[], id: string): string | boolean | null {
	const option = findOption(options, id);
	return option ? option.currentValue : null;
}

export class AgyAcpClient {
	private readonly connection: ClientConnection;
	private readonly agent: ClientContext;
	private readonly sinks = new Map<string, (event: AgyEvent) => void>();
	private readonly maxMessageBytes: number;
	private malformed: AgyMalformedInputError | null = null;
	private closedByOwner = false;

	constructor(options: AgyAcpClientOptions) {
		const policy = options.policy ?? { hasBmsBash: false };
		this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
		const decide =
			options.decidePermission ??
			((request: RequestPermissionRequest) =>
				decideToolPermission(
					{
						name: (request.toolCall as { name?: string | null }).name ?? null,
						kind: request.toolCall.kind ?? null,
						paths: requestPaths(request),
					},
					policy,
				));

		const input = options.stream.readable.pipeThrough(this.malformedLineWatch());
		const stream = ndJsonStream(options.stream.writable, input, {
			maxMessageBytes: this.maxMessageBytes,
		});
		const app = acpClient({ name: "bound-agy" })
			.onNotification(methods.client.session.update, ({ params }) => {
				const event = toAgyEvent(params);
				if (!event) return;
				this.sinks.get(params.sessionId)?.(event);
			})
			.onRequest(methods.client.session.requestPermission, ({ params }) => {
				let decision: ToolDecision;
				try {
					decision = decide(params);
				} catch {
					decision = "deny";
				}
				return { outcome: permissionOutcome(decision, params.options) };
			});
		this.connection = app.connect(stream);
		// Stream loss is reported through the pending calls; `closed` itself must not go unhandled.
		this.connection.closed.catch(() => {});
		this.agent = this.connection.agent;
	}

	/** Resolves when the harness stream ends. */
	get closed(): Promise<void> {
		return this.connection.closed;
	}

	close(): void {
		this.closedByOwner = true;
		this.connection.close(new AgyClientClosedError("client closed"));
	}

	/**
	 * Sets the one receiver of a session's updates, whether or not a prompt is
	 * pending. Null removes it; updates without a sink are dropped.
	 */
	setEventSink(sessionId: string, sink: ((event: AgyEvent) => void) | null): void {
		if (sink) this.sinks.set(sessionId, sink);
		else this.sinks.delete(sessionId);
	}

	async initialize() {
		return this.call(() =>
			this.agent.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} }),
		);
	}

	async newSession(cwd: string): Promise<string> {
		return (await this.openSession(cwd)).sessionId;
	}

	/** Opens a session and returns the models its `session/new` result lists (R-ET27). */
	async openSession(cwd: string): Promise<AgyOpenedSession> {
		const response = await this.call(() =>
			this.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }),
		);
		return { sessionId: response.sessionId, models: parseAgyModels(response) };
	}

	async resumeSession(sessionId: string, cwd: string): Promise<void> {
		await this.call(() =>
			this.agent.request(methods.agent.session.resume, { sessionId, cwd, mcpServers: [] }),
		);
	}

	/**
	 * Sets model then thinking level (R-ET111). The model must be confirmed by
	 * the last `configOptions` response, including after the thinking level is
	 * set, since agy may pick another model for a level. The thinking level is
	 * not failed on: the level agy set, or null when it offers none, is returned
	 * for the caller to report.
	 */
	async configure(sessionId: string, settings: AgySessionSettings): Promise<AgyAppliedSettings> {
		let options = await this.setOption(sessionId, MODEL_CONFIG_ID, settings.model);
		this.confirmModel(options, settings.model);
		if (!findOption(options, THOUGHT_LEVEL_CONFIG_ID))
			return { model: settings.model, thoughtLevel: null };
		options = await this.setOption(sessionId, THOUGHT_LEVEL_CONFIG_ID, settings.thoughtLevel);
		this.confirmModel(options, settings.model);
		const level = currentOf(options, THOUGHT_LEVEL_CONFIG_ID);
		return { model: settings.model, thoughtLevel: typeof level === "string" ? level : null };
	}

	/**
	 * Sends one prompt: text, or content blocks including images (R-ET98). A
	 * further prompt during a running turn is another call on the same session;
	 * each resolves with its own final usage. Updates go to the session's sink.
	 */
	async prompt(
		sessionId: string,
		prompt: string | readonly ContentBlock[],
	): Promise<AgyPromptResult> {
		const blocks: ContentBlock[] =
			typeof prompt === "string" ? [{ type: "text", text: prompt }] : [...prompt];
		const response: PromptResponse = await this.call(() =>
			this.agent.request(methods.agent.session.prompt, { sessionId, prompt: blocks }),
		);
		return { stopReason: response.stopReason, usage: response.usage ?? null };
	}

	/** Asks the harness to stop the running turn. Safe after the turn ended. */
	async cancel(sessionId: string): Promise<void> {
		if (this.connection.signal.aborted) return;
		await this.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
	}

	private async setOption(
		sessionId: string,
		configId: string,
		value: string,
	): Promise<SessionConfigOption[]> {
		const response = await this.call(() =>
			this.agent.request(methods.agent.session.setConfigOption, { sessionId, configId, value }),
		);
		return response.configOptions;
	}

	private confirmModel(options: readonly SessionConfigOption[], model: string): void {
		const actual = currentOf(options, MODEL_CONFIG_ID);
		if (actual !== model) throw new AgyConfigNotConfirmedError(MODEL_CONFIG_ID, model, actual);
	}

	/** Runs a request and turns stream loss into a distinct error. */
	private async call<T>(send: () => Promise<T>): Promise<T> {
		try {
			return await send();
		} catch (error) {
			await Promise.race([
				this.connection.closed,
				new Promise((resolve) => setTimeout(resolve, 0)),
			]);
			if (this.malformed) throw this.malformed;
			if (this.closedByOwner) throw new AgyClientClosedError("client closed", { cause: error });
			if (this.connection.signal.aborted)
				throw new AgyProcessExitError("harness stream ended", { cause: error });
			throw error;
		}
	}

	private reject(length: number): void {
		if (this.malformed) return;
		this.malformed = new AgyMalformedInputError(length);
		queueMicrotask(() => this.connection.close(this.malformed));
	}

	/**
	 * Passes bytes through and records the first unparseable or oversized line.
	 * Each chunk is scanned once and a line is joined once, so long lines in
	 * many chunks cost linear time.
	 */
	private malformedLineWatch(): TransformStream<Uint8Array, Uint8Array> {
		const decoder = new TextDecoder();
		let pending: Uint8Array[] = [];
		let pendingBytes = 0;
		const check = (line: Uint8Array) => {
			if (this.malformed) return;
			const text = decoder.decode(line).trim();
			if (!text) return;
			try {
				JSON.parse(text);
			} catch {
				this.reject(line.byteLength);
			}
		};
		const take = (tail: Uint8Array): Uint8Array => {
			if (pending.length === 0) return tail;
			const line = new Uint8Array(pendingBytes + tail.byteLength);
			let at = 0;
			for (const part of pending) {
				line.set(part, at);
				at += part.byteLength;
			}
			line.set(tail, at);
			pending = [];
			pendingBytes = 0;
			return line;
		};
		return new TransformStream({
			transform: (chunk, controller) => {
				if (this.malformed) return;
				let start = 0;
				let newline = chunk.indexOf(NEWLINE, start);
				while (newline !== -1) {
					const tail = chunk.subarray(start, newline);
					if (pendingBytes + tail.byteLength > this.maxMessageBytes) {
						this.reject(pendingBytes + tail.byteLength);
						return;
					}
					check(take(tail));
					if (this.malformed) return;
					start = newline + 1;
					newline = chunk.indexOf(NEWLINE, start);
				}
				if (start < chunk.byteLength) {
					const tail = chunk.slice(start);
					pending.push(tail);
					pendingBytes += tail.byteLength;
					if (pendingBytes > this.maxMessageBytes) {
						this.reject(pendingBytes);
						return;
					}
				}
				controller.enqueue(chunk);
			},
			flush: () => {
				if (pendingBytes > 0) check(take(new Uint8Array(0)));
			},
		});
	}
}

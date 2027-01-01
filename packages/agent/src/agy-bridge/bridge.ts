/**
 * The Antigravity MCP bridge (2026-12-29-antigravity-external-turns.md R-ET127 to R-ET140).
 *
 * One bridge serves one harness process. The first `initialize` carrying the
 * token claims it; the claimed session's transport and server live on the
 * bridge, not on a listener, so a listener restart keeps the session (R-ET137).
 * Tools are offered only while a prompt is open, and only that turn's tools
 * (R-ET140); every call runs through `ToolCallDispatcher.runInline`, scoped to
 * the claimed session so a repeated MCP request ID returns the same call (R-ET129).
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { ToolDefinition } from "@bound/llm";
import type { ParsedToolCall } from "@bound/loop";
import {
	ProtocolError,
	ProtocolErrorCode,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { InlineCallResult, ToolCallDispatcher } from "../tool-call-dispatcher";
import { BRIDGE_PATH } from "./config";

/** Keep-alive interval on open calls; R-ET132 requires at most 10 s. */
const DEFAULT_BRIDGE_KEEP_ALIVE_MS = 5_000;
const MAX_KEEP_ALIVE_MS = 10_000;
/**
 * `runInline`'s own limit for an aborted call to settle (R-ET133). `runInline`
 * owns that timer and stores the `outcome unknown` pair itself.
 */
const RUN_INLINE_CANCEL_SETTLE_MS = 10_000;
/**
 * The bridge's backstop for a cancelled call, a workspace-sync hook included:
 * 5 s past `runInline`'s limit so the two timers never race. It only answers a
 * call whose `runInline` or hook did not settle at all.
 */
const DEFAULT_BRIDGE_CANCEL_SETTLE_MS = RUN_INLINE_CANCEL_SETTLE_MS + 5_000;
/** Longest raw base64url request ID kept in a call ID; longer ones are hashed (R-ET129). */
const MAX_RAW_REQUEST_ID_CHARS = 24;

/** The bms_* file tools that the harness's built-in tools replace when the loop has `bms_bash` (R-ET116, R-ET127). */
const REPLACED_FILE_TOOLS: ReadonlySet<string> = new Set([
	"bms_read",
	"bms_write",
	"bms_edit",
	"bms_search",
]);

export type BridgeDispatcher = Pick<ToolCallDispatcher, "runInline">;

interface BridgeLogger {
	warn(message: string, context?: Record<string, unknown>): void;
}

export interface AgyBridgeOptions {
	/** The harness start's bridge token (R-ET135). */
	token: string;
	/** SSE keep-alive interval on open calls; 1 to 10 000 ms (R-ET132). */
	keepAliveMs?: number;
	/**
	 * Backstop for a cancelled call or workspace-sync hook to settle before it is
	 * answered (R-ET133); 15 s by default, 5 s past `runInline`'s own 10 s limit.
	 */
	cancelSettleMs?: number;
	/**
	 * A second session tried to claim the token (R-ET139); `promptSent` says whether a
	 * prompt was opened. It also fires once the claimed session is `lost`, which is
	 * harmless: a lost session is never served again (R-ET138).
	 */
	onSecondClaimAttempt?: (attempt: { promptSent: boolean }) => void;
	/** The claimed session can no longer be served (R-ET138). */
	onSessionLost?: () => void;
	/**
	 * Runs before each call (workspace sync, R-ET141); a throw refuses the call, and so
	 * does a prompt close while it is still running. A refused call never started, so it
	 * leaves no `tool_call`/`tool_result` row and a repeat after the sync recovers can run.
	 */
	beforeToolCall?: (call: ParsedToolCall) => void | Promise<void>;
	/**
	 * Runs after each call with its result (workspace sync, R-ET141); a throw is only
	 * logged. After a prompt close it gets the settle backstop and is then left behind.
	 */
	afterToolCall?: (call: ParsedToolCall, result: InlineCallResult) => void | Promise<void>;
	logger?: BridgeLogger;
}

export interface BridgeListener {
	port: number;
	stop(): void;
}

export interface BridgePrompt {
	/** Aborted when the prompt closes. */
	readonly signal: AbortSignal;
	/** Close the prompt: refuse new calls, cancel running ones and wait for them to settle (R-ET133). */
	close(): Promise<void>;
}

interface OpenPrompt {
	dispatcher: BridgeDispatcher;
	modelId: string;
	tools: Map<string, ToolDefinition>;
	controller: AbortController;
	inFlight: Set<Promise<unknown>>;
	closing?: Promise<void>;
}

type ClaimState = "none" | "claiming" | "claimed" | "lost";

/** Drops the bms_* file tools that the built-in tools replace when the list has `bms_bash` (R-ET127). */
export function filterBridgeTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
	if (!tools.some((t) => t.function.name === "bms_bash")) return [...tools];
	return tools.filter((t) => !REPLACED_FILE_TOOLS.has(t.function.name));
}

/**
 * A JSON-RPC request ID as a tool call ID (R-ET129): kind-tagged so `1` and `"1"`
 * differ, tagged with the claiming session so two harness sessions' request `1` in
 * one thread differ, base64url so it is a valid call ID for every provider, and
 * hashed when long so the whole ID stays within 40 characters. The same session
 * and request ID always give the same call ID.
 */
export function encodeMcpRequestId(id: string | number, sessionId: string): string {
	const kind = typeof id === "number" ? "n" : "s";
	const session = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 8);
	const raw = Buffer.from(String(id), "utf8").toString("base64url");
	if (raw.length <= MAX_RAW_REQUEST_ID_CHARS) return `mcp${kind}_${session}_${raw}`;
	const hashed = digest(String(id)).toString("base64url").slice(0, MAX_RAW_REQUEST_ID_CHARS);
	return `mcp${kind}h_${session}_${hashed}`;
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function jsonError(status: number, code: number, message: string): Response {
	return Response.json(
		{ jsonrpc: "2.0", error: { code, message }, id: null },
		{ status, headers: { "content-type": "application/json" } },
	);
}

function isInitialize(message: unknown): boolean {
	return (
		typeof message === "object" &&
		message !== null &&
		(message as { method?: unknown }).method === "initialize"
	);
}

function inputSchema(parameters: Record<string, unknown>): Record<string, unknown> {
	return parameters.type === "object" ? parameters : { ...parameters, type: "object" };
}

export class AgyBridge {
	readonly keepAliveMs: number;
	readonly cancelSettleMs: number;
	private readonly tokenDigest: Buffer;
	private readonly listeners = new Set<ReturnType<typeof Bun.serve>>();
	private state: ClaimState = "none";
	private sessionId: string | undefined;
	private transport: WebStandardStreamableHTTPServerTransport | undefined;
	private server: Server | undefined;
	private prompt: OpenPrompt | null = null;
	private promptSent = false;
	private closed = false;

	constructor(private readonly options: AgyBridgeOptions) {
		if (!options.token) throw new Error("bridge token is empty");
		const keepAliveMs = options.keepAliveMs ?? DEFAULT_BRIDGE_KEEP_ALIVE_MS;
		if (!Number.isInteger(keepAliveMs) || keepAliveMs < 1 || keepAliveMs > MAX_KEEP_ALIVE_MS) {
			throw new Error(`bridge keepAliveMs must be 1 to ${MAX_KEEP_ALIVE_MS}, got ${keepAliveMs}`);
		}
		this.keepAliveMs = keepAliveMs;
		this.cancelSettleMs = options.cancelSettleMs ?? DEFAULT_BRIDGE_CANCEL_SETTLE_MS;
		this.tokenDigest = digest(options.token);
	}

	/**
	 * Start a loopback listener; the claimed session outlives it (R-ET137). A restart
	 * must either reuse the previous port (`listen(port)`) or refresh the harness's
	 * `bridgeInternalRoute`, which still points at the old port.
	 */
	async listen(port = 0): Promise<BridgeListener> {
		if (this.closed) throw new Error("bridge is closed");
		const server = Bun.serve({
			port,
			hostname: "127.0.0.1",
			idleTimeout: 0,
			fetch: (req) => this.handle(req),
		});
		this.listeners.add(server);
		return {
			port: server.port as number,
			stop: () => {
				this.listeners.delete(server);
				server.stop(true);
			},
		};
	}

	/** The claimed session is still held and can be served (R-ET138). */
	isSessionServable(): boolean {
		return !this.closed && this.state === "claimed";
	}

	/**
	 * Open a prompt for one turn's tools (R-ET140). One prompt at a time. The prompt
	 * spans the whole turn: further prompts to the harness within it (R-ET124, R-ET130)
	 * must not close and reopen it while background calls run, since a close cancels them.
	 */
	openPrompt(opts: {
		dispatcher: BridgeDispatcher;
		modelId: string;
		tools: readonly ToolDefinition[];
	}): BridgePrompt {
		if (this.closed) throw new Error("bridge is closed");
		if (this.prompt) throw new Error("a prompt is already open on this bridge");
		const prompt: OpenPrompt = {
			dispatcher: opts.dispatcher,
			modelId: opts.modelId,
			tools: new Map(filterBridgeTools(opts.tools).map((t) => [t.function.name, t])),
			controller: new AbortController(),
			inFlight: new Set(),
		};
		this.prompt = prompt;
		this.promptSent = true;
		this.toolListChanged();
		return {
			signal: prompt.controller.signal,
			close: () => this.closePrompt(prompt),
		};
	}

	/** Close every listener, the open prompt and the claimed session. */
	async close(): Promise<void> {
		if (this.closed) return;
		const prompt = this.prompt;
		if (prompt) await this.closePrompt(prompt);
		this.closed = true;
		for (const listener of this.listeners) listener.stop(true);
		this.listeners.clear();
		await this.server?.close().catch(() => undefined);
	}

	private closePrompt(prompt: OpenPrompt): Promise<void> {
		prompt.closing ??= (async () => {
			if (this.prompt === prompt) this.prompt = null;
			prompt.controller.abort();
			// Each call's hooks and runInline are bounded by cancelSettleMs once the prompt
			// aborts, so this wait is too.
			await Promise.allSettled([...prompt.inFlight]);
			if (!this.closed) this.toolListChanged();
		})();
		return prompt.closing;
	}

	private toolListChanged(): void {
		if (this.state !== "claimed" || !this.server) return;
		this.server.sendToolListChanged().catch((error) =>
			this.options.logger?.warn("[agy-bridge] tools/list_changed not sent", {
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}

	private tokenMatches(req: Request): boolean {
		const header = req.headers.get("authorization") ?? "";
		const match = /^Bearer (.+)$/.exec(header);
		if (!match) return false;
		return timingSafeEqual(digest(match[1] as string), this.tokenDigest);
	}

	private async handle(req: Request): Promise<Response> {
		if (new URL(req.url).pathname !== BRIDGE_PATH) return new Response(null, { status: 404 });
		if (!this.tokenMatches(req)) return jsonError(401, -32000, "Unauthorized");
		if (this.closed) return jsonError(404, -32001, "Session not found");

		let parsedBody: unknown;
		if (req.method === "POST") {
			try {
				parsedBody = JSON.parse(await req.text());
			} catch {
				return jsonError(400, ProtocolErrorCode.ParseError, "Parse error: Invalid JSON");
			}
			const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
			if (messages.some(isInitialize)) return this.claim(req, parsedBody);
		}

		const sessionId = req.headers.get("mcp-session-id");
		if (!sessionId) return jsonError(400, -32000, "Bad Request: Mcp-Session-Id header is required");
		if (this.state !== "claimed" || !this.transport || sessionId !== this.sessionId) {
			return jsonError(404, -32001, "Session not found");
		}
		return this.transport.handleRequest(req, parsedBody === undefined ? undefined : { parsedBody });
	}

	/** The first `initialize` claims the token; every later one is refused (R-ET136, R-ET139). */
	private async claim(req: Request, parsedBody: unknown): Promise<Response> {
		if (this.state !== "none") {
			try {
				this.options.onSecondClaimAttempt?.({ promptSent: this.promptSent });
			} catch (error) {
				this.options.logger?.warn("[agy-bridge] onSecondClaimAttempt threw", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return jsonError(409, -32000, "Conflict: the bridge token is already claimed");
		}
		this.state = "claiming";
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: () => randomUUID(),
			enableJsonResponse: false,
			keepAliveMs: this.keepAliveMs,
			onsessionclosed: () => this.sessionLost(transport),
		});
		const server = this.buildServer();
		server.onclose = () => this.sessionLost(transport);
		try {
			await server.connect(transport);
			this.transport = transport;
			this.server = server;
			const response = await transport.handleRequest(req, { parsedBody });
			if (response.status === 200 && transport.sessionId) {
				this.sessionId = transport.sessionId;
				this.state = "claimed";
			} else {
				this.resetClaim(server);
			}
			return response;
		} catch (error) {
			this.resetClaim(server);
			throw error;
		}
	}

	/** A failed `initialize` leaves the token unclaimed. */
	private resetClaim(server: Server): void {
		this.transport = undefined;
		this.server = undefined;
		this.sessionId = undefined;
		this.state = "none";
		server.onclose = undefined;
		void server.close().catch(() => undefined);
	}

	private sessionLost(transport: WebStandardStreamableHTTPServerTransport): void {
		if (this.transport !== transport || this.state !== "claimed") return;
		this.state = "lost";
		if (this.closed) return;
		try {
			this.options.onSessionLost?.();
		} catch (error) {
			this.options.logger?.warn("[agy-bridge] onSessionLost threw", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	private buildServer(): Server {
		const server = new Server(
			{ name: "bound", version: "1" },
			{ capabilities: { tools: { listChanged: true } } },
		);
		server.setRequestHandler("tools/list", async () => ({
			tools: [...(this.prompt?.tools.values() ?? [])].map((t) => ({
				name: t.function.name,
				description: t.function.description,
				inputSchema: inputSchema(t.function.parameters) as { type: "object" },
			})),
		}));
		server.setRequestHandler("tools/call", async (request, ctx) => {
			const prompt = this.prompt;
			const name = request.params.name;
			if (!prompt) {
				throw new ProtocolError(
					ProtocolErrorCode.InvalidRequest,
					"No prompt is open on this bridge",
				);
			}
			if (!prompt.tools.has(name)) {
				throw new ProtocolError(
					ProtocolErrorCode.InvalidParams,
					`Tool "${name}" is not offered in this turn`,
				);
			}
			const input = (request.params.arguments ?? {}) as Record<string, unknown>;
			const call: ParsedToolCall = {
				id: encodeMcpRequestId(ctx.mcpReq.id, this.sessionId as string),
				name,
				input,
				argsJson: JSON.stringify(input),
			};
			const work = this.runCall(prompt, call, ctx.mcpReq.signal);
			prompt.inFlight.add(work);
			try {
				const result = await work;
				return {
					content: [{ type: "text" as const, text: result.content }],
					isError: result.exitCode !== 0,
				};
			} finally {
				prompt.inFlight.delete(work);
			}
		});
		return server;
	}

	private async runCall(
		prompt: OpenPrompt,
		call: ParsedToolCall,
		requestSignal: AbortSignal,
	): Promise<InlineCallResult> {
		const signal = AbortSignal.any([prompt.controller.signal, requestSignal]);
		const before = await this.boundBy(
			Promise.resolve().then(() => this.options.beforeToolCall?.(call)),
			signal,
		);
		if (!before || "error" in before) {
			const reason = before
				? before.error instanceof Error
					? before.error.message
					: String(before.error)
				: "the workspace sync before it did not finish before the call was cancelled";
			return {
				content: `Error: tool "${call.name}" was not run: ${reason}`,
				exitCode: 1,
				stored: false,
			};
		}
		const result = await this.settleWithin(
			prompt.dispatcher.runInline(call, {
				modelId: prompt.modelId,
				signal,
				scope: this.sessionId as string,
			}),
			signal,
			call,
		);
		const after = await this.boundBy(
			Promise.resolve().then(() => this.options.afterToolCall?.(call, result)),
			signal,
		);
		if (!after || "error" in after) {
			this.options.logger?.warn(
				after ? "[agy-bridge] afterToolCall threw" : "[agy-bridge] afterToolCall did not settle",
				{
					toolName: call.name,
					...(after
						? { error: after.error instanceof Error ? after.error.message : String(after.error) }
						: {}),
				},
			);
		}
		return result;
	}

	/** The call's result, or `outcome unknown` when it was cancelled and did not settle in time (R-ET133). */
	private async settleWithin(
		work: Promise<InlineCallResult>,
		signal: AbortSignal,
		call: ParsedToolCall,
	): Promise<InlineCallResult> {
		const settled = await this.boundBy(work, signal);
		if (!settled) {
			return {
				content: `Error: tool "${call.name}" outcome unknown: it did not confirm it stopped; check whether it ran before repeating it`,
				exitCode: 1,
				stored: false,
				cancellation: "unconfirmed",
			};
		}
		if ("error" in settled) {
			const { error } = settled;
			return {
				content: `Error: ${error instanceof Error ? error.message : String(error)}`,
				exitCode: 1,
				stored: false,
			};
		}
		return settled.value;
	}

	/** How `work` settled, or null when `signal` aborted and it did not settle within `cancelSettleMs`. */
	private boundBy<T>(
		work: Promise<T>,
		signal: AbortSignal,
	): Promise<{ value: T } | { error: unknown } | null> {
		return new Promise((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => {
				timer = setTimeout(() => resolve(null), this.cancelSettleMs);
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
			work
				.then(
					(value) => resolve({ value }),
					(error: unknown) => resolve({ error }),
				)
				.finally(() => {
					if (timer) clearTimeout(timer);
					signal.removeEventListener("abort", onAbort);
				});
		});
	}
}

/**
 * Elicitation broker for the Bound server (#525).
 *
 * An MCP server sends `elicitation/create` mid tool call to ask the operator a
 * question (form mode) or to send them to a URL (URL mode). The broker decides
 * whether anyone can answer: when the triggering thread has a live
 * interactive surface (a web/WS subscriber, probed through
 * {@link McpElicitationBroker.setInteractiveSurfaceProbe}) it queues a pending
 * elicitation, announces it on the event bus, and waits for
 * {@link McpElicitationBroker.respond}. With no surface (background task
 * threads, headless hosts) it declines at once so the server never hangs.
 * Pending elicitations live in memory only; a timeout or the server's own
 * cancellation settles them as `cancel`.
 */
import { randomUUID } from "node:crypto";
import type {
	ElicitationRequestedSchema,
	ElicitationResponse,
	Logger,
	PendingMcpElicitation,
	TypedEventEmitter,
} from "@bound/shared";
import { validateElicitationContent } from "@bound/shared";
import type { ElicitRequestParams, ElicitResult } from "@modelcontextprotocol/client";

/** How long a pending elicitation waits for the operator before it cancels. */
const DEFAULT_ELICITATION_TIMEOUT_MS = 10 * 60_000;

/** One incoming `elicitation/create` request as seen by the handler. */
interface McpElicitationRequest {
	serverName: string;
	/** Thread whose in-flight tool call the request belongs to, when known. */
	threadId?: string;
	params: ElicitRequestParams;
	/** Aborts when the server cancels the request or the connection drops. */
	signal?: AbortSignal;
}

/** Handler {@link MCPClient} calls for each `elicitation/create` request. */
export type McpElicitationHandler = (request: McpElicitationRequest) => Promise<ElicitResult>;

/** True when someone can answer an elicitation for `threadId` (undefined: any surface). */
type InteractiveSurfaceProbe = (threadId?: string) => boolean;

type RespondResult = { ok: true } | { ok: false; status: 400 | 404; error: string };

interface PendingEntry {
	view: PendingMcpElicitation;
	settle: (result: ElicitResult) => void;
}

export class McpElicitationBroker {
	private readonly eventBus: TypedEventEmitter;
	private readonly timeoutMs: number;
	private readonly logger?: Pick<Logger, "info" | "warn">;
	private readonly now: () => number;
	private probe: InteractiveSurfaceProbe;
	private readonly pending = new Map<string, PendingEntry>();

	constructor(options: {
		eventBus: TypedEventEmitter;
		timeoutMs?: number;
		logger?: Pick<Logger, "info" | "warn">;
		hasInteractiveSurface?: InteractiveSurfaceProbe;
		now?: () => number;
	}) {
		this.eventBus = options.eventBus;
		this.timeoutMs = options.timeoutMs ?? DEFAULT_ELICITATION_TIMEOUT_MS;
		this.logger = options.logger;
		this.now = options.now ?? Date.now;
		this.probe = options.hasInteractiveSurface ?? (() => false);
	}

	/** Install the live-surface probe once the WebSocket handler exists. */
	setInteractiveSurfaceProbe(probe: InteractiveSurfaceProbe): void {
		this.probe = probe;
	}

	/** The handler to inject into every {@link MCPClient}. */
	readonly handle: McpElicitationHandler = (request) => {
		const { serverName, threadId, params, signal } = request;
		if (signal?.aborted) return Promise.resolve({ action: "cancel" });
		let interactive = false;
		try {
			interactive = this.probe(threadId);
		} catch {
			interactive = false;
		}
		if (!interactive) {
			this.logger?.info("[mcp] elicitation declined: no interactive surface", {
				server: serverName,
				...(threadId && { threadId }),
			});
			return Promise.resolve({ action: "decline" });
		}

		const id = randomUUID();
		const createdMs = this.now();
		const view: PendingMcpElicitation =
			params.mode === "url"
				? {
						id,
						serverName,
						threadId: threadId ?? null,
						mode: "url",
						message: params.message,
						url: params.url,
						elicitationId: params.elicitationId,
						createdAt: new Date(createdMs).toISOString(),
						expiresAt: new Date(createdMs + this.timeoutMs).toISOString(),
					}
				: {
						id,
						serverName,
						threadId: threadId ?? null,
						mode: "form",
						message: params.message,
						requestedSchema: params.requestedSchema as ElicitationRequestedSchema,
						createdAt: new Date(createdMs).toISOString(),
						expiresAt: new Date(createdMs + this.timeoutMs).toISOString(),
					};

		return new Promise<ElicitResult>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const onAbort = () => settle({ action: "cancel" });
			const settle = (result: ElicitResult) => {
				if (!this.pending.delete(id)) return;
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				this.eventBus.emit("mcp:elicitation", { kind: "resolved", id, action: result.action });
				resolve(result);
			};
			this.pending.set(id, { view, settle });
			timer = setTimeout(() => {
				this.logger?.warn("[mcp] elicitation timed out", { server: serverName, id });
				settle({ action: "cancel" });
			}, this.timeoutMs);
			(timer as { unref?: () => void }).unref?.();
			signal?.addEventListener("abort", onAbort, { once: true });
			this.eventBus.emit("mcp:elicitation", { kind: "created", elicitation: view });
		});
	};

	/** Pending elicitations, oldest first. */
	list(): PendingMcpElicitation[] {
		return [...this.pending.values()].map((entry) => entry.view);
	}

	get(id: string): PendingMcpElicitation | undefined {
		return this.pending.get(id)?.view;
	}

	/**
	 * Settle a pending elicitation with the operator's answer. Accepted form
	 * content is validated against the requested schema; URL-mode accepts
	 * carry no content.
	 */
	respond(id: string, response: ElicitationResponse): RespondResult {
		const entry = this.pending.get(id);
		if (!entry) return { ok: false, status: 404, error: "elicitation not found" };
		const { action } = response;
		if (action !== "accept" && action !== "decline" && action !== "cancel") {
			return { ok: false, status: 400, error: "action must be accept, decline, or cancel" };
		}
		if (action !== "accept" || entry.view.mode === "url") {
			entry.settle({ action });
			return { ok: true };
		}
		const schema = entry.view.requestedSchema ?? { type: "object", properties: {} };
		const checked = validateElicitationContent(schema, response.content ?? {});
		if (!checked.ok) return { ok: false, status: 400, error: checked.error };
		entry.settle({ action: "accept", content: checked.value });
		return { ok: true };
	}

	/** Cancel every pending elicitation (shutdown). */
	cancelAll(): void {
		for (const entry of [...this.pending.values()]) entry.settle({ action: "cancel" });
	}
}

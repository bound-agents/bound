/**
 * Elicitation queue for boundless (#525).
 *
 * `McpServerManager` hands each server-initiated `elicitation/create` to an
 * injectable handler. In the TUI that handler is {@link ElicitationQueue.handle}:
 * requests queue FIFO, the TUI renders the head through `subscribe` /
 * `current`, and the operator's answer settles it through `respond`. A server
 * cancellation (abort signal) settles the request as `cancel` and drops it.
 */
import type { ElicitationContent, ElicitationRequestedSchema } from "@bound/shared";
import { validateElicitationContent } from "@bound/shared";
import type { ElicitRequestParams, ElicitResult } from "@modelcontextprotocol/client";

/** Handler the manager calls for each `elicitation/create` request. */
export type ElicitationHandler = (request: {
	serverName: string;
	params: ElicitRequestParams;
	signal?: AbortSignal;
}) => Promise<ElicitResult>;

/** One queued elicitation as the TUI renders it. */
export interface QueuedElicitation {
	id: number;
	serverName: string;
	mode: "form" | "url";
	message: string;
	requestedSchema?: ElicitationRequestedSchema;
	url?: string;
}

/** Headless default: answer every request with a clean decline. */
export const declineElicitation: ElicitationHandler = async () => ({ action: "decline" });

interface Entry {
	view: QueuedElicitation;
	settle: (result: ElicitResult) => void;
}

export class ElicitationQueue {
	private readonly entries: Entry[] = [];
	private readonly listeners = new Set<() => void>();
	private nextId = 1;

	readonly handle: ElicitationHandler = ({ serverName, params, signal }) => {
		if (signal?.aborted) return Promise.resolve({ action: "cancel" });
		const id = this.nextId++;
		const view: QueuedElicitation =
			params.mode === "url"
				? { id, serverName, mode: "url", message: params.message, url: params.url }
				: {
						id,
						serverName,
						mode: "form",
						message: params.message,
						requestedSchema: params.requestedSchema as ElicitationRequestedSchema,
					};
		return new Promise<ElicitResult>((resolve) => {
			const onAbort = () => this.settle(id, { action: "cancel" });
			this.entries.push({
				view,
				settle: (result) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(result);
				},
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			this.notify();
		});
	};

	/** The elicitation awaiting an answer, or null. */
	current(): QueuedElicitation | null {
		return this.entries[0]?.view ?? null;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Answer elicitation `id`. Accepted form content is validated against the
	 * requested schema; an invalid answer returns the error and leaves the
	 * request queued.
	 */
	respond(
		id: number,
		action: "accept" | "decline" | "cancel",
		content?: ElicitationContent,
	): { ok: true } | { ok: false; error: string } {
		const entry = this.entries.find((e) => e.view.id === id);
		if (!entry) return { ok: false, error: "elicitation not found" };
		if (action === "accept" && entry.view.mode === "form") {
			const schema = entry.view.requestedSchema ?? { type: "object", properties: {} };
			const checked = validateElicitationContent(schema, content ?? {});
			if (!checked.ok) return { ok: false, error: checked.error };
			this.settle(id, { action: "accept", content: checked.value });
		} else {
			this.settle(id, { action });
		}
		return { ok: true };
	}

	/** Cancel everything still queued (session shutdown). */
	cancelAll(): void {
		for (const entry of [...this.entries]) this.settle(entry.view.id, { action: "cancel" });
	}

	private settle(id: number, result: ElicitResult): void {
		const at = this.entries.findIndex((e) => e.view.id === id);
		if (at === -1) return;
		const [entry] = this.entries.splice(at, 1);
		entry?.settle(result);
		this.notify();
	}

	private notify(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch {
				// A listener failure must not block settlement.
			}
		}
	}
}

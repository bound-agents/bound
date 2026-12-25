/**
 * Approval queue for boundless-local MCP tools listed in `confirm` (#839).
 *
 * The tool registry asks {@link ApprovalQueue.approve} before a listed tool
 * runs. Requests queue FIFO; the TUI renders the head through `subscribe` /
 * `current` and settles it through `respond`. Each request settles exactly
 * once: a second answer, an answer for an unknown id, or an answer after the
 * call's signal aborted is ignored. Abort (timeout, cancellation, shutdown)
 * settles the request as refused and drops it from the queue.
 */
import type { McpCallApprovalRequest } from "../tools/types";

/** One queued approval as the TUI renders it. Every text field is display-escaped. */
export interface QueuedApproval {
	id: number;
	serverName: string;
	toolName: string;
	/** Pretty-printed copy of the exact arguments the call will run with. */
	argumentsText: string;
	/** Which thread (and aux agent) asked, when known. */
	requester?: string;
}

/**
 * Characters that can hide or reorder what a prompt shows: C0/C1 controls,
 * bidi embeddings, overrides and isolates, zero-width and joiner characters,
 * line and paragraph separators, the BOM, soft hyphen, tag characters,
 * variation selectors, the combining grapheme joiner, Hangul fillers, the
 * blank Braille pattern, invisible Khmer vowels, and every other format
 * (Cf) character.
 */
function isHiddenCodePoint(cp: number): boolean {
	return (
		cp <= 0x1f ||
		(cp >= 0x7f && cp <= 0x9f) ||
		cp === 0xad ||
		cp === 0x034f ||
		(cp >= 0x0600 && cp <= 0x0605) ||
		cp === 0x061c ||
		cp === 0x06dd ||
		cp === 0x070f ||
		(cp >= 0x0890 && cp <= 0x0891) ||
		cp === 0x08e2 ||
		cp === 0x115f ||
		cp === 0x1160 ||
		(cp >= 0x17b4 && cp <= 0x17b5) ||
		(cp >= 0x180b && cp <= 0x180f) ||
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x2028 && cp <= 0x202e) ||
		(cp >= 0x2060 && cp <= 0x206f) ||
		cp === 0x2800 ||
		cp === 0x3164 ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		cp === 0xfeff ||
		cp === 0xffa0 ||
		(cp >= 0xfff9 && cp <= 0xfffb) ||
		cp === 0x110bd ||
		cp === 0x110cd ||
		(cp >= 0x13430 && cp <= 0x1343f) ||
		(cp >= 0x1bca0 && cp <= 0x1bca3) ||
		(cp >= 0x1d173 && cp <= 0x1d17a) ||
		(cp >= 0xe0000 && cp <= 0xe007f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef)
	);
}

/**
 * Render hidden characters as visible `\u{…}` escapes so an approval prompt
 * shows exactly what it approves. `keepNewlines` keeps real line feeds (the
 * pretty-printed argument layout); names never keep them.
 */
export function escapeApprovalText(text: string, keepNewlines = false): string {
	let out = "";
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (isHiddenCodePoint(cp) && !(keepNewlines && cp === 0x0a)) {
			out += `\\u{${cp.toString(16)}}`;
		} else {
			out += ch;
		}
	}
	return out;
}

/** The escaped, pretty-printed argument text both the TUI and ACP prompts show. */
export function formatApprovalArguments(args: Record<string, unknown>): string {
	return escapeApprovalText(JSON.stringify(args, null, 2) ?? "{}", true);
}

/** "thread <id> (agent <name>)", escaped, or undefined when nothing is known. */
export function describeApprovalRequester(
	requester: McpCallApprovalRequest["requester"],
): string | undefined {
	if (!requester?.threadId && !requester?.agentName) return undefined;
	const parts: string[] = [];
	if (requester.threadId) parts.push(`thread ${escapeApprovalText(requester.threadId)}`);
	if (requester.agentName) parts.push(`agent ${escapeApprovalText(requester.agentName)}`);
	return parts.join(", ");
}

interface Entry {
	view: QueuedApproval;
	settle: (allowed: boolean) => void;
}

export class ApprovalQueue {
	private readonly entries: Entry[] = [];
	private readonly listeners = new Set<() => void>();
	private nextId = 1;

	readonly approve = (request: McpCallApprovalRequest, signal: AbortSignal): Promise<boolean> => {
		if (signal.aborted) return Promise.resolve(false);
		const id = this.nextId++;
		const requester = describeApprovalRequester(request.requester);
		const view: QueuedApproval = {
			id,
			serverName: escapeApprovalText(request.serverName),
			toolName: escapeApprovalText(request.toolName),
			argumentsText: formatApprovalArguments(request.arguments),
			...(requester && { requester }),
		};
		return new Promise<boolean>((resolve) => {
			const onAbort = () => this.settle(id, false);
			this.entries.push({
				view,
				settle: (allowed) => {
					signal.removeEventListener("abort", onAbort);
					resolve(allowed);
				},
			});
			signal.addEventListener("abort", onAbort, { once: true });
			this.notify();
		});
	};

	/** The approval awaiting an answer, or null. */
	current(): QueuedApproval | null {
		return this.entries[0]?.view ?? null;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Answer approval `id`; false when it already settled or never existed. */
	respond(id: number, allowed: boolean): boolean {
		return this.settle(id, allowed);
	}

	/** Refuse everything still queued (session shutdown). */
	refuseAll(): void {
		for (const entry of [...this.entries]) this.settle(entry.view.id, false);
	}

	private settle(id: number, allowed: boolean): boolean {
		const at = this.entries.findIndex((e) => e.view.id === id);
		if (at === -1) return false;
		const [entry] = this.entries.splice(at, 1);
		entry?.settle(allowed);
		this.notify();
		return true;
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

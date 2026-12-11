import type { StreamChunk } from "@bound/llm";
import type { ParsedToolCall } from "./stream-parser";

/**
 * Settled state of one precommitted tool call. `skipped` means the call was
 * accepted while streaming but never started (an earlier precommitted call
 * halted the chain, or the run aborted first); the host executes it normally.
 */
export type ToolPrecommitOutcome =
	| { status: "executed"; value: unknown }
	| { status: "failed"; error: unknown }
	| { status: "skipped" };

export interface ToolPrecommitHooks {
	/**
	 * Host eligibility for one fully streamed, parseable call. Only accept calls
	 * that are safe to run without a persisted tool round: a precommitted call
	 * can execute in a turn that ends with no round (abort, stream error,
	 * refusal retry), and a refusal substitute may issue the same call again.
	 */
	eligible(call: ParsedToolCall): boolean;
	/** Start the call. Invoked at most once per call, strictly after the previous call settled. */
	start(call: ParsedToolCall): Promise<unknown>;
	/** False once the run is aborted: queued calls are skipped instead of started. */
	canStart(): boolean;
	/** True when a settled value needs post-stream handling before the next call may start. */
	haltAfter?(value: unknown): boolean;
}

interface PrecommitEntry {
	call: ParsedToolCall;
	outcome: Promise<ToolPrecommitOutcome>;
	taken: boolean;
}

interface ToolCallDraft {
	name: string;
	args: string;
}

/**
 * Starts tool calls while the model is still streaming the rest of its turn.
 *
 * Only a PREFIX of the turn's calls (in `tool_use_end` order, which is the
 * parser's `toolCalls` order) is ever precommitted, and the precommitted calls
 * run one at a time in that order. The first call that is ineligible —
 * unparseable or empty arguments, a reused id, a host refusal, a chunk after an
 * attempt's `done` — stops acceptance for the rest of the turn. Every later
 * call then runs post-stream exactly as before, so tool side effects happen in
 * the same sequence with or without precommit.
 *
 * The precommitter never persists anything. Results are claimed with `take()`
 * during the normal tool round, matched on id, name and the exact argument
 * text, so the persisted tool_call / tool_result rows are byte-for-byte what
 * the post-stream path writes.
 */
export class ToolCallPrecommitter {
	private accepting = true;
	private startable = true;
	private readonly seenIds = new Set<string>();
	private readonly drafts = new Map<string, ToolCallDraft>();
	private readonly entries = new Map<string, PrecommitEntry>();
	private readonly order: PrecommitEntry[] = [];
	private tail: Promise<unknown> = Promise.resolve();

	constructor(private readonly hooks: ToolPrecommitHooks) {}

	/** True once any call was accepted; the turn then owns a tool round. */
	hasPending(): boolean {
		return this.order.length > 0;
	}

	/** Feed one delivered stream chunk, in stream order. */
	observe(chunk: StreamChunk): void {
		if (!this.accepting) return;
		switch (chunk.type) {
			case "tool_use_start":
				if (this.seenIds.has(chunk.id)) {
					// The parser renames a reused id; never guess which call it becomes.
					this.stopAccepting();
					return;
				}
				this.seenIds.add(chunk.id);
				this.drafts.set(chunk.id, { name: chunk.name, args: "" });
				return;
			case "tool_use_args": {
				const draft = this.drafts.get(chunk.id);
				if (!draft) {
					this.stopAccepting();
					return;
				}
				draft.args += chunk.partial_json;
				return;
			}
			case "tool_use_end": {
				const draft = this.drafts.get(chunk.id);
				this.drafts.delete(chunk.id);
				const call = draft ? buildCompleteCall(chunk.id, draft) : null;
				if (!call || !this.hooks.eligible(call)) {
					this.stopAccepting();
					return;
				}
				this.enqueue(call);
				return;
			}
			case "done":
				// A refused attempt is discarded and retried on a substitute model:
				// never start a queued call for it.
				if (chunk.declined != null || chunk.finish_reason === "content-filter") {
					this.halt();
					return;
				}
				// A credited retry may follow on the same stream.
				this.stopAccepting();
				return;
			case "error":
				this.halt();
				return;
			default:
				return;
		}
	}

	/** No further calls are accepted; already-accepted calls still run. */
	stopAccepting(): void {
		this.accepting = false;
	}

	/**
	 * No further calls are accepted or started: accepted calls that have not
	 * started yet settle as `skipped`. Used when the attempt can no longer end
	 * in a tool round (stream failure, provider error, refusal).
	 */
	halt(): void {
		this.accepting = false;
		this.startable = false;
	}

	/**
	 * Claim the precommitted outcome for `call`, or undefined when it was not
	 * precommitted (or the streamed request differs from the parsed one).
	 */
	take(call: ParsedToolCall): Promise<ToolPrecommitOutcome> | undefined {
		const entry = this.entries.get(call.id);
		if (!entry || entry.taken) return undefined;
		if (entry.call.name !== call.name || entry.call.argsJson !== call.argsJson) return undefined;
		entry.taken = true;
		return entry.outcome;
	}

	/**
	 * Stop starting calls and wait for every started call's `start` promise to
	 * settle. A host whose `start` releases an aborted dispatch early (Bound's
	 * #559 abort race) settles before the underlying tool returns, so on abort
	 * the tool can outlive the turn, as it does in the post-stream round.
	 * Returns the calls that executed but were never claimed (the turn ended
	 * without a tool round: abort, stream error, refusal retry).
	 */
	async close(): Promise<ParsedToolCall[]> {
		this.accepting = false;
		this.startable = false;
		const outcomes = await Promise.all(this.order.map((entry) => entry.outcome));
		return this.order
			.filter((entry, index) => !entry.taken && outcomes[index]?.status !== "skipped")
			.map((entry) => entry.call);
	}

	private enqueue(call: ParsedToolCall): void {
		const outcome = this.tail.then(() => this.run(call));
		this.tail = outcome;
		const entry: PrecommitEntry = { call, outcome, taken: false };
		this.entries.set(call.id, entry);
		this.order.push(entry);
	}

	private async run(call: ParsedToolCall): Promise<ToolPrecommitOutcome> {
		if (!this.startable || !this.hooks.canStart()) return { status: "skipped" };
		try {
			const value = await this.hooks.start(call);
			if (this.hooks.haltAfter?.(value)) {
				this.startable = false;
				this.accepting = false;
			}
			return { status: "executed", value };
		} catch (error) {
			return { status: "failed", error };
		}
	}
}

/**
 * Build the call exactly as `parseResponseChunks` will, or null when it can
 * never be precommitted: unparseable arguments (truncation is only classified
 * at stream end) or an empty argument object (the parser may drop an empty
 * draft once a later same-name call arrives).
 */
function buildCompleteCall(id: string, draft: ToolCallDraft): ParsedToolCall | null {
	const argsJson = draft.args.length > 0 ? draft.args : "{}";
	let input: unknown;
	try {
		input = JSON.parse(argsJson);
	} catch {
		return null;
	}
	if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
	if (Object.keys(input).length === 0) return null;
	return {
		id,
		name: draft.name,
		input: input as Record<string, unknown>,
		argsJson,
		truncated: false,
	};
}

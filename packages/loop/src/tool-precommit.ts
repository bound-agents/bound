import type { StreamChunk } from "@bound/llm";
import type { ParsedToolCall } from "./stream-parser";

/**
 * Settled state of one precommitted tool call. `skipped` means the call was
 * accepted while streaming but never started (the attempt halted or the run
 * aborted first); the host executes it normally.
 */
export type ToolPrecommitOutcome =
	| { status: "executed"; value: unknown }
	| { status: "failed"; error: unknown }
	| { status: "skipped" };

export interface ToolPrecommitHooks {
	/**
	 * Host eligibility for one fully streamed, parseable call. Only accept calls
	 * that are safe to run without a persisted tool round and concurrently with
	 * every other eligible call of the turn: a precommitted call can execute in
	 * a turn that ends with no round (abort, stream error, refusal retry), a
	 * refusal substitute may issue the same call again, and eligible calls start
	 * without waiting for one another.
	 */
	eligible(call: ParsedToolCall): boolean;
	/**
	 * For a complete call the host refused: true when the call has no side
	 * effects either, so a LATER eligible call may still be precommitted and
	 * run before it. False (the default) keeps the prefix rule: acceptance
	 * stops at the first ineligible call, so a read never overtakes a write the
	 * model issued before it.
	 */
	commutes?(call: ParsedToolCall): boolean;
	/** Start the call. Invoked at most once per call. */
	start(call: ParsedToolCall): Promise<unknown>;
	/** False once the run is aborted: accepted calls are skipped instead of started. */
	canStart(): boolean;
	/** True when a settled value means no further call of this attempt may be accepted or started. */
	haltAfter?(value: unknown): boolean;
	/**
	 * A started call settled while the attempt is still live (not halted). Lets
	 * the host surface completion while sibling calls are still streaming.
	 */
	onSettled?(call: ParsedToolCall, outcome: ToolPrecommitOutcome): void;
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
 * Eligible calls start in `tool_use_end` order (the parser's `toolCalls`
 * order) and run CONCURRENTLY: an eligible call is read-only by the host's
 * contract, so no eligible call can observe another's effects. Acceptance
 * stops at the first call that is neither eligible nor commuting — an
 * unparseable non-JSON shape, a reused id, a host refusal the host does not
 * mark as commuting, a chunk after an attempt's `done`. Every precommitted
 * call therefore precedes, in stream order, every side-effecting call of the
 * turn, and the round awaits each claimed precommit before it reaches the
 * first side-effecting call, so side effects happen in the same sequence with
 * or without precommit.
 *
 * Calls whose arguments are not valid JSON commute: the round answers them
 * with an argument error and never dispatches them.
 *
 * The precommitter never persists anything. Results are claimed with `take()`
 * during the normal tool round, matched on id, name and the exact argument
 * text, so the persisted tool_call / tool_result rows are byte-for-byte what
 * the post-stream path writes. A precommitted call the parser later drops
 * (an empty `{}` draft superseded by a same-name call) is never claimed; it is
 * read-only, so the extra run is harmless and `close()` reports it.
 */
export class ToolCallPrecommitter {
	private accepting = true;
	private startable = true;
	/** False once the attempt is dead (halted or closed): completions are no longer surfaced. */
	private live = true;
	private readonly seenIds = new Set<string>();
	private readonly drafts = new Map<string, ToolCallDraft>();
	private readonly entries = new Map<string, PrecommitEntry>();
	private readonly order: PrecommitEntry[] = [];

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
				if (!draft) {
					this.stopAccepting();
					return;
				}
				const built = buildCompleteCall(chunk.id, draft);
				// Invalid JSON is never dispatched by the round: it commutes.
				if (built === "invalid-json") return;
				if (built === null) {
					this.stopAccepting();
					return;
				}
				if (this.hooks.eligible(built)) {
					this.enqueue(built);
					return;
				}
				if (this.hooks.commutes?.(built) !== true) this.stopAccepting();
				return;
			}
			case "done":
				// A refused attempt is discarded and retried on a substitute model:
				// never start an accepted call for it.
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
		this.live = false;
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
	 * without a tool round: abort, stream error, refusal retry; or the parser
	 * dropped the call).
	 */
	async close(): Promise<ParsedToolCall[]> {
		this.accepting = false;
		this.startable = false;
		this.live = false;
		const outcomes = await Promise.all(this.order.map((entry) => entry.outcome));
		return this.order
			.filter((entry, index) => !entry.taken && outcomes[index]?.status !== "skipped")
			.map((entry) => entry.call);
	}

	private enqueue(call: ParsedToolCall): void {
		// Deferred one microtask so a halt observed in the same synchronous
		// delivery (e.g. a refusal `done` right behind the call) still skips it.
		const outcome = Promise.resolve().then(() => this.run(call));
		const entry: PrecommitEntry = { call, outcome, taken: false };
		this.entries.set(call.id, entry);
		this.order.push(entry);
	}

	private async run(call: ParsedToolCall): Promise<ToolPrecommitOutcome> {
		if (!this.startable || !this.hooks.canStart()) return { status: "skipped" };
		let outcome: ToolPrecommitOutcome;
		try {
			const value = await this.hooks.start(call);
			if (this.hooks.haltAfter?.(value)) {
				this.startable = false;
				this.accepting = false;
			}
			outcome = { status: "executed", value };
		} catch (error) {
			outcome = { status: "failed", error };
		}
		if (this.live) this.hooks.onSettled?.(call, outcome);
		return outcome;
	}
}

/**
 * Build the call exactly as `parseResponseChunks` will. `"invalid-json"` when
 * the arguments do not parse (the round answers with an argument error and
 * never dispatches); null when they parse to something other than an object.
 * An empty argument stream becomes `{}`, as in the parser: zero-argument
 * read-only calls (`clusterinfo`) are eligible once `tool_use_end` confirms
 * the draft is complete.
 */
function buildCompleteCall(
	id: string,
	draft: ToolCallDraft,
): ParsedToolCall | "invalid-json" | null {
	const argsJson = draft.args.length > 0 ? draft.args : "{}";
	let input: unknown;
	try {
		input = JSON.parse(argsJson);
	} catch {
		return "invalid-json";
	}
	if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
	return {
		id,
		name: draft.name,
		input: input as Record<string, unknown>,
		argsJson,
		truncated: false,
	};
}

// Pure extraction logic for the inline aux-invocation cards.
//
// When the agent calls the `aux` tool with action=invoke, the persisted
// tool_result row carries `metadata.aux_thread` — the child thread the errand
// ran on — stamped by the tool (sync path: auxiliary.ts handleInvoke returns
// a ToolResultWithMetadata; background path: the DeferredToolResult's
// metadata rides the placeholder row and survives resolution, since
// resolveDeferredToolResult drops only the `background` marker). A background
// invocation additionally carries `metadata.background: true` while the
// errand is still running.
//
// Aux threads are excluded from the thread directory, so the card this module
// powers is the only navigable door into them. This module isolates the
// "which tool calls are aux-invoke cards, and what thread/status do they
// reference" decision so it can be unit-tested without a DOM.
//
// Rows persisted before the metadata channel existed carry the link as a
// `Thread: <uuid>` content trailer (or a "queued on thread <uuid>"
// placeholder); those parse as a legacy fallback.

import { readMetadataBag } from "./metadata-bag";
import { UUID_SOURCE } from "./uuid";

interface ToolUseLike {
	id: string;
	name: string;
	input: unknown;
}

interface ResultLike {
	content: string;
	exit_code?: number | null;
	/** Raw `messages.metadata` — a JSON string from the API/WS, or already-parsed. */
	metadata?: string | Record<string, unknown> | null;
}

export interface AuxInvokeRef {
	/** The tool_use id of the originating `aux` call (stable render key). */
	toolUseId: string;
	/** The invoked identity's name, from the call input. */
	agentName: string;
	/** The aux child thread id, or null while no result names one yet. */
	threadId: string | null;
	status: "running" | "completed" | "failed";
}

// Legacy content-trailer form (pre-metadata rows). Anchored to end-of-content
// so a summary that merely *mentions* some other thread mid-text cannot
// hijack the link.
const THREAD_TRAILER_RE = new RegExp(`\\bThread: (${UUID_SOURCE})\\s*$`, "i");

// Legacy background placeholder written while the errand was still running.
const QUEUED_RE = new RegExp(`\\bqueued on thread (${UUID_SOURCE})\\b`, "i");

function readString(input: unknown, key: string): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const value = (input as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

/**
 * Select the `aux`-tool calls in a turn that invoked an identity and resolve
 * each to the child thread it ran on plus a coarse status. Calls with no
 * result yet, and unresolved background placeholders (`metadata.background`),
 * report `running`; a result whose exit code is non-zero or whose content is
 * an invoke error reports `failed`. Calls that never produced a thread
 * reference (e.g. validation errors like "no active auxiliary agent named
 * 'x'") are skipped entirely — there is no thread to link to.
 */
export function extractAuxInvokeRefs(
	toolUses: ToolUseLike[],
	resultsByToolUseId: Record<string, ResultLike>,
): AuxInvokeRef[] {
	const refs: AuxInvokeRef[] = [];
	const seen = new Set<string>();
	for (const tu of toolUses) {
		if (tu.name !== "aux") continue;
		if (readString(tu.input, "action") !== "invoke") continue;
		const agentName = readString(tu.input, "name");
		if (!agentName) continue;
		if (seen.has(tu.id)) continue;

		const result = resultsByToolUseId[tu.id];
		if (!result) {
			// Still awaiting the result — a foreground invoke in flight.
			seen.add(tu.id);
			refs.push({ toolUseId: tu.id, agentName, threadId: null, status: "running" });
			continue;
		}

		// Primary channel: the metadata bag stamped by the tool.
		const bag = readMetadataBag(result.metadata);
		const metaThread = typeof bag?.aux_thread === "string" ? bag.aux_thread : null;
		const inFlight = bag?.background === true;

		// Legacy fallback: rows persisted before the metadata channel existed.
		const trailer = metaThread ? null : result.content.match(THREAD_TRAILER_RE);
		const queued = metaThread || trailer ? null : result.content.match(QUEUED_RE);
		const threadId = metaThread ?? trailer?.[1] ?? queued?.[1] ?? null;
		if (!threadId) continue; // validation error — nothing to link

		const failed =
			(result.exit_code != null && result.exit_code !== 0) ||
			/\b(completed with error|errand failed)\b/i.test(result.content);
		const status: AuxInvokeRef["status"] =
			inFlight || queued ? "running" : failed ? "failed" : "completed";

		seen.add(tu.id);
		refs.push({ toolUseId: tu.id, agentName, threadId, status });
	}
	return refs;
}

/**
 * A foreground/background `aux invoke` that announced itself via `aux:started`
 * but whose `tool_call` row has not been persisted yet. The child thread exists
 * at `aux:started`, so the card's open-line link is live from invocation.
 *
 * `aux:completed` does not drop the entry: the invoking `tool_call` row only
 * persists after the errand returns and the poll fetches it, so dropping at
 * completion would blank the card for up to one poll interval (#352). The
 * entry turns `completed` and is held until its `callId` persists or
 * {@link COMPLETED_AUX_INVOKE_TTL_MS} elapses.
 */
export interface PendingAuxInvoke {
	/** The invoking `aux` tool_use id — the join key to the persisted row. */
	callId: string;
	threadId: string;
	agentName: string;
	status: "running" | "completed";
	/** Epoch ms of the `aux:completed` frame; set once `status` is `completed`. */
	completedAt?: number;
}

/** How long a completed card waits for its persisted row: over twice the 5 s poll. */
export const COMPLETED_AUX_INVOKE_TTL_MS = 15_000;

/**
 * Applies ephemeral aux lifecycle events to the pending-invoke list.
 *
 * - `aux:started` without `call_id` or `agent_name` is ignored: an older server
 *   gives nothing to anchor the card to, so nothing renders.
 * - `aux:started` upserts a `running` entry by `callId` (replacing an entry with
 *   the same callId or threadId).
 * - `aux:completed` marks the entry matching `callId` (else `threadId`)
 *   `completed` at `now`; it is a no-op when the start frame was missed.
 */
export function reducePendingAuxInvokes(
	pending: PendingAuxInvoke[],
	event: {
		type: "aux:started" | "aux:completed";
		thread_id: string;
		call_id?: string;
		agent_name?: string;
	},
	now: number = Date.now(),
): PendingAuxInvoke[] {
	if (event.type === "aux:completed") {
		const callId = event.call_id;
		const matches = (p: PendingAuxInvoke): boolean =>
			callId ? p.callId === callId : p.threadId === event.thread_id;
		if (!pending.some((p) => matches(p) && p.status === "running")) return pending;
		return pending.map((p) =>
			matches(p) && p.status === "running" ? { ...p, status: "completed", completedAt: now } : p,
		);
	}
	if (!event.call_id || !event.agent_name) return pending;
	const callId = event.call_id;
	return [
		...pending.filter((p) => p.callId !== callId && p.threadId !== event.thread_id),
		{ callId, threadId: event.thread_id, agentName: event.agent_name, status: "running" },
	];
}

/**
 * Applies the server's active-run snapshot for a parent thread (`aux:active`,
 * sent on every subscribe). A `running` entry the snapshot does not name lost
 * its `aux:completed` to a reconnect gap or a daemon restart, so it is dropped
 * (#1063); named runs are kept in place or added once. `completed` entries are
 * untouched: they are already waiting on their persisted row.
 */
export function reconcileActiveAuxInvokes(
	pending: PendingAuxInvoke[],
	runs: ReadonlyArray<{ thread_id: string; call_id?: string; agent_name?: string }>,
): PendingAuxInvoke[] {
	const active = runs.filter(
		(r): r is { thread_id: string; call_id: string; agent_name: string } =>
			typeof r.call_id === "string" && typeof r.agent_name === "string",
	);
	const activeIds = new Set(active.map((r) => r.call_id));
	const kept = pending.filter((p) => p.status !== "running" || activeIds.has(p.callId));
	const known = new Set(kept.map((p) => p.callId));
	const added = active
		.filter((r) => !known.has(r.call_id))
		.map((r): PendingAuxInvoke => ({
			callId: r.call_id,
			threadId: r.thread_id,
			agentName: r.agent_name,
			status: "running",
		}));
	if (added.length === 0 && kept.length === pending.length) return pending;
	return [...kept, ...added];
}

/**
 * Drops pending invokes whose `tool_use` has been persisted (the persisted row
 * renders its own card, so the same call never shows twice) and completed
 * invokes held longer than `ttlMs`.
 */
export function prunePersistedAuxInvokes(
	pending: PendingAuxInvoke[],
	persistedToolUseIds: ReadonlySet<string>,
	now: number = Date.now(),
	ttlMs: number = COMPLETED_AUX_INVOKE_TTL_MS,
): PendingAuxInvoke[] {
	if (pending.length === 0) return pending;
	const kept = pending.filter(
		(p) =>
			!persistedToolUseIds.has(p.callId) &&
			!(p.status === "completed" && p.completedAt !== undefined && now - p.completedAt >= ttlMs),
	);
	return kept.length === pending.length ? pending : kept;
}

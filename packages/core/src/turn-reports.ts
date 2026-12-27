import type { Database } from "bun:sqlite";
import type { NumberedMessage, TurnEnd, TypedEventEmitter } from "@bound/shared";
import {
	type CancelBoundary,
	type DispatchEntry,
	findNumberedMessageState,
	findResumedMessages,
	hasPendingClientToolCalls,
	hasQueuedToolResult,
	hasUnknownSenderQueued,
	TOOL_RESULT,
} from "./dispatch";

/** The client messages one executor turn has taken, across yields and client tool waits. */
interface OpenTurn {
	messages: NumberedMessage[];
	/** It resumed from a tool result whose prompt this process never saw claimed (a restart). */
	resumed: boolean;
	/** What its client call says it took, if it resumed that way. Kept for its next call (#998). */
	carried: NumberedMessage[];
	/** It took a message whose sender is unknown: one queued by a daemon older than #993. */
	tookUnknown: boolean;
	/** A cancel stopped it. Whatever is claimed next is another turn. */
	cancelled: boolean;
}

interface TurnReports {
	eventBus: TypedEventEmitter;
	open: Map<string, OpenTurn>;
	/** How recent turns ended, for a client that was disconnected then. */
	ended: Map<string, TurnEnd>;
	/** Per thread, messages a client asked about that are probably a queued one of unknown sender. */
	unmatched: Map<string, NumberedMessage[]>;
	/** When reporting began. Only rows from before can be an older daemon's. */
	since: string;
}

const MAX_REMEMBERED_ENDS = 1000;

/** In memory: after a restart {@link findTurnState} reads the queue instead. */
const turnReports = new WeakMap<Database, TurnReports>();

const keyOf = (threadId: string, m: NumberedMessage): string =>
	JSON.stringify([threadId, m.client_id, m.client_seq]);
const same = (a: NumberedMessage, b: NumberedMessage): boolean =>
	a.client_id === b.client_id && a.client_seq === b.client_seq;

/** Report `turn:started` and `turn:ended` for executor turns on this database (#986). */
export function reportTurns(db: Database, eventBus: TypedEventEmitter): void {
	turnReports.set(db, {
		eventBus,
		open: new Map(),
		ended: new Map(),
		unmatched: new Map(),
		since: new Date().toISOString(),
	});
}

/** Whether this process reports turns, so that clients may rely on it. */
export function reportsTurns(db: Database): boolean {
	return turnReports.has(db);
}

function emitEnd(
	reports: TurnReports,
	threadId: string,
	messages: NumberedMessage[],
	end: TurnEnd,
): void {
	if (messages.length === 0) return;
	for (const message of messages) reports.ended.set(keyOf(threadId, message), end);
	for (const oldest of reports.ended.keys()) {
		if (reports.ended.size <= MAX_REMEMBERED_ENDS) break;
		reports.ended.delete(oldest);
	}
	reports.eventBus.emit("turn:ended", { thread_id: threadId, messages, ...end });
}

/** Whether this entry resumes a turn that waited for a client tool. Background results do not. */
function resumesTurn(entry: DispatchEntry): boolean {
	if (entry.event_type !== TOOL_RESULT) return false;
	const payload = JSON.parse(entry.event_payload ?? "{}") as { background?: boolean };
	return payload.background !== true;
}

/** The messages the thread's open turn has taken, to store with a call it waits for (#998). */
export function openTurnMessages(db: Database, threadId: string): NumberedMessage[] {
	const turn = turnReports.get(db)?.open.get(threadId);
	if (!turn) return [];
	const carried = turn.carried.filter((c) => !turn.messages.some((m) => same(c, m)));
	return [...turn.messages, ...carried];
}

function waitsForClientTool(db: Database, threadId: string): boolean {
	return hasPendingClientToolCalls(db, threadId) || hasQueuedToolResult(db, threadId);
}

/** A turn claimed these entries. A turn that yielded or waited for a client tool goes on. */
export function noteTurnClaim(db: Database, threadId: string, entries: DispatchEntry[]): void {
	const reports = turnReports.get(db);
	if (!reports || entries.length === 0) return;
	const claimed = entries.flatMap((entry) => (entry.sent_as ? [entry.sent_as] : []));
	const tookUnknown = entries.some(
		(entry) => entry.sender_unknown && entry.created_at < reports.since,
	);
	if (tookUnknown) {
		claimed.push(...(reports.unmatched.get(threadId) ?? []));
		reports.unmatched.delete(threadId);
	}
	let turn = reports.open.get(threadId);
	if (turn?.cancelled) {
		const stopped = turn.messages.filter((m) => !claimed.some((c) => same(c, m)));
		emitEnd(reports, threadId, stopped, { outcome: "cancelled" });
		turn = undefined;
	}
	if (!turn) {
		const callIds = entries
			.filter(resumesTurn)
			.map((entry) => (JSON.parse(entry.event_payload ?? "{}") as { call_id: string }).call_id);
		turn = {
			messages: [],
			resumed: callIds.length > 0,
			carried: callIds.length > 0 ? findResumedMessages(db, threadId, callIds) : [],
			tookUnknown: false,
			cancelled: false,
		};
	}
	turn.tookUnknown ||= tookUnknown;
	for (const message of claimed) {
		if (!turn.messages.some((m) => same(m, message))) turn.messages.push(message);
	}
	reports.open.set(threadId, turn);
	if (turn.messages.length > 0) {
		reports.eventBus.emit("turn:started", { thread_id: threadId, messages: [...turn.messages] });
	}
}

/**
 * The thread's run is over. Its turn goes on if it waits for a client tool result, or if
 * one that came before the run ended is queued.
 */
export function endTurn(db: Database, threadId: string, end: TurnEnd): void {
	const reports = turnReports.get(db);
	const turn = reports?.open.get(threadId);
	if (!reports || !turn) return;
	const result: TurnEnd = turn.cancelled ? { outcome: "cancelled" } : end;
	if (result.outcome === "completed" && waitsForClientTool(db, threadId)) return;
	reports.open.delete(threadId);
	emitEnd(reports, threadId, turn.messages, result);
}

/**
 * The user cancelled the thread. A live run ends its turn itself, once it stops. A turn
 * without one waits for a client tool or a retry, and ends here. A message that is still
 * queued is left out: the cancel retires it, or it was sent later and will run (#993).
 */
export function cancelTurn(db: Database, threadId: string, runIsLive: boolean): void {
	const reports = turnReports.get(db);
	if (!reports) return;
	emitEnd(reports, threadId, reports.unmatched.get(threadId) ?? [], { outcome: "cancelled" });
	reports.unmatched.delete(threadId);
	const turn = reports.open.get(threadId);
	if (!turn) return;
	if (runIsLive) {
		turn.cancelled = true;
		return;
	}
	reports.open.delete(threadId);
	const answered = turn.messages.filter(
		(m) => findNumberedMessageState(db, threadId, m) !== "queued",
	);
	emitEnd(reports, threadId, answered, { outcome: "cancelled" });
}

/**
 * A cancel that a later message overtook (#998). The client's earlier messages end as
 * cancelled; the turn goes on with the others. If only the cancelled work kept it open, it
 * ends here, without a message that is still queued: it will run (#993).
 */
export function cancelEarlierMessages(
	db: Database,
	threadId: string,
	boundary: CancelBoundary,
	runIsLive: boolean,
): void {
	const reports = turnReports.get(db);
	const turn = reports?.open.get(threadId);
	if (!reports || !turn) return;
	const isEarlier = (m: NumberedMessage) =>
		m.client_id === boundary.client_id && m.client_seq <= boundary.last_seq;
	emitEnd(reports, threadId, turn.messages.filter(isEarlier), { outcome: "cancelled" });
	turn.messages = turn.messages.filter((m) => !isEarlier(m));
	turn.carried = turn.carried.filter((m) => !isEarlier(m));
	if (runIsLive || waitsForClientTool(db, threadId)) return;
	reports.open.delete(threadId);
	const finished = turn.messages.filter(
		(m) => findNumberedMessageState(db, threadId, m) !== "queued",
	);
	emitEnd(reports, threadId, finished, { outcome: "completed" });
}

/**
 * What became of a message, for a client that reconnects. `unknown` means that this host
 * has no record of it.
 *
 * After a restart a turn that waits for a client tool, or has resumed from one, no longer
 * knows its prompt, so the prompt joins it here, also when its row has been pruned. A message
 * queued by a daemon older than #993 has no number, so it counts as the one asked about.
 */
export function findTurnState(
	db: Database,
	threadId: string,
	message: NumberedMessage,
): TurnEnd | "queued" | "running" | "unknown" {
	const reports = turnReports.get(db);
	const end = reports?.ended.get(keyOf(threadId, message));
	if (end) return end;
	const turn = reports?.open.get(threadId);
	if (turn?.messages.some((m) => same(m, message))) return "running";
	const state = findNumberedMessageState(db, threadId, message);
	if (state === "queued") return state;
	if (reports) {
		if (state === "unknown" && turn?.tookUnknown) {
			turn.messages.push(message);
			return "running";
		}
		if (state === "unknown" && hasUnknownSenderQueued(db, threadId, reports.since)) {
			const asked = reports.unmatched.get(threadId) ?? [];
			if (!asked.some((m) => same(m, message))) asked.push(message);
			reports.unmatched.set(threadId, asked);
			return "queued";
		}
		if (turn ? turn.resumed : waitsForClientTool(db, threadId)) {
			const joined = turn ?? {
				messages: [],
				resumed: true,
				carried: [],
				tookUnknown: false,
				cancelled: false,
			};
			joined.messages.push(message);
			reports.open.set(threadId, joined);
			return "running";
		}
	}
	return state === "consumed" ? { outcome: "completed" } : "unknown";
}

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { Logger, NumberedMessage, TurnEnd, TypedEventEmitter } from "@bound/shared";
import { formatError } from "@bound/shared";
import {
	type CancelBoundary,
	type DispatchEntry,
	findCallsWaitedFor,
	findNumberedMessageState,
	findQueuedResults,
	findResumedCalls,
	findStoredTurnEnd,
	hasUnknownSenderQueued,
	type ResultRef,
	storeCallMessages,
	storeTurnEnd,
	storeTurnEnded,
	TOOL_RESULT,
	type WaitedCall,
} from "./dispatch";

/** The client messages one executor turn has taken, across yields and client tool waits. */
interface OpenTurn {
	messages: NumberedMessage[];
	/**
	 * The client calls it made and stops for: the call ID of each, by durable row id. Only these
	 * hold it open (#1002). The call ID links it to a result that does not name its call (#1010).
	 */
	calls: Map<string, string>;
	/** It resumed from a call that does not say what its turn had taken: an older daemon's, or pruned. */
	resumed: boolean;
	/** What its client call says it took, if it resumed that way. Kept for its next call (#998). */
	carried: NumberedMessage[];
	/** It took a message whose sender is unknown: one queued by a daemon older than #993. */
	tookUnknown: boolean;
	/** A cancel stopped it. Whatever is claimed next is another turn. */
	cancelled: boolean;
	/**
	 * Stored on each client call it makes and copied to the call's result, so that after a restart
	 * its calls are linked also when it took no numbered message (#1010).
	 */
	key: string;
}

interface ThreadTurns {
	/** The turn that is running, or that the next claim continues. */
	current?: OpenTurn;
	/** Turns that stopped for a client call. Other turns can run meanwhile (#1002). */
	waiting: OpenTurn[];
}

interface TurnReports {
	eventBus: TypedEventEmitter;
	logger?: Logger;
	open: Map<string, ThreadTurns>;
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
const includes = (messages: NumberedMessage[] | undefined, message: NumberedMessage): boolean =>
	messages?.some((m) => same(m, message)) === true;
const addTo = (messages: NumberedMessage[], added: NumberedMessage[]): void => {
	for (const message of added) if (!includes(messages, message)) messages.push(message);
};

const newTurn = (): OpenTurn => ({
	messages: [],
	calls: new Map(),
	resumed: false,
	carried: [],
	tookUnknown: false,
	cancelled: false,
	key: randomUUID(),
});

/** Report `turn:started` and `turn:ended` for executor turns on this database (#986). */
export function reportTurns(db: Database, eventBus: TypedEventEmitter, logger?: Logger): void {
	turnReports.set(db, {
		eventBus,
		logger,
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

function turnsOf(reports: TurnReports, threadId: string): ThreadTurns {
	const turns = reports.open.get(threadId) ?? { waiting: [] };
	reports.open.set(threadId, turns);
	return turns;
}

function allTurns(turns: ThreadTurns | undefined): OpenTurn[] {
	if (!turns) return [];
	return turns.current ? [turns.current, ...turns.waiting] : turns.waiting;
}

function forgetIfEmpty(reports: TurnReports, threadId: string): void {
	if (allTurns(reports.open.get(threadId)).length === 0) reports.open.delete(threadId);
}

function takenBy(turn: OpenTurn): NumberedMessage[] {
	return [...turn.messages, ...turn.carried.filter((m) => !includes(turn.messages, m))];
}

/** The results of client calls among these entries. Background results wake no waiting turn. */
function resultsIn(entries: DispatchEntry[]): ResultRef[] {
	return entries.flatMap((entry) => {
		if (entry.event_type !== TOOL_RESULT) return [];
		const payload = JSON.parse(entry.event_payload ?? "{}") as {
			background?: boolean;
			call_id: string;
			entry_id?: string;
		};
		if (payload.background === true) return [];
		return [{ callId: payload.call_id, entryId: payload.entry_id }];
	});
}

/** The messages that the thread's open turns have taken (#998). */
export function openTurnMessages(db: Database, threadId: string): NumberedMessage[] {
	const messages: NumberedMessage[] = [];
	for (const turn of allTurns(turnReports.get(db)?.open.get(threadId)))
		addTo(messages, takenBy(turn));
	return messages;
}

/**
 * The client messages of the thread's running turn, which its output frames carry to name
 * their run (#1002). Empty for a turn that took none. Undefined when this process does not
 * report turns, no turn is running, or the turn's messages are not all known, as for
 * {@link noteTurnCall}: such output names no run.
 */
export function runningTurnMessages(db: Database, threadId: string): NumberedMessage[] | undefined {
	const turn = turnReports.get(db)?.open.get(threadId)?.current;
	if (!turn) return undefined;
	const taken = takenBy(turn);
	return taken.length === 0 && (turn.resumed || turn.tookUnknown) ? undefined : taken;
}

/**
 * The thread's turn makes a client call that it will stop for. Returns the turn's key and the
 * messages it has taken, to store with the call (#998, #1010). The messages are left out when
 * they are not all known. Undefined when no turn runs.
 */
export function noteTurnCall(
	db: Database,
	threadId: string,
	entryId: string,
	callId: string,
): { key: string; messages?: NumberedMessage[] } | undefined {
	const turn = turnReports.get(db)?.open.get(threadId)?.current;
	if (!turn) return undefined;
	turn.calls.set(entryId, callId);
	const taken = takenBy(turn);
	const known = !(taken.length === 0 && (turn.resumed || turn.tookUnknown));
	return known ? { key: turn.key, messages: taken } : { key: turn.key };
}

/** The calls that turns of this thread wait for, as the queue has them. */
interface Waits {
	inFlight: WaitedCall[];
	/** The queued results, which the next claim takes. */
	results: ResultRef[];
	/** The calls that those results answer, as far as they are known. */
	answered: WaitedCall[];
	/** A result is queued that no open turn waits for and whose call is no longer on record. */
	orphan: boolean;
}

function findWaits(
	db: Database,
	threadId: string,
	turns: ThreadTurns | undefined,
	results = findQueuedResults(db, threadId),
): Waits {
	// A call whose turn failed or was parked holds nothing (#1010).
	const inFlight = findCallsWaitedFor(db, threadId).filter((call) => !call.turnEnded);
	const answered = results.length > 0 ? findResumedCalls(db, threadId, results) : [];
	const orphan = results.some(
		(result) =>
			!answered.some((call) => answers(result, call.id, call.callId)) &&
			!allTurns(turns).some((turn) => isAnswered(turn, [result], inFlight)),
	);
	return { inFlight, results, answered, orphan };
}

const holds = (turn: OpenTurn, calls: WaitedCall[]): boolean =>
	calls.some((call) => turn.calls.has(call.id));

/** A result answers the call it names. One that names none goes by its call ID (#1010). */
const answers = (result: ResultRef, id: string, callId: string): boolean =>
	result.entryId === undefined ? result.callId === callId : result.entryId === id;

/**
 * Whether one of these results belongs to the turn: it answers a call that the turn made and
 * that is no longer in flight. Turns can share a result that does not name its call.
 */
const isAnswered = (turn: OpenTurn, results: ResultRef[], inFlight: WaitedCall[]): boolean =>
	[...turn.calls].some(
		([id, callId]) =>
			results.some((result) => answers(result, id, callId)) &&
			!inFlight.some((call) => call.id === id),
	);

/** End every waiting turn whose calls are gone and left no result, as when they expired. */
function endFinishedWaits(
	db: Database,
	reports: TurnReports,
	threadId: string,
	turns: ThreadTurns,
	waits: Waits,
): void {
	const finished = turns.waiting.filter(
		(turn) => !holds(turn, waits.inFlight) && !isAnswered(turn, waits.results, waits.inFlight),
	);
	turns.waiting = turns.waiting.filter((turn) => !finished.includes(turn));
	for (const turn of finished)
		emitEnd(reports, threadId, notQueued(db, threadId, turn.messages), { outcome: "completed" });
}

/**
 * Whether the turn that made this call has ended, so that whoever takes its result does not
 * continue it: a turn can fail and leave calls behind. The call is marked when its turn ends
 * (#1010). One queued before that mark goes by its turn's messages; a turn that took none is not
 * known then.
 */
function isLeftover(
	db: Database,
	threadId: string,
	{ messages = [], turnEnded }: WaitedCall,
): boolean {
	if (turnEnded) return true;
	return messages.length > 0 && messages.every((m) => hasTurnEnded(db, threadId, m));
}

/** Whether the turn that took this message has ended, as far as this host remembers. */
function hasTurnEnded(db: Database, threadId: string, message: NumberedMessage): boolean {
	return (
		turnReports.get(db)?.ended.has(keyOf(threadId, message)) === true ||
		findStoredTurnEnd(db, threadId, message) !== null
	);
}

/** Leaves out messages that are still queued: they will run (#993). */
function notQueued(db: Database, threadId: string, messages: NumberedMessage[]): NumberedMessage[] {
	return messages.filter((m) => findNumberedMessageState(db, threadId, m) !== "queued");
}

/**
 * A turn claimed these entries. It continues the thread's turn if that yielded, and every
 * waiting turn whose result it took. Another turn that waits is left alone (#1002).
 */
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
	const turns = turnsOf(reports, threadId);
	if (turns.current?.cancelled) {
		const stopped = turns.current.messages.filter((m) => !includes(claimed, m));
		emitEnd(reports, threadId, stopped, { outcome: "cancelled" });
		turns.current = undefined;
	}
	const results = resultsIn(entries);
	const waits = results.length > 0 ? findWaits(db, threadId, turns, results) : undefined;
	const continued = turns.current !== undefined;
	turns.current ??= newTurn();
	const turn = turns.current;
	const unheld = (waits?.answered ?? []).filter(
		(call) => !allTurns(turns).some((t) => t.calls.has(call.id)) && !isLeftover(db, threadId, call),
	);
	for (const resumed of turns.waiting.filter(
		(t) => waits && isAnswered(t, results, waits.inFlight),
	)) {
		// A new turn goes on as the one it resumes, so its later calls share that key.
		if (!continued && turn.calls.size === 0 && turn.messages.length === 0) turn.key = resumed.key;
		addTo(turn.messages, resumed.messages);
		addTo(turn.carried, resumed.carried);
		for (const [id, callId] of resumed.calls) turn.calls.set(id, callId);
		turn.resumed ||= resumed.resumed;
		turn.tookUnknown ||= resumed.tookUnknown;
		turns.waiting = turns.waiting.filter((t) => t !== resumed);
	}
	// Calls from before a restart. The turn may also still wait for others that it made.
	const keys = new Set(unheld.flatMap((call) => (call.turnKey ? [call.turnKey] : [])));
	if (!continued && turn.calls.size === 0 && turn.messages.length === 0) {
		const [key] = keys;
		if (key) turn.key = key;
	}
	for (const call of unheld) {
		addTo(turn.carried, call.messages ?? []);
		turn.resumed ||= call.messages === undefined;
	}
	if (!continued && waits?.orphan) turn.resumed = true;
	if (waits && unheld.length > 0) {
		for (const call of waits.inFlight) {
			if (allTurns(turns).some((t) => t.calls.has(call.id))) continue;
			// Its key links it also when its turn took no numbered message (#1010).
			const own =
				(call.turnKey !== undefined && keys.has(call.turnKey)) ||
				(call.messages ? call.messages.some((m) => includes(turn.carried, m)) : turn.resumed);
			if (!own) continue;
			turn.calls.set(call.id, call.callId);
			addTo(turn.carried, call.messages ?? []);
		}
	}
	turn.tookUnknown ||= tookUnknown;
	addTo(turn.messages, claimed);
	if (turn.messages.length > 0) {
		reports.eventBus.emit("turn:started", { thread_id: threadId, messages: [...turn.messages] });
	}
}

/**
 * Write something that only a restart needs. The turn is over or waits, so a write that fails
 * must not run it again.
 */
function tryToStore(reports: TurnReports, threadId: string, what: string, store: () => void): void {
	try {
		store();
	} catch (error) {
		reports.logger?.warn(
			`[turn-reports] ${threadId}: could not store ${what}; after a restart its messages may read as completed: ${formatError(error)}`,
			{ threadId },
		);
	}
}

/**
 * Add the messages that joined the turn to its calls that are still to resume it: those in
 * flight, and those answered whose result is queued. After a restart only they name the turn.
 * Calls that it took over from a turn it resumed get its key (#1010).
 */
function storeTaken(
	db: Database,
	reports: TurnReports,
	threadId: string,
	turn: OpenTurn,
	waits: Waits,
): void {
	const taken = takenBy(turn);
	for (const call of [...waits.inFlight, ...waits.answered]) {
		if (!turn.calls.has(call.id)) continue;
		const messages =
			call.messages && !taken.every((m) => includes(call.messages, m)) ? taken : undefined;
		const key = call.turnKey === turn.key ? undefined : turn.key;
		if (!messages && !key) continue;
		tryToStore(reports, threadId, "what an open turn has taken", () =>
			storeCallMessages(db, call.id, messages, key),
		);
	}
}

/**
 * The thread's run is over. Its turn goes on if it waits for the result of a client call of
 * its own, or if one that came before the run ended is queued. Only a completed run depends on
 * the queue: any other outcome is reported before a read that could fail.
 */
export function endTurn(db: Database, threadId: string, end: TurnEnd): void {
	const reports = turnReports.get(db);
	const turns = reports?.open.get(threadId);
	if (!reports || !turns) return;
	const turn = turns.current;
	const result: TurnEnd = turn?.cancelled ? { outcome: "cancelled" } : end;
	if (turn && result.outcome !== "completed") {
		turns.current = undefined;
		const { outcome } = result;
		if (outcome === "failed" || outcome === "parked") {
			tryToStore(reports, threadId, `that a turn ${outcome}`, () =>
				storeTurnEnd(db, threadId, takenBy(turn), outcome),
			);
			// Its calls hold no later turn, also once its messages' rows are pruned (#1010).
			tryToStore(reports, threadId, `that the calls of a turn that ${outcome} are over`, () =>
				storeTurnEnded(db, [...turn.calls.keys()]),
			);
		}
		emitEnd(reports, threadId, turn.messages, result);
		forgetIfEmpty(reports, threadId);
		if (turns.waiting.length === 0) return;
	}
	const waits = findWaits(db, threadId, turns);
	// The next claim takes every queued result, so it continues this turn.
	const goesOn = turn && (waits.orphan || isAnswered(turn, waits.results, waits.inFlight));
	if (turn && turns.current) {
		if (goesOn || holds(turn, waits.inFlight)) storeTaken(db, reports, threadId, turn, waits);
		if (!goesOn) {
			turns.current = undefined;
			const own = waits.inFlight.filter((call) => turn.calls.has(call.id));
			// It has taken the other results. Their IDs can be used again, by another turn.
			turn.calls = new Map(own.map((call) => [call.id, call.callId]));
			if (own.length > 0) turns.waiting.push(turn);
			else emitEnd(reports, threadId, turn.messages, result);
		}
	}
	endFinishedWaits(db, reports, threadId, turns, waits);
	forgetIfEmpty(reports, threadId);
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
	const turns = reports.open.get(threadId);
	if (!turns) return;
	const stopped = turns.waiting;
	turns.waiting = [];
	if (turns.current && runIsLive) turns.current.cancelled = true;
	else if (turns.current) {
		stopped.push(turns.current);
		turns.current = undefined;
	}
	forgetIfEmpty(reports, threadId);
	for (const turn of stopped)
		emitEnd(reports, threadId, notQueued(db, threadId, turn.messages), { outcome: "cancelled" });
}

/**
 * A cancel that a later message overtook (#998). The client's earlier messages end as
 * cancelled; their turns go on with the others. If only the cancelled work kept one open, it
 * ends here, without a message that is still queued: it will run (#993).
 */
export function cancelEarlierMessages(
	db: Database,
	threadId: string,
	boundary: CancelBoundary,
	runIsLive: boolean,
): void {
	const reports = turnReports.get(db);
	const turns = reports?.open.get(threadId);
	if (!reports || !turns) return;
	const isEarlier = (m: NumberedMessage) =>
		m.client_id === boundary.client_id && m.client_seq <= boundary.last_seq;
	for (const turn of allTurns(turns)) {
		emitEnd(reports, threadId, turn.messages.filter(isEarlier), { outcome: "cancelled" });
		turn.messages = turn.messages.filter((m) => !isEarlier(m));
		turn.carried = turn.carried.filter((m) => !isEarlier(m));
	}
	const waits = findWaits(db, threadId, turns);
	if (turns.current && !runIsLive && !waits.orphan) {
		turns.waiting.push(turns.current);
		turns.current = undefined;
	}
	endFinishedWaits(db, reports, threadId, turns, waits);
	forgetIfEmpty(reports, threadId);
}

/**
 * What became of a message, for a client that reconnects. `unknown` means that this host
 * has no record of it.
 *
 * After a restart a turn that waits for a client tool, or has resumed from one, is known by
 * the messages its call stored (#998), so only one of those joins it here, also when its row
 * has been pruned (#1002). A call of an older daemon stores none: any message asked about
 * joins its turn. A message queued by a daemon older than #993 has no number, so it counts as
 * the one asked about.
 */
export function findTurnState(
	db: Database,
	threadId: string,
	message: NumberedMessage,
): TurnEnd | "queued" | "running" | "unknown" {
	const reports = turnReports.get(db);
	const end = reports?.ended.get(keyOf(threadId, message));
	if (end) return end;
	const open = allTurns(reports?.open.get(threadId));
	if (open.some((turn) => includes(turn.messages, message))) return "running";
	const state = findNumberedMessageState(db, threadId, message);
	if (state === "queued") return state;
	const stored = findStoredTurnEnd(db, threadId, message);
	if (stored) return stored;
	if (reports) {
		const join = (turn: OpenTurn): "running" => {
			turn.messages.push(message);
			return "running";
		};
		const carrier = open.find((turn) => includes(turn.carried, message));
		if (carrier) return join(carrier);
		const waits = findWaits(db, threadId, reports.open.get(threadId));
		const calls = [...waits.inFlight, ...waits.answered].filter(
			(call) => !call.turnEnded && !open.some((turn) => turn.calls.has(call.id)),
		);
		const wait = (own: WaitedCall[], resumed: boolean): "running" => {
			const turn = newTurn();
			turn.resumed = resumed;
			turn.key = own.find((call) => call.turnKey)?.turnKey ?? turn.key;
			for (const call of own) {
				turn.calls.set(call.id, call.callId);
				addTo(turn.carried, call.messages ?? []);
			}
			turnsOf(reports, threadId).waiting.push(turn);
			return join(turn);
		};
		const named = calls.filter((call) => includes(call.messages, message));
		// Its turn's other calls share their key, also those stored before it joined (#1010).
		const keys = new Set(named.flatMap((call) => (call.turnKey ? [call.turnKey] : [])));
		const own = calls.filter(
			(call) => named.includes(call) || (call.turnKey !== undefined && keys.has(call.turnKey)),
		);
		if (own.length > 0) return wait(own, false);
		const unnamed = state === "unknown" && open.find((turn) => turn.tookUnknown);
		if (unnamed) return join(unnamed);
		if (state === "unknown" && hasUnknownSenderQueued(db, threadId, reports.since)) {
			const asked = reports.unmatched.get(threadId) ?? [];
			addTo(asked, [message]);
			reports.unmatched.set(threadId, asked);
			return "queued";
		}
		const resumed = open.find((turn) => turn.resumed);
		if (resumed) return join(resumed);
		const unlabelled = calls.filter((call) => call.messages === undefined);
		if (unlabelled.length > 0) return wait(unlabelled, true);
		if (state === "unknown" && waits.orphan) {
			// The next claim takes that result and continues this turn.
			const turns = turnsOf(reports, threadId);
			turns.current ??= { ...newTurn(), resumed: true };
			return join(turns.current);
		}
	}
	return state === "consumed" ? { outcome: "completed" } : "unknown";
}

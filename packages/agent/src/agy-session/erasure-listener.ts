/**
 * Deletes the harness sessions a redaction or thread deletion affects
 * (2026-12-29-antigravity-external-turns.md R-ET112, R-ET158), on every host,
 * leader or not.
 *
 * Each committed `changelog:written` entry of `messages`, `semantic_memory` or
 * `threads` is compared with the row's previous entry. An erasure is a message
 * redacted or deleted, a memory redacted or deleted, a thread's summary or
 * title cleared or redacted, or a thread deleted. Then:
 *
 * - a thread deletion ends the thread's namespace and deletes its layer;
 * - a message erasure deletes each session of the message's thread whose
 *   ledger holds the message;
 * - a memory, thread-text or thread deletion deletes each session, on any
 *   thread, whose ledger repeats the key (`memory:<id>`, `thread:<id>`).
 *
 * A ledger that cannot be trusted counts as holding everything. Only threads
 * that a turn record on this host names with a session are looked at. The
 * thread of a message or thread deletion, and each thread whose turn runs here
 * when a key is erased, is marked `sessionAffected` as the entry is heard,
 * before anything is awaited, so its steering is refused (R-ET158); the mark
 * goes once the thread's ledgers are found not to match or its deletion is
 * done, which follows the end of a running turn. Each thread has its own
 * queue, so waiting for one thread's turn never holds up another's erasure.
 * A host where no guest ran and no data disk exists holds no session, so
 * nothing there ever boots a VM.
 */
import type { Database } from "bun:sqlite";
import {
	findChangeForRowBeforeHlc,
	findChangeLogEntryByHlc,
	listSessionThreadIdsByHost,
	REDACTED_CONTENT,
} from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import type { AgyHarnessGuest } from "../agy-guest/guest";
import type { AgySessionLedger } from "./ledger";
import { AgySessionStore } from "./store";

type AgyErasure =
	| { kind: "message"; threadId: string; messageId: string }
	| { kind: "key"; key: string }
	| { kind: "thread_deleted"; threadId: string };

type ErasureStore = Pick<AgySessionStore, "listLedgers" | "deleteSession">;

export interface AgyErasureListenerOptions {
	db: Database;
	siteId: string;
	eventBus: Pick<TypedEventEmitter, "on" | "off">;
	guest: Pick<AgyHarnessGuest, "ensureStarted" | "endNamespace" | "layerPaths" | "exec">;
	/** Whether this host may hold a session: a guest ran here or its data disk exists. */
	mayHoldSessions: () => boolean;
	/** The end of the thread's running turn here, or null when none runs. */
	runningTurn: (threadId: string) => Promise<void> | null;
	/** Defaults to an {@link AgySessionStore} over the thread's layer. */
	createStore?: (threadId: string) => ErasureStore;
	logger?: Pick<Logger, "warn">;
}

export interface AgyErasureListener {
	/** R-ET158: the thread's steering is refused until its erasure is done. */
	sessionAffected(threadId: string): boolean;
	/** Settles once every erasure heard so far is done. */
	idle(): Promise<void>;
	/**
	 * Stops listening and settles once in-flight erasures stopped (at most
	 * {@link STOP_WAIT_MS}); an erasure waiting for a turn stops waiting, and none
	 * runs a guest command after this settles.
	 */
	stop(): Promise<void>;
}

const STOP_WAIT_MS = 10_000;

/** One erasure's mark on one thread. */
interface Hold {
	mark(): void;
	release(): void;
}

type Row = Record<string, unknown>;

const ERASURE_TABLES: ReadonlySet<string> = new Set(["messages", "semantic_memory", "threads"]);

function parseRow(text: string | null | undefined): Row | null {
	if (typeof text !== "string") return null;
	try {
		const v: unknown = JSON.parse(text);
		return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Row) : null;
	} catch {
		return null;
	}
}

const isDeleted = (r: Row) => r.deleted === 1 || r.deleted === true;
const textGone = (v: unknown) => v === null || v === undefined || v === REDACTED_CONTENT;
const hasText = (v: unknown) => typeof v === "string" && v !== REDACTED_CONTENT;

/**
 * The erasures one changelog entry makes. Without a previous entry (pruned) an
 * erased message, memory or thread counts as newly erased: deleting again is
 * harmless, keeping a session is not. A thread's text needs a previous entry
 * that had it, so an update of a thread that never had a summary is not one.
 */
function decodeAgyErasures(db: Database, event: { hlc: string; tableName: string }): AgyErasure[] {
	if (!ERASURE_TABLES.has(event.tableName)) return [];
	const entry = findChangeLogEntryByHlc<{ row_id: string; row_data: string }>(db, event.hlc);
	const row = parseRow(entry?.row_data);
	if (!entry || !row) return [];
	const prev = parseRow(
		findChangeForRowBeforeHlc(db, event.tableName, entry.row_id, event.hlc)?.row_data,
	);
	const id = entry.row_id;
	if (event.tableName === "messages") {
		const erased = (r: Row) => r.content === REDACTED_CONTENT || isDeleted(r);
		if (!erased(row) || (prev && erased(prev)) || typeof row.thread_id !== "string") return [];
		return [{ kind: "message", threadId: row.thread_id, messageId: id }];
	}
	if (event.tableName === "semantic_memory") {
		const erased = (r: Row) => r.value === REDACTED_CONTENT || isDeleted(r);
		if (!erased(row) || (prev && erased(prev))) return [];
		return [{ kind: "key", key: `memory:${id}` }];
	}
	if (isDeleted(row)) {
		if (prev && isDeleted(prev)) return [];
		return [
			{ kind: "thread_deleted", threadId: id },
			{ kind: "key", key: `thread:${id}` },
		];
	}
	const cleared = (col: "summary" | "title") =>
		prev !== null && hasText(prev[col]) && textGone(row[col]);
	return cleared("summary") || cleared("title") ? [{ kind: "key", key: `thread:${id}` }] : [];
}

/** Whether the session may hold what the erasure names; an untrusted ledger may hold anything. */
function holds(ledger: AgySessionLedger | null, e: AgyErasure): boolean {
	if (!ledger) return true;
	if (e.kind === "message") return ledger.messages.some((m) => m.id === e.messageId);
	if (e.kind === "key") {
		return (
			ledger.repeated === null ||
			ledger.repeated.includes(e.key) ||
			Object.hasOwn(ledger.repeatedHashes, e.key)
		);
	}
	return true;
}

export function subscribeAgyErasures(options: AgyErasureListenerOptions): AgyErasureListener {
	const { db, siteId, guest } = options;
	const createStore =
		options.createStore ?? ((threadId) => new AgySessionStore(guest, guest.layerPaths(threadId)));
	const affected = new Map<string, number>();
	const queues = new Map<string, Promise<void>>();
	let stopped = false;
	let resolveStop = () => {};
	const stopSignal = new Promise<void>((r) => (resolveStop = r));

	const mark = (threadId: string, by: 1 | -1) => {
		const n = (affected.get(threadId) ?? 0) + by;
		if (n > 0) affected.set(threadId, n);
		else affected.delete(threadId);
	};

	const holdFor = (threadId: string): Hold => {
		let held = false;
		return {
			mark: () => {
				if (held) return;
				held = true;
				mark(threadId, 1);
			},
			release: () => {
				if (!held) return;
				held = false;
				mark(threadId, -1);
			},
		};
	};

	/** The end of the turn, or of the listener, whichever comes first. */
	const waitTurn = (turn: Promise<void>) => Promise.race([turn.catch(() => {}), stopSignal]);

	/** Delete the thread's matching sessions, after its running turn when one runs. */
	async function eraseIn(threadId: string, e: AgyErasure, hold: Hold): Promise<void> {
		await guest.ensureStarted();
		if (stopped) return;
		if (e.kind === "thread_deleted") {
			const turn = options.runningTurn(threadId);
			if (turn) {
				hold.mark();
				await waitTurn(turn);
				if (stopped) return;
			}
			await guest.endNamespace(threadId, { deleteLayer: true });
			return;
		}
		const store = createStore(threadId);
		const matching = async () =>
			(await store.listLedgers()).filter((l) => holds(l.ledger, e)).map((l) => l.sessionId);
		let ids = await matching();
		if (stopped) return;
		if (ids.length === 0) {
			// No session here holds it: the thread's steering is not refused for it.
			hold.release();
			return;
		}
		const turn = options.runningTurn(threadId);
		if (turn) {
			hold.mark();
			await waitTurn(turn);
			if (stopped) return;
			// The turn may have written or extended a ledger while it ran.
			ids = await matching();
		}
		for (const id of ids) {
			if (stopped) return;
			await store.deleteSession(id);
		}
	}

	/** Runs the work after the thread's earlier erasures; other threads' queues run beside it. */
	const enqueue = (threadId: string, work: () => Promise<void>) => {
		const next = (queues.get(threadId) ?? Promise.resolve()).then(work);
		queues.set(threadId, next);
		void next.then(() => {
			if (queues.get(threadId) === next) queues.delete(threadId);
		});
	};

	const listener = (event: { hlc: string; tableName: string }): void => {
		if (stopped || !ERASURE_TABLES.has(event.tableName) || !options.mayHoldSessions()) return;
		let erasures: AgyErasure[];
		let here: string[];
		try {
			erasures = decodeAgyErasures(db, event);
			if (erasures.length === 0) return;
			here = listSessionThreadIdsByHost(db, siteId);
		} catch (error) {
			options.logger?.warn("[antigravity] reading a changelog entry for erasures failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		for (const e of erasures) {
			const threads = e.kind === "key" ? here : here.filter((t) => t === e.threadId);
			for (const threadId of threads) {
				const hold = holdFor(threadId);
				// R-ET158: marked before any await, so no steer reaches the session meanwhile.
				if (e.kind !== "key" || options.runningTurn(threadId) !== null) hold.mark();
				enqueue(threadId, async () => {
					try {
						if (!stopped) await eraseIn(threadId, e, hold);
					} catch (error) {
						options.logger?.warn("[antigravity] deleting affected harness sessions failed", {
							threadId,
							kind: e.kind,
							error: error instanceof Error ? error.message : String(error),
						});
					} finally {
						hold.release();
					}
				});
			}
		}
	};
	options.eventBus.on("changelog:written", listener);

	const idle = async (): Promise<void> => {
		while (queues.size > 0) await Promise.allSettled([...queues.values()]);
	};

	return {
		sessionAffected: (threadId) => affected.has(threadId),
		idle,
		stop: async () => {
			if (!stopped) {
				stopped = true;
				options.eventBus.off("changelog:written", listener);
				resolveStop();
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([idle(), new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
			clearTimeout(timer);
		},
	};
}

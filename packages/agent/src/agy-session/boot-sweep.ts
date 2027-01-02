/**
 * The sweep of harness sessions at each guest boot
 * (2026-12-29-antigravity-external-turns.md R-ET112, R-ET114).
 *
 * Runs after the ephemeral layers are gone (R-ET115) and before any holder
 * starts, so no harness holds a session while it runs. For each thread layer
 * left on the data disk:
 *
 * - a thread that is missing or deleted loses its whole layer;
 * - otherwise each session with a ledger or a database in the layer is
 *   deleted when no live turn record of the thread on this host names it,
 *   when its ledger cannot be trusted, or when its ledger holds a message
 *   that changed or is gone, misses a purge of a message it holds, or
 *   repeats a summary, title or memory that was erased or rewritten.
 *
 * A layer whose listing or session deletion fails (a link planted in the
 * layer, say) cannot be trusted and is deleted whole, and the sweep goes on.
 *
 * An erasure that reached the host while no guest ran, or one that failed
 * part way, is so completed before the next harness starts.
 */
import type { Database } from "bun:sqlite";
import {
	findThreadById,
	listLivePurgeRecordsByThread,
	listMessagesByThread,
	listSessionIdsByThreadAndHost,
} from "@bound/core";
import type { Logger } from "@bound/shared";
import type { AgyHarnessGuest } from "../agy-guest/guest";
import { hashStoredRow } from "../context-assembly";
import { type AgySessionLedger, isValidLedger } from "./ledger";
import { isRepeatedKeyAffected, purgeTargets } from "./resume-state";
import { AgySessionStore } from "./store";

type BootSweepStore = Pick<AgySessionStore, "listLedgers" | "listSessionFiles" | "deleteSession">;

export type AgyBootSweepGuest = Pick<
	AgyHarnessGuest,
	"listThreadLayers" | "endNamespace" | "layerPaths" | "exec"
>;

export interface AgyBootSweepOptions {
	/** Defaults to an {@link AgySessionStore} over the thread's layer. */
	createStore?: (threadId: string) => BootSweepStore;
	logger?: Pick<Logger, "info" | "warn">;
}

export interface AgyBootSweepResult {
	/** Threads whose whole layer was deleted. */
	deletedLayers: string[];
	/** `<thread>/<session>` of each deleted session. */
	deletedSessions: string[];
}

/** Whether the session may hold text that is gone, changed, or not on this host's record. */
function isLedgerAffected(db: Database, threadId: string, ledger: AgySessionLedger): boolean {
	if (ledger.repeated === null) return true;
	const current = new Map<string, string>();
	for (const row of listMessagesByThread(db, threadId)) current.set(row.id, hashStoredRow(row));
	const held = new Set<string>();
	for (const m of ledger.messages) {
		held.add(m.id);
		if (current.get(m.id) !== m.contentHash) return true;
	}
	const reflected = new Set(ledger.purgeRecords);
	for (const p of listLivePurgeRecordsByThread(db, threadId)) {
		if (!reflected.has(p.id) && purgeTargets(p.content).some((t) => held.has(t))) return true;
	}
	const keys = new Set([...ledger.repeated, ...Object.keys(ledger.repeatedHashes)]);
	for (const key of keys) {
		if (isRepeatedKeyAffected(db, key, ledger.repeatedHashes[key])) return true;
	}
	return false;
}

export async function sweepAgySessionsAtBoot(
	db: Database,
	guest: AgyBootSweepGuest,
	siteId: string,
	opts: AgyBootSweepOptions = {},
): Promise<AgyBootSweepResult> {
	const createStore =
		opts.createStore ?? ((threadId) => new AgySessionStore(guest, guest.layerPaths(threadId)));
	const result: AgyBootSweepResult = { deletedLayers: [], deletedSessions: [] };
	for (const threadId of await guest.listThreadLayers()) {
		const thread = findThreadById(db, threadId);
		if (!thread || thread.deleted === 1) {
			await guest.endNamespace(threadId, { deleteLayer: true });
			result.deletedLayers.push(threadId);
			continue;
		}
		const store = createStore(threadId);
		try {
			const named = new Set(listSessionIdsByThreadAndHost(db, threadId, siteId));
			const ledgers = new Map<string, AgySessionLedger | null>();
			for (const l of await store.listLedgers()) ledgers.set(l.sessionId, l.ledger);
			const ids = new Set([...ledgers.keys(), ...(await store.listSessionFiles())]);
			for (const sessionId of [...ids].sort()) {
				const ledger = ledgers.get(sessionId) ?? null;
				const keep =
					named.has(sessionId) &&
					ledger !== null &&
					isValidLedger(ledger) &&
					ledger.sessionId === sessionId &&
					!isLedgerAffected(db, threadId, ledger);
				if (keep) continue;
				await store.deleteSession(sessionId);
				result.deletedSessions.push(`${threadId}/${sessionId}`);
			}
		} catch (error) {
			// One thread's layer must not block every later start on the host.
			opts.logger?.warn("[antigravity] deleting an untrusted harness layer at guest boot", {
				threadId,
				error: error instanceof Error ? error.message : String(error),
			});
			await guest.endNamespace(threadId, { deleteLayer: true });
			result.deletedLayers.push(threadId);
		}
	}
	if (result.deletedLayers.length > 0 || result.deletedSessions.length > 0) {
		opts.logger?.info("[antigravity] deleted harness sessions at guest boot", {
			layers: result.deletedLayers.length,
			sessions: result.deletedSessions.length,
		});
	}
	return result;
}

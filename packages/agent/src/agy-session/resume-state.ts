/**
 * The state {@link decideResume} judges, read from the database (R-ET107,
 * R-ET109, R-ET150). Reads only, in one transaction, so every check sees one
 * snapshot.
 */

import type { Database } from "bun:sqlite";
import {
	findLatestSessionTurnByThread,
	findMemoryValueById,
	findThreadById,
	hasOtherRouteTurnSince,
	isStoredSummaryUsable,
	listLivePurgeRecordsByThread,
	listMessagesByThread,
	REDACTED_CONTENT,
} from "@bound/core";
import type { RepeatedHashEntry } from "@bound/shared";
import { hashStoredRow } from "../context-assembly";
import { hashRepeatedText } from "../external-wake-checks";
import type { AgySessionLedger, ResumeState } from "./ledger";

export interface ResumeStateInput {
	threadId: string;
	/** This host's site ID; the session is on this host when its last turn ran here. */
	localSiteId: string;
	/** The route the coming turn goes to. */
	routeId: string;
	runUsesHistory: boolean;
	identityHash: string;
	credentialId: string;
	fileReadScope: string;
	/** The ledger beside the session, or null when it is missing or unusable (§4.1). */
	ledger: AgySessionLedger | null;
}

/** The message IDs a purge record targets; a malformed record hides nothing. */
export function purgeTargets(content: string): string[] {
	try {
		const ids = (JSON.parse(content) as { target_ids?: unknown })?.target_ids;
		return Array.isArray(ids) ? ids.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

/**
 * Whether a repeated summary or memory may have lost text to a redaction since
 * the session repeated it. A missing, deleted or emptied row counts: a needless
 * render costs a turn, a resumed redaction leaks it. So does text that differs
 * from the hash the ledger recorded, or a key the ledger recorded no hash for:
 * a summary rewritten after a redaction of a message it covered is usable and
 * unmarked, yet no longer the text the session holds.
 */
export function isRepeatedKeyAffected(
	db: Database,
	key: string,
	recorded: RepeatedHashEntry | undefined,
): boolean {
	const id = key.slice(key.indexOf(":") + 1);
	if (!recorded) return true;
	if (key.startsWith("memory:")) {
		const m = findMemoryValueById(db, id);
		if (!m || m.deleted === 1 || m.value === REDACTED_CONTENT) return true;
		return recorded.value === undefined || hashRepeatedText(m.value) !== recorded.value;
	}
	if (!key.startsWith("thread:")) return true;
	const t = findThreadById(db, id);
	if (!t || t.deleted === 1) return true;
	if (t.summary === null && t.title === null) return true;
	if (t.summary === REDACTED_CONTENT || t.title === REDACTED_CONTENT) return true;
	if (recorded.summary === undefined && recorded.title === undefined) return true;
	if (
		recorded.summary !== undefined &&
		(t.summary === null || hashRepeatedText(t.summary) !== recorded.summary)
	)
		return true;
	if (
		recorded.title !== undefined &&
		(t.title === null || hashRepeatedText(t.title) !== recorded.title)
	)
		return true;
	return t.summary !== null && !isStoredSummaryUsable(db, t);
}

/**
 * Builds the input of {@link decideResume} for the thread's latest session.
 *
 * Call it before the coming turn's `open` record is written: an open row with
 * a `session_id` becomes the thread's latest session turn, and the state then
 * reads `last-turn-incomplete`.
 */
export function buildResumeState(db: Database, input: ResumeStateInput): ResumeState {
	return db.transaction((): ResumeState => {
		const base = {
			runUsesHistory: input.runUsesHistory,
			identityHash: input.identityHash,
			credentialId: input.credentialId,
			fileReadScope: input.fileReadScope,
		};
		const { ledger } = input;
		const latest = findLatestSessionTurnByThread(db, input.threadId);
		if (!ledger || !latest || latest.session_id !== ledger.sessionId) {
			return {
				...base,
				otherRouteServedSince: false,
				currentHashes: new Map(),
				purges: [],
				redactedKeys: new Set(),
			};
		}
		const held = new Set(ledger.messages.map((m) => m.id));
		const currentHashes = new Map<string, string>();
		for (const row of listMessagesByThread(db, input.threadId)) {
			if (held.has(row.id)) currentHashes.set(row.id, hashStoredRow(row));
		}
		const purges = listLivePurgeRecordsByThread(db, input.threadId).map((p) => ({
			id: p.id,
			targets: purgeTargets(p.content),
		}));
		const redactedKeys = new Set(
			(ledger.repeated ?? []).filter((key) =>
				isRepeatedKeyAffected(db, key, ledger.repeatedHashes[key]),
			),
		);
		const otherRouteServedSince =
			latest.route_id !== input.routeId ||
			hasOtherRouteTurnSince(db, input.threadId, input.routeId, {
				createdAt: latest.created_at,
				seq: latest.seq,
			});
		return {
			...base,
			session: {
				ledger,
				onThisHost: latest.host_origin === input.localSiteId,
				lastTurnCompleted: latest.status === null || latest.status === "ok",
			},
			otherRouteServedSince,
			currentHashes,
			purges,
			redactedKeys,
		};
	})();
}

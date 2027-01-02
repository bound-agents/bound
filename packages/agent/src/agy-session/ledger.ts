/**
 * The ledger kept beside each agy session (R-ET106) and the decision whether
 * the session can be resumed (R-ET107).
 */

import type { RepeatedHashEntry } from "@bound/shared";

/** One thread message a session holds. */
export interface LedgerMessage {
	id: string;
	contentHash: string;
}

export interface AgySessionLedger {
	sessionId: string;
	/** Messages rendered into the session, sent to it, or produced by it. */
	messages: LedgerMessage[];
	/** IDs of purge records the session reflects. */
	purgeRecords: string[];
	/**
	 * Keys of summaries and memories the session's context repeats, or null
	 * when the renderer was not told which they are. A null list never resumes.
	 */
	repeated: string[] | null;
	/**
	 * Per repeated key, the text hashes (`hashRepeatedText`) of what the session
	 * holds: `summary`/`title` for a thread, `value` for a memory, as on
	 * `repeated.hashes` of an external wake. A key without an entry, or with an
	 * entry that no longer matches the row, never resumes.
	 */
	repeatedHashes: Record<string, RepeatedHashEntry>;
	credentialId: string;
	fileReadScope: string;
	identityHash: string;
}

/** The history sources `assembleContext` returns with `withParts`. */
export interface LedgerSource {
	id: string;
	contentHash: string;
	use: "message" | "folded" | "purged" | "purge-record" | "not-shown";
}

/**
 * What the caller knows about the summaries and memories the context repeats.
 * `known: false` is for callers that cannot list them; such a session is
 * never resumed, since a redaction of one of them could not be detected.
 */
export type RepeatedKeys = { known: true; keys: readonly string[] } | { known: false };

export function ledgerFromRender(input: {
	sessionId: string;
	sources: readonly LedgerSource[];
	repeated: RepeatedKeys;
	/** Text hashes of the repeated keys; a key left out is never resumed. */
	repeatedHashes?: Readonly<Record<string, RepeatedHashEntry>>;
	credentialId: string;
	fileReadScope: string;
	identityHash: string;
}): AgySessionLedger {
	const messages: LedgerMessage[] = [];
	const purgeRecords: string[] = [];
	for (const s of input.sources) {
		if (s.use === "message" || s.use === "folded")
			messages.push({ id: s.id, contentHash: s.contentHash });
		else if (s.use === "purge-record") purgeRecords.push(s.id);
	}
	return {
		sessionId: input.sessionId,
		messages,
		purgeRecords,
		repeated: input.repeated.known ? [...input.repeated.keys] : null,
		repeatedHashes: Object.fromEntries(
			Object.entries(input.repeatedHashes ?? {}).map(([k, e]) => [k, { ...e }]),
		),
		credentialId: input.credentialId,
		fileReadScope: input.fileReadScope,
		identityHash: input.identityHash,
	};
}

/** Record messages sent to or produced by the session. */
export function ledgerAppend(
	ledger: AgySessionLedger,
	added: readonly LedgerMessage[],
): AgySessionLedger {
	const seen = new Set(ledger.messages.map((m) => m.id));
	return { ...ledger, messages: [...ledger.messages, ...added.filter((m) => !seen.has(m.id))] };
}

export interface ResumeState {
	runUsesHistory: boolean;
	/** The latest session a run with the thread's history used, with its ledger. */
	session?: { ledger: AgySessionLedger; onThisHost: boolean; lastTurnCompleted: boolean };
	otherRouteServedSince: boolean;
	identityHash: string;
	credentialId: string;
	fileReadScope: string;
	/** Current content hash of each thread message; a missing ID was deleted. */
	currentHashes: ReadonlyMap<string, string>;
	/** Purge records of the thread with the message IDs each targets. */
	purges: readonly { id: string; targets: readonly string[] }[];
	/** Keys of summaries and memories affected by a redaction. */
	redactedKeys: ReadonlySet<string>;
}
type ResumeReason =
	| "ledger-invalid"
	| "repeated-unknown"
	| "no-history"
	| "no-session"
	| "other-host"
	| "last-turn-incomplete"
	| "other-route"
	| "identity-changed"
	| "login-changed"
	| "scope-changed"
	| "message-changed"
	| "unreflected-purge"
	| "repeated-redacted";

export type ResumeDecision =
	{ resume: true; sessionId: string } | { resume: false; reason: ResumeReason };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const stringList = (v: unknown): v is string[] => Array.isArray(v) && v.every(nonEmpty);
const isHashEntry = (v: unknown): v is RepeatedHashEntry =>
	typeof v === "object" &&
	v !== null &&
	!Array.isArray(v) &&
	Object.entries(v).every(
		([k, h]) => (k === "summary" || k === "title" || k === "value") && nonEmpty(h),
	);
const isHashMap = (v: unknown): v is Record<string, RepeatedHashEntry> =>
	typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every(isHashEntry);

/**
 * A ledger read back from disk may be missing, partial, or from an older
 * writer. It is usable only when every field has its full shape, every ID
 * and hash is non-empty, and it holds at least one message: a render that
 * did not finish leaves the list empty.
 */
export function isValidLedger(v: unknown): v is AgySessionLedger {
	if (typeof v !== "object" || v === null) return false;
	const l = v as Record<string, unknown>;
	if (!nonEmpty(l.sessionId) || !nonEmpty(l.credentialId) || !nonEmpty(l.fileReadScope))
		return false;
	if (!nonEmpty(l.identityHash)) return false;
	if (!stringList(l.purgeRecords)) return false;
	if (l.repeated !== null && !stringList(l.repeated)) return false;
	if (!isHashMap(l.repeatedHashes)) return false;
	if (!Array.isArray(l.messages) || l.messages.length === 0) return false;
	return l.messages.every(
		(m: unknown) =>
			typeof m === "object" &&
			m !== null &&
			nonEmpty((m as LedgerMessage).id) &&
			nonEmpty((m as LedgerMessage).contentHash),
	);
}

export function decideResume(s: ResumeState): ResumeDecision {
	const no = (reason: ResumeReason): ResumeDecision => ({ resume: false, reason });
	if (!s.runUsesHistory) return no("no-history");
	if (!s.session) return no("no-session");
	const { ledger } = s.session;
	if (!isValidLedger(ledger)) return no("ledger-invalid");
	if (ledger.repeated === null) return no("repeated-unknown");
	if (!s.session.onThisHost) return no("other-host");
	if (!s.session.lastTurnCompleted) return no("last-turn-incomplete");
	if (s.otherRouteServedSince) return no("other-route");
	if (!nonEmpty(s.identityHash) || ledger.identityHash !== s.identityHash)
		return no("identity-changed");
	if (!nonEmpty(s.credentialId) || ledger.credentialId !== s.credentialId)
		return no("login-changed");
	if (!nonEmpty(s.fileReadScope) || ledger.fileReadScope !== s.fileReadScope)
		return no("scope-changed");
	const held = new Set<string>();
	for (const m of ledger.messages) {
		held.add(m.id);
		if (s.currentHashes.get(m.id) !== m.contentHash) return no("message-changed");
	}
	const reflected = new Set(ledger.purgeRecords);
	for (const p of s.purges) {
		if (!reflected.has(p.id) && p.targets.some((t) => held.has(t))) return no("unreflected-purge");
	}
	const redacted = s.redactedKeys;
	if (ledger.repeated.some((k) => redacted.has(k))) return no("repeated-redacted");
	return { resume: true, sessionId: ledger.sessionId };
}

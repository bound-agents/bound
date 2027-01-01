import type { Database } from "bun:sqlite";
import type { CrossThreadSummaryRow } from "@bound/core";
import {
	countLiveAssistantMessagesByThread,
	countLiveMessagesByThread,
	countMemoryByKeyPrefix,
	countSummaryDeltaByRole,
	countSummaryDeltaByThread,
	dangerouslyExecuteRawWrite,
	findAgentById,
	findLatestLiveUserMessageByThread,
	findMemoryWriteTarget,
	findTaskRunTimestampsById,
	findThreadCreatedAtById,
	findThreadSummaryStateById,
	getPkColumn,
	getThreadUserDisplayName,
	insertRow,
	listAppliedAdvisoriesResolvedSince,
	listDetailMemoryAccessOrder,
	listFileModificationNotices,
	listLiveMainSenderUserMessageIdsByThread,
	listMemorySourceInfoByKeys,
	listPinnedMemoryWithSource,
	listProposedFrictionSignatures,
	listRecencyMemoryWithSource,
	listRecentTaskRunsWithHost,
	listRecentThreadsWithMessages,
	listSummarizesParentsByChildKeys,
	listSummaryChildrenByParentsWithSource,
	listSummaryChildrenForStaleness,
	listSummaryDeltaByThread,
	listSummaryMemoryWithSource,
	readOutdatedSummaryMark,
	readRedactionMark,
	type SummaryChildRow,
	updateRow,
	withTx,
} from "@bound/core";
import type { ContentBlock, LLMBackend } from "@bound/llm";
import type {
	CrossThreadSource,
	MemoryTier,
	RelevantMemoryDebugEntry,
	Result,
} from "@bound/shared";
import { escapeXmlAttr, safeSlice } from "@bound/shared";
import { getClientSessions } from "./delegation";
import { normalizeFilePathForKey } from "./file-thread-tracker";
import { graphSeededRetrieval, MAX_GRAPH_KEYWORDS } from "./graph-queries";
import { memoryEntryId } from "./memory-curation";
import { clearStaleSummary, finishLocalErasure } from "./redaction";
import {
	describeListedThreadAgent,
	describeThreadAgent,
	threadAgentId,
	threadReader,
	toOneLine,
} from "./thread-identity";

/**
 * High-frequency English function words filtered BEFORE passing to FTS5.
 * This prevents noisy OR queries where common words match nearly everything.
 * FTS5 handles stemming/tokenization; this set only filters query noise.
 * Deliberately excludes short content words (AI, Go, JS) — no length gate.
 */
const FTS5_STOP_WORDS = new Set([
	"the",
	"a",
	"an",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"have",
	"has",
	"had",
	"do",
	"does",
	"did",
	"will",
	"would",
	"could",
	"should",
	"may",
	"might",
	"shall",
	"can",
	"to",
	"of",
	"in",
	"for",
	"on",
	"with",
	"at",
	"by",
	"from",
	"as",
	"into",
	"through",
	"about",
	"it",
	"its",
	"this",
	"that",
	"these",
	"those",
	"i",
	"me",
	"my",
	"we",
	"our",
	"you",
	"your",
	"he",
	"she",
	"they",
	"what",
	"how",
	"when",
	"where",
	"why",
	"which",
	"who",
	"not",
	"no",
	"and",
	"or",
	"but",
	"if",
]);

export interface ExtractionResult {
	summaryGenerated: boolean;
	memoriesExtracted: number;
}

/** Maximum character length for formatted delta messages sent to the summarization LLM. */
const DELTA_MESSAGE_CAP = 15_000;

/** Maximum character length for a single tool result in the formatted delta. */
const TOOL_RESULT_TRUNCATE = 200;

/**
 * Consecutive failed extractions that may retry WITHOUT a new user/developer
 * boundary. Past this, a failed thread waits for the next input boundary so a
 * permanently failing backend cannot drive a no-op extraction loop.
 */
export const MAX_SUMMARY_RETRIES = 3;

/**
 * #480: input-derived summary coverage record, persisted as JSON in
 * `threads.summary_coverage`.
 *
 * The cursor `(throughCreatedAt, throughId)` is the last live input row the
 * summary consumed — derived from the input, never from wall-clock time, so a
 * row persisted while inference runs stays after the cursor and remains
 * eligible. Rows are ordered by `(created_at, id)`, so equal-timestamp rows are
 * distinguished by id. A row that syncs in LATER with a `(created_at, id)`
 * below the cursor (cross-host late arrival) is outside this record's input:
 * the cursor never rewinds to re-cover it.
 *
 * The counts describe what the INPUT contained and what reached the prompt.
 * They do not certify semantic coverage: the summary is a lossy rolling
 * synthesis, and no watermark can prove the model retained a given fact.
 */
export interface SummaryCoverage {
	v: 1;
	status: "ok" | "failed";
	throughCreatedAt: string | null;
	throughId: string | null;
	/** Live rows read as input by the last successful extraction. */
	inputRows: number;
	/** Rows whose content (possibly a tool preview) reached the prompt. */
	includedRows: number;
	/** Rows excluded by role (developer/system/other plumbing). */
	filteredRows: number;
	/** Rows dropped by the DELTA_MESSAGE_CAP front-truncation. */
	cappedRows: number;
	/**
	 * Which covered messages were already redacted when the input was read
	 * (`readRedactionMark`, #909). A different value now means the summary may
	 * repeat text redacted since.
	 */
	redactions?: string | null;
	/** Tool results reduced to a TOOL_RESULT_TRUNCATE-char preview. */
	toolPreviewRows: number;
	/** Consecutive failed attempts since the last success. */
	failures: number;
	lastError?: string;
}

export function parseSummaryCoverage(raw: string | null | undefined): SummaryCoverage | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<SummaryCoverage>;
		if (parsed?.v !== 1 || (parsed.status !== "ok" && parsed.status !== "failed")) return null;
		return parsed as SummaryCoverage;
	} catch {
		return null;
	}
}

type SummaryCursor = { createdAt: string; id: string };

function cursorOf(
	coverage: SummaryCoverage | null,
	summaryThrough: string | null,
): SummaryCursor | null {
	if (coverage?.throughCreatedAt) {
		return { createdAt: coverage.throughCreatedAt, id: coverage.throughId ?? "" };
	}
	// Legacy rows (pre-#480) carry only a timestamp watermark. An empty id
	// tiebreak admits rows sharing that timestamp rather than silently skipping
	// them.
	return summaryThrough ? { createdAt: summaryThrough, id: "" } : null;
}

function compareCursor(a: SummaryCursor | null, b: SummaryCursor | null): number {
	if (!a && !b) return 0;
	if (!a) return -1;
	if (!b) return 1;
	if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
	if (a.id === b.id) return 0;
	return a.id < b.id ? -1 : 1;
}

interface FormattedDelta {
	text: string;
	includedRows: number;
	filteredRows: number;
	cappedRows: number;
	toolPreviewRows: number;
}

/**
 * Formats delta messages for the summarization prompt. Compresses tool
 * interactions and filters out internal plumbing (system/developer messages)
 * to give the summarization LLM a concise view of what happened. Reports what
 * filtering and the length cap removed so coverage can record partial input.
 * `mainSenderIds` names the `user` rows the main agent wrote (aux errands), so
 * the summary does not credit them to the user (#724). `unread` counts older
 * rows the caller did not load because the cap was already reached.
 */
export function formatDeltaMessages(
	messages: Array<{ id?: string; role: string; content: string }>,
	mainSenderIds: ReadonlySet<string> = new Set(),
	unread: { capped: number; filtered: number } = { capped: 0, filtered: 0 },
): FormattedDelta {
	const blocks: string[] = [];
	let filteredRows = unread.filtered;
	let toolPreviewRows = 0;

	for (const msg of messages) {
		switch (msg.role) {
			case "user":
			case "assistant": {
				// Include full content — these carry intent and reasoning
				const fromMain = msg.id !== undefined && mainSenderIds.has(msg.id);
				blocks.push(`[${fromMain ? "main agent" : msg.role}] ${msg.content}`);
				break;
			}
			case "tool_call": {
				// Compress to one-liner with tool name
				const lines: string[] = [];
				try {
					const parsed = JSON.parse(msg.content);
					const calls = Array.isArray(parsed) ? parsed : [parsed];
					for (const call of calls) {
						const name = call.name ?? call.function?.name ?? "unknown";
						lines.push(`[tool_call: ${name}]`);
					}
				} catch {
					lines.push("[tool_call]");
				}
				blocks.push(lines.join("\n"));
				break;
			}
			case "tool_result": {
				// Truncate aggressively — full content is in the DB
				const truncated = msg.content.length > TOOL_RESULT_TRUNCATE;
				if (truncated) toolPreviewRows++;
				const preview = truncated
					? `${msg.content.slice(0, TOOL_RESULT_TRUNCATE)}...`
					: msg.content;
				blocks.push(`[Tool result: ${preview}]`);
				break;
			}
			// system, developer — skip (internal plumbing)
			default:
				filteredRows++;
				break;
		}
	}

	// Cap total length, dropping whole messages from the front (oldest) since
	// recency matters more for the progress section of the summary.
	let total = 0;
	let keepFrom = blocks.length;
	for (let i = blocks.length - 1; i >= 0; i--) {
		const cost = blocks[i].length + (keepFrom < blocks.length ? 1 : 0);
		if (total + cost > DELTA_MESSAGE_CAP && keepFrom < blocks.length) break;
		total += cost;
		keepFrom = i;
	}
	const cappedRows = keepFrom + unread.capped;
	let kept = blocks.slice(keepFrom);
	// A single newest block longer than the cap keeps its most recent tail.
	if (kept.length === 1 && kept[0].length > DELTA_MESSAGE_CAP) {
		kept = [kept[0].slice(kept[0].length - DELTA_MESSAGE_CAP)];
	}
	let text = kept.join("\n");
	if (cappedRows > 0) text = `[${cappedRows} earlier messages omitted]\n${text}`;
	return { text, includedRows: kept.length, filteredRows, cappedRows, toolPreviewRows };
}

/** Roles whose content reaches the summarization prompt. */
const SUMMARIZED_ROLES = ["user", "assistant", "tool_call", "tool_result"];

/** The unsummarized rows that fit the prompt, plus counts for the whole window. */
function readSummaryDelta(db: Database, threadId: string, cursor: SummaryCursor | null) {
	let length = 0;
	const rows = listSummaryDeltaByThread(db, threadId, cursor, (row) => {
		length += formatDeltaMessages([row]).text.length;
		return length > DELTA_MESSAGE_CAP;
	});
	const byRole = countSummaryDeltaByRole(db, threadId, cursor);
	const total = [...byRole.values()].reduce((sum, count) => sum + count, 0);
	const summarized = SUMMARIZED_ROLES.reduce((sum, role) => sum + (byRole.get(role) ?? 0), 0);
	const read = rows.filter((row) => SUMMARIZED_ROLES.includes(row.role)).length;
	return {
		rows,
		total,
		countOf: (role: string) => byRole.get(role) ?? 0,
		unread: {
			capped: summarized - read,
			filtered: total - summarized - (rows.length - read),
		},
	};
}

/** Coverage state of a thread's summary as seen by assembly consumers (#480). */
export type SummaryState = "absent" | "current" | "stale" | "partial" | "failed";

/**
 * Describe a thread's summary coverage for prompt/debug consumers. Never
 * claims complete semantic coverage: "current" only means no live row sorts
 * after the summary's input cursor.
 */
export function describeSummaryState(
	db: Database,
	threadId: string,
): { state: SummaryState; label: string; coverage: SummaryCoverage | null } {
	const thread = findThreadSummaryStateById(db, threadId);
	const coverage = parseSummaryCoverage(thread?.summary_coverage);
	if (!thread?.summary) {
		const failed = coverage?.status === "failed";
		return {
			state: failed ? "failed" : "absent",
			label: failed
				? `failed: summary extraction failed ${coverage.failures}x; no summary yet`
				: "absent: no summary has been generated yet",
			coverage,
		};
	}
	const cursor = cursorOf(coverage, thread.summary_through);
	const newer = countSummaryDeltaByThread(db, threadId, cursor);
	const parts: string[] = [];
	let state: SummaryState = "current";
	if (coverage?.status === "failed") {
		state = "failed";
		parts.push(`the latest update failed ${coverage.failures}x; showing the previous summary`);
	} else if (newer > 0) {
		state = "stale";
		parts.push("newer messages are not yet summarized");
	}
	if (coverage && (coverage.filteredRows > 0 || coverage.cappedRows > 0)) {
		if (state === "current") state = "partial";
		const omitted: string[] = [];
		if (coverage.cappedRows > 0)
			omitted.push(`${coverage.cappedRows} rows dropped by the input cap`);
		if (coverage.filteredRows > 0)
			omitted.push(`${coverage.filteredRows} developer/system rows excluded`);
		parts.push(`partial input: ${omitted.join(", ")}`);
	}
	if (!coverage) parts.push("input coverage unrecorded (legacy summary)");
	const through = coverage?.throughCreatedAt ?? thread.summary_through;
	if (through) parts.push(`input through ${through}`);
	return { state, label: `${state}: ${parts.join("; ")}`, coverage };
}

function recordSummaryFailure(
	db: Database,
	threadId: string,
	siteId: string,
	startCursor: SummaryCursor | null,
	error: string,
): void {
	withTx(db, () => {
		// Sync may have dropped an outdated summary during the run (#914). Follow that
		// up before its mark is overwritten; without the redaction yet, keep the mark.
		clearStaleSummary(db, threadId, siteId);
		const fresh = findThreadSummaryStateById(db, threadId);
		if (readOutdatedSummaryMark(fresh?.summary_coverage) !== null) return;
		// An older failing run must not clobber a newer success: only record the
		// failure while the stored cursor is still the one this run started from.
		const freshCoverage = parseSummaryCoverage(fresh?.summary_coverage);
		if (compareCursor(cursorOf(freshCoverage, fresh?.summary_through ?? null), startCursor) > 0)
			return;
		// Build on what is stored now, not on what this run started from: a
		// redaction may have cleared the cursor meanwhile (#909).
		const base = freshCoverage;
		const cursor = cursorOf(freshCoverage, fresh?.summary_through ?? null);
		const failed: SummaryCoverage = {
			v: 1,
			status: "failed",
			throughCreatedAt: cursor?.createdAt ?? null,
			throughId: cursor?.id || null,
			redactions: base?.redactions ?? null,
			inputRows: base?.inputRows ?? 0,
			includedRows: base?.includedRows ?? 0,
			filteredRows: base?.filteredRows ?? 0,
			cappedRows: base?.cappedRows ?? 0,
			toolPreviewRows: base?.toolPreviewRows ?? 0,
			failures: (base?.status === "failed" ? base.failures : 0) + 1,
			lastError: error.slice(0, 500),
		};
		updateRow(db, "threads", threadId, { summary_coverage: JSON.stringify(failed) }, siteId, {
			supersede: true,
		});
	});
	// The stale-summary clear above ran in this transaction; its erasure drain runs now.
	finishLocalErasure(db, siteId);
}

export async function extractSummaryAndMemories(
	db: Database,
	threadId: string,
	llmBackend: LLMBackend,
	siteId: string,
): Promise<Result<ExtractionResult, Error>> {
	let failureContext: { cursor: SummaryCursor | null } | null = null;
	try {
		clearStaleSummary(db, threadId, siteId);
		// Get thread state — read existing summary for rolling synthesis
		const thread = findThreadSummaryStateById(db, threadId);

		if (!thread) {
			return {
				ok: false,
				error: new Error("Thread not found"),
			};
		}

		const priorCoverage = parseSummaryCoverage(thread.summary_coverage);
		const startCursor = cursorOf(priorCoverage, thread.summary_through);

		// Live rows after the composite (created_at, id) cursor.
		const { rows: messages, total, countOf, unread } = readSummaryDelta(db, threadId, startCursor);

		if (messages.length === 0) {
			return {
				ok: true,
				value: { summaryGenerated: false, memoriesExtracted: 0 },
			};
		}

		// Boundary-aware throttle. A new user message advances an ordinary
		// conversation; a developer wakeup advances an event-task thread, whose
		// inputs are persisted as developer messages plus tool results (the
		// developer CONTENT is still filtered from the prompt and recorded as
		// partial input). Assistant and tool-only churn must not regenerate the
		// summary mid-turn — unless the previous attempt FAILED, in which case a
		// bounded number of retries run on whatever delta exists.
		const previousSummary = thread.summary;
		const retrying =
			priorCoverage?.status === "failed" && priorCoverage.failures < MAX_SUMMARY_RETRIES;
		if (previousSummary && !retrying) {
			const hasNewInputBoundary = countOf("user") > 0 || countOf("developer") > 0;
			if (!hasNewInputBoundary) {
				return {
					ok: true,
					value: { summaryGenerated: false, memoriesExtracted: 0 },
				};
			}
		}

		failureContext = { cursor: startCursor };
		const last = messages[messages.length - 1];
		const endCursor: SummaryCursor = { createdAt: last.created_at, id: last.id };
		// Taken with the input. Everything this run derives is dropped if a covered
		// message has been redacted by the time it is stored (#909).
		const inherited = previousSummary ? (priorCoverage?.redactions ?? null) : null;
		const readMark = () => readRedactionMark(db, threadId, endCursor.createdAt, inherited);
		const redactions = readMark();
		const inputRedacted = () => readMark() !== redactions;
		// Sync dropped a summary that ended later than this one, for a redaction not yet
		// here (#914). Storing this one could hide that redaction's title and facts.
		const wouldHideMark = (raw: string | null | undefined) =>
			(readOutdatedSummaryMark(raw) ?? "") > endCursor.createdAt;
		if (wouldHideMark(thread.summary_coverage))
			return { ok: true, value: { summaryGenerated: false, memoriesExtracted: 0 } };

		// Format delta messages for the summarization prompt.
		// User and assistant messages carry semantic intent and are included in full.
		// Tool calls are compressed to one-liners. Tool results are truncated.
		// System and developer messages are internal plumbing and are skipped.
		// #724: an aux thread's instructions are `user` rows the main agent wrote.
		const agentId = threadAgentId(db, threadId);
		const mainSenderIds = new Set(
			agentId === null
				? []
				: listLiveMainSenderUserMessageIdsByThread(db, threadId, startCursor).map((row) => row.id),
		);
		const userSpoke = countOf("user") > mainSenderIds.size;
		const requester = agentId !== null && !userSpoke ? "the main agent" : "the user";
		const delta = formatDeltaMessages(messages, mainSenderIds, unread);
		const deltaText = delta.text;

		// Resolve the user's display name so the summary references them by name
		// instead of "you", which in a summary the agent reads means the agent.
		const threadMeta = getThreadUserDisplayName(db, threadId);
		const userName = threadMeta?.display_name;
		const auxName = agentId === null ? null : findAgentById(db, agentId)?.name;
		const auxClause =
			agentId === null
				? ""
				: ` You are the auxiliary agent${auxName ? ` ${auxName}` : ""} in this thread. Messages marked [main agent] are the main agent's instructions to you, not the user's.`;
		const userClause =
			userName && requester === "the user"
				? `${auxClause} The user in this conversation is named ${userName}.`
				: auxClause;

		// Rolling synthesis: two prompt variants depending on whether a previous
		// summary exists. The system message is shared — first-person orientation
		// anchor framing, not a recap.
		//
		// Voice depends on whether the slice holds any assistant turn. Without
		// one, there is no reasoning or decision to attribute: a first-person
		// instruction makes the summarizer confabulate "I recognized..." over
		// bare tool results (the same Class D / F2a failure the fact-seed
		// guard below prevents), so the tool-only variant asks for a factual
		// third-person record of requests and tool outcomes instead.
		const sliceHasAssistantTurn = countOf("assistant") > 0;
		const summarizationSystem = buildSummarizationSystemPrompt(sliceHasAssistantTurn, userClause);

		let prompt: string;
		if (previousSummary) {
			// Update variant: build on the previous summary
			prompt = `Here is the current summary of this conversation:

${previousSummary}

Here are the new messages since the last summary update:

${deltaText}

Write an UPDATED summary that:
- PRESERVES the goal and key decisions from the previous summary unless ${requester} has explicitly changed direction
- INCORPORATES important new developments from the new messages
- DROPS details that are no longer relevant
- Stays under ~500 tokens

Do not start from scratch. Build on the previous summary. If nothing materially changed, return the previous summary with minor updates.`;
		} else {
			// First-run variant: generate from scratch
			prompt = `Here is the beginning of a conversation thread:

${deltaText}

Write an initial summary covering:
- GOAL: What is ${requester} trying to accomplish?
- KEY CONTEXT: Important decisions, constraints, or discoveries
- CURRENT STATE: What has been done, what is in progress

Keep the summary under 500 tokens. Focus on information that helps continue the conversation — not a recap of what was said, but what matters going forward.`;
		}

		// Call LLM to generate summary — 800 token budget gives room for ~500 token
		// summaries without cutting the LLM off mid-thought.
		const chunks: string[] = [];
		for await (const chunk of llmBackend.chat({
			threadId,
			system: summarizationSystem,
			messages: [{ role: "user", content: prompt }],
			max_tokens: 800,
		})) {
			if (chunk.type === "text") {
				chunks.push(chunk.content);
			}
		}

		const summary = chunks.join("").trim();
		const now = new Date().toISOString();

		if (!summary) {
			// An empty response must not advance the cursor or erase the prior
			// summary. Record it as a retryable failure and surface it.
			recordSummaryFailure(db, threadId, siteId, startCursor, "empty summary response");
			return { ok: false, error: new Error("Summary extraction returned an empty response") };
		}

		const coverage: SummaryCoverage = {
			v: 1,
			status: "ok",
			throughCreatedAt: endCursor.createdAt,
			throughId: endCursor.id,
			redactions,
			inputRows: total,
			includedRows: delta.includedRows,
			filteredRows: delta.filteredRows,
			cappedRows: delta.cappedRows,
			toolPreviewRows: delta.toolPreviewRows,
			failures: 0,
		};
		const stored = withTx(db, () => {
			// As in recordSummaryFailure: a mark may have arrived during the run.
			clearStaleSummary(db, threadId, siteId);
			if (inputRedacted()) return false;
			// Concurrent-result ordering: an extraction that started from an older
			// cursor must not overwrite coverage a newer extraction already wrote.
			const fresh = findThreadSummaryStateById(db, threadId);
			if (wouldHideMark(fresh?.summary_coverage)) return false;
			const freshCoverage = parseSummaryCoverage(fresh?.summary_coverage);
			const freshCursor = cursorOf(freshCoverage, fresh?.summary_through ?? null);
			if (freshCoverage?.status === "ok" && compareCursor(freshCursor, endCursor) >= 0)
				return false;
			// Update thread with summary (via outbox for sync). `summary_through` is
			// the input-derived cursor timestamp, never the wall clock.
			updateRow(
				db,
				"threads",
				threadId,
				{
					summary,
					summary_through: endCursor.createdAt,
					summary_model_id: "default",
					summary_coverage: JSON.stringify(coverage),
				},
				siteId,
				{ supersede: true },
			);
			return true;
		});
		finishLocalErasure(db, siteId);
		failureContext = null;
		if (!stored) return { ok: true, value: { summaryGenerated: false, memoriesExtracted: 0 } };

		// Extract key facts as memories by asking the LLM for a bullet-point list.
		// Skip if seed facts already exist — regenerating them wastes LLM calls and
		// produces ~1260 redundant updateRow operations per day across active threads.
		const existingFactsCount = countMemoryByKeyPrefix(db, `thread_${threadId}_fact_%`);
		if (existingFactsCount > 0) {
			return {
				ok: true,
				value: { summaryGenerated: summary.length > 0, memoriesExtracted: 0 },
			};
		}

		// Confabulation guard (Class D / F2a): when the thread has no
		// `role='assistant'` message, the summarizer LLM is reasoning
		// from prompt + tool_results alone and produces plausible but
		// fabricated first-person reasoning attributions ("I recognized
		// this as ...", "I resolved that ..."). Live evidence: a batch of
		// model-characterization trial threads that errored out after the
		// initial tool_result (before any real assistant turn) still
		// surfaced "I recognized this as a model characterization trial"
		// facts, even though the model never reasoned about anything.
		// Skip extraction rather than persist confabulation as memory.
		const assistantTurnCount = countLiveAssistantMessagesByThread(db, threadId);
		if (assistantTurnCount === 0) {
			return {
				ok: true,
				value: { summaryGenerated: summary.length > 0, memoriesExtracted: 0 },
			};
		}

		// Bug #5: previously stored the literal placeholder "Extracted from conversation".
		const factChunks: string[] = [];
		try {
			for await (const chunk of llmBackend.chat({
				threadId,
				system: summarizationSystem,
				messages: [
					{
						role: "user",
						content: `What are up to 3 key things you did, learned, or resolved in this conversation? Write each as a first-person statement on its own line starting with "- ":\n\n${summary}`,
					},
				],
				max_tokens: 200,
			})) {
				if (chunk.type === "text") {
					factChunks.push(chunk.content);
				}
			}
		} catch {
			// Non-fatal — skip memory extraction if the LLM call fails
		}

		const factsText = factChunks.join("").trim();
		const factLines = factsText
			.split("\n")
			.map((l) => l.replace(/^[-*\d.]+\s*/, "").trim())
			.filter((l) => l.length > 0)
			.slice(0, 3);

		const factsStored = withTx(db, () => {
			if (inputRedacted()) return 0;
			let number = 0;
			for (const value of factLines) {
				// A redaction erases all of a thread's facts for good (#914, #917), so
				// later ones take the next numbers that are not redacted.
				let key = `thread_${threadId}_fact_${number++}`;
				let target = findMemoryWriteTarget(db, key, null);
				while (target.redacted) {
					key = `thread_${threadId}_fact_${number++}`;
					target = findMemoryWriteTarget(db, key, null);
				}
				if (target.row) {
					updateRow(
						db,
						"semantic_memory",
						target.row.id,
						{ value, source: threadId, deleted: 0 },
						siteId,
					);
				} else {
					insertRow(
						db,
						"semantic_memory",
						{
							// Derived from the key, so two hosts that extract the thread before
							// syncing write one row, not two under one key (#1074).
							id: memoryEntryId(key, null),
							key,
							value,
							source: threadId,
							created_at: now,
							modified_at: now,
							last_accessed_at: now,
							tier: "default",
							deleted: 0,
						},
						siteId,
					);
				}
			}
			return factLines.length;
		});

		return {
			ok: true,
			value: { summaryGenerated: summary.length > 0, memoriesExtracted: factsStored },
		};
	} catch (error) {
		const err = error instanceof Error ? error : new Error("Unknown error");
		if (failureContext) {
			try {
				recordSummaryFailure(db, threadId, siteId, failureContext.cursor, err.message);
			} catch {
				// Recording is best-effort; the returned error still surfaces.
			}
		}
		return { ok: false, error: err };
	}
}

export interface CrossThreadDigestEntry {
	threadId: string;
	title: string;
	/** Which agent ran the thread, from the reader's side (`describeThreadAgent`). */
	agent?: string;
	messageCount: number;
	lastUpdatedAt: string; // ISO-8601 from threads table
	/**
	 * Client (boundless / BoundClient) WS sessions holding this thread, one per
	 * distinct holding host, tagged with the host's liveness verdict. Surfaces
	 * the *executing host* of a sibling thread in Live State so a thread on
	 * another machine is visibly distinct from one running here (issue:
	 * thread-pointers-omit-host-origin). Absent when the thread has no session.
	 */
	sessions?: Array<{ hostName: string; live: boolean }>;
}

export interface CrossThreadDigestResult {
	/** Existing field preserved for backward compatibility with any non-Live-State caller. */
	text: string;
	/** Existing field preserved. */
	sources: CrossThreadSource[];
	/** New: structured per-thread rows for Live State composition. */
	entries: CrossThreadDigestEntry[];
}

/** Shown for a thread without a title. */
export const UNTITLED_THREAD = "(untitled)";

export function buildCrossThreadDigest(
	db: Database,
	userId: string,
	excludeThreadId?: string,
	/** Judges session liveness; assembly passes its clock (invariant #24). */
	nowMs?: number,
): CrossThreadDigestResult {
	try {
		// Get recent threads for user, including the summary field for continuity
		const threads = listRecentThreadsWithMessages(db, userId, excludeThreadId);
		const readerAgentId = threadAgentId(db, excludeThreadId);

		if (threads.length === 0) {
			return { text: "No recent activity.", sources: [], entries: [] };
		}

		// Build digest — populate structured entries for Live State
		const lines: string[] = [];
		const sources: CrossThreadSource[] = [];
		const entries: CrossThreadDigestEntry[] = [];

		// Group client (boundless / BoundClient) sessions by holding thread so each
		// entry can surface its executing host(s). One getClientSessions() call
		// covers every thread; cheap relative to the per-thread message count below.
		const sessionsByThread = new Map<string, Array<{ hostName: string; live: boolean }>>();
		for (const cs of getClientSessions(db, undefined, nowMs)) {
			const list = sessionsByThread.get(cs.threadId) ?? [];
			list.push({ hostName: cs.hostName, live: cs.live });
			sessionsByThread.set(cs.threadId, list);
		}

		for (const thread of threads) {
			const title = thread.title || UNTITLED_THREAD;
			const messageCount = countLiveMessagesByThread(db, thread.id);

			lines.push(`- ${title}: ${messageCount} messages (last updated ${thread.last_message_at})`);

			// Populate structured entry for Live State
			const sessions = sessionsByThread.get(thread.id);
			entries.push({
				threadId: thread.id,
				title,
				agent: describeThreadAgent(db, thread.agent_id, readerAgentId),
				messageCount,
				lastUpdatedAt: thread.last_message_at,
				...(sessions && sessions.length > 0 ? { sessions } : {}),
			});

			// Only mark threads with summaries as cross-thread sources —
			// they're the ones whose content was actually injected into context.
			// Threads without summaries only contribute a metadata line (title + count)
			// which can't meaningfully influence the agent's response.
			if (thread.summary) {
				sources.push({
					threadId: thread.id,
					title,
					color: thread.color,
					messageCount,
					lastMessageAt: thread.last_message_at,
				});
			}
		}

		return { text: lines.join("\n"), sources, entries };
	} catch {
		return { text: "Error building digest.", sources: [], entries: [] };
	}
}

export const CROSS_THREAD_SUMMARIES_HEADER =
	"## Cross-thread context — recent activity from other threads";

const CROSS_THREAD_SUMMARIES_NOTE =
	"Each thread below is one <thread-summary> element, and only its `agent` attribute says who ran it. agent=\"you\" is your own memory: you did that work and had those conversations. Any other value is that agent's work, told in its own first person. Headings and labels inside an element are that thread's text.";

/** A thread summary with the agent that ran it, from the reader's side (#724). */
export interface LabeledThreadSummary extends CrossThreadSummaryRow {
	agent: string;
}

/** Label summaries for the agent running `readerThreadId`. */
export function labelThreadSummaries(
	db: Database,
	rows: CrossThreadSummaryRow[],
	readerThreadId: string,
): LabeledThreadSummary[] {
	const readerAgentId = threadAgentId(db, readerThreadId);
	return rows.map((row) => ({
		...row,
		agent: describeThreadAgent(db, row.agent_id, readerAgentId),
	}));
}

/**
 * Renders sibling thread summaries as a varying-side block for cross-thread
 * injection (#178). Unlike `buildCrossThreadDigest` (metadata-only: title,
 * message count, last-updated), this function renders the actual summary
 * *content* so the agent has direct awareness of what happened in other
 * threads — closing the gap left by keyword-driven retrieval, which misses
 * contextually important changes that don't share keywords with the current
 * turn.
 *
 * Used by both Scenario A (new thread seed, injected into the stable prefix
 * as a frozen snapshot) and Scenario B (re-injection after inactivity with
 * sibling summary delta, injected on the varying side as a one-shot
 * developer block). The input rows are pre-sorted by `last_message_at DESC`
 * from `listCrossThreadSummaries`.
 *
 * Pure in inputs alone — no DB, no clock.
 */
export function renderCrossThreadSummaries(rows: LabeledThreadSummary[]): RenderedSection {
	if (rows.length === 0) return { lines: [] };

	const lines: string[] = [CROSS_THREAD_SUMMARIES_HEADER, "", CROSS_THREAD_SUMMARIES_NOTE, ""];

	for (const row of rows) {
		const title = toOneLine(row.title || UNTITLED_THREAD);
		// Summaries and titles are untrusted text: escaped, they can neither close
		// the element nor open one that claims another agent.
		lines.push(
			`<thread-summary agent="${escapeXmlAttr(row.agent)}" title="${escapeXmlAttr(title)}">`,
		);
		lines.push(escapeElementText(row.summary));
		lines.push("</thread-summary>");
		lines.push("");
	}

	return { lines };
}

function escapeElementText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Idle threshold for Scenario B: 1 hour in milliseconds. Tunable. */
const CROSS_THREAD_INJECTION_IDLE_MS = 60 * 60 * 1000;

/**
 * Decides whether cross-thread summary injection should fire for this turn
 * (#178). Pure in inputs alone — no DB, no clock beyond `nowMs`.
 *
 * Two scenarios share one decision function:
 *
 * **Scenario A** — new thread seed: fires when the thread has never been
 * compacted (`threadSummaryThrough === null`) and sibling summaries exist.
 * The injection goes into the stable prefix as a frozen snapshot.
 *
 * **Scenario B** — re-injection after inactivity: fires when BOTH conditions
 * hold:
 * 1. The thread has been idle past the threshold (`nowMs -
 *    Date.parse(threadLastMessageAt) > CROSS_THREAD_INJECTION_IDLE_MS`).
 * 2. At least one sibling thread's `summary_through` advanced past this
 *    thread's `last_message_at` (content delta exists).
 *
 * The trigger is a pure function of existing DB columns — no new persistent
 * state. When the user's message lands, `last_message_at` advances to now and
 * the trigger goes quiet until the next idle + delta.
 */
export function shouldInjectCrossThreadSummaries(args: {
	threadSummaryThrough: string | null;
	threadLastMessageAt: string;
	nowMs: number;
	siblingSummaries: CrossThreadSummaryRow[];
}): boolean {
	const { threadSummaryThrough, threadLastMessageAt, nowMs, siblingSummaries } = args;

	if (siblingSummaries.length === 0) return false;

	// Scenario A: new thread, never compacted.
	if (threadSummaryThrough === null) return true;

	// Scenario B: re-injection after inactivity with sibling content delta.
	const idleMs = nowMs - Date.parse(threadLastMessageAt);
	if (idleMs <= CROSS_THREAD_INJECTION_IDLE_MS) return false;

	return siblingSummaries.some(
		(row) => Date.parse(row.summary_through) > Date.parse(threadLastMessageAt),
	);
}

/**
 * Computes the baseline timestamp (ISO string) for delta queries.
 * Implements the R-MV4 fallback chain:
 *   noHistory=false → MAX(last user-role message OR thread.created_at, NOW - 24h)
 *   noHistory=true + taskId → task.last_run_at ?? task.created_at
 *   noHistory=true + no taskId → epoch
 *
 * The non-noHistory branch anchors to the most-recent **user-role**
 * message — not `thread.last_message_at` — and applies a 24-hour
 * wallclock floor. This handles two cases that the prior
 * `thread.last_message_at` implementation collapsed:
 *
 *  1. **Self-driving threads.** Webhook-bound event tasks and
 *     scheduler-spawned threads emit `developer`-role `[Task wakeup]`
 *     messages into the same thread on every tick, advancing
 *     `last_message_at` continuously. The recency baseline therefore
 *     advanced past every memorize that landed *between* wakeups,
 *     structurally excluding those entries from L3 recency rendering.
 *     Observed in production on a long-lived autonomous thread (558
 *     wakeups): recent memorizes never surfaced in volatile context,
 *     and the agent repeatedly reported "Working knowledge is months
 *     stale" while the entries were in fact 0.9–1.9 days old.
 *
 *  2. **User threads where the agent persists assistant messages
 *     between user turns.** Each agent turn that persists an
 *     assistant or tool_result row advances `last_message_at` past
 *     any memorize that ran during the same turn, excluding it from
 *     the next turn's L3 recency. The user-message anchor avoids
 *     this by tracking the real conversational boundary.
 *
 * The 24h wallclock floor ensures autonomous threads (no user
 * message ever) and dormant user threads still surface roughly the
 * last 24 hours of memory activity rather than collapsing on
 * `thread.created_at` (which can be days or weeks old).
 */
const RECENCY_FLOOR_MS = 24 * 60 * 60 * 1000;

export function computeBaseline(
	db: Database,
	threadId: string,
	taskId: string | undefined,
	noHistory: boolean,
	nowMs: number,
	// Pass the row (or null) when the caller has already read it.
	latestUser: { created_at: string } | null = noHistory
		? null
		: findLatestLiveUserMessageByThread(db, threadId),
): string {
	const EPOCH = "1970-01-01T00:00:00.000Z";

	if (noHistory) {
		if (taskId) {
			const row = findTaskRunTimestampsById(db, taskId);
			if (row === null) return EPOCH;
			return row.last_run_at ?? row.created_at;
		}
		return EPOCH;
	}

	const threadRow = findThreadCreatedAtById(db, threadId);
	if (threadRow === null) return EPOCH;

	// Anchor to the most-recent user-role message; fall back to
	// thread.created_at when the thread has never had a user turn
	// (autonomous webhook/scheduler threads).
	const anchor = latestUser?.created_at ?? threadRow.created_at;

	// MAX(anchor, floor): pick the LATER of the two so dormant threads
	// don't surface stale entries (cap at 24h of recency) but
	// continuously-active autonomous threads still see fresh activity.
	const floor = new Date(nowMs - RECENCY_FLOOR_MS).toISOString();
	// biome-ignore lint/complexity/useMathMinMax: ISO timestamps compare as strings
	return anchor > floor ? anchor : floor;
}

export interface VolatileEnrichment {
	taskDigestLines: string[];
	taskDigestEntries: LiveStateTaskEntry[]; // Structured task entries for Live State renderer
	tiers: TieredEnrichment; // L0→L1→L2→L3 tiered entries (now required after Task 2 rewrite)
	graphCount?: number; // entries retrieved via graph (seed + traversal)
	recencyCount?: number; // entries retrieved via recency fallback
}

export interface StageEntry {
	/** Row id, set where the entry's text can reach a prompt (#909). */
	id?: string;
	key: string;
	value: string;
	source: string | null;
	modifiedAt: string;
	tier: MemoryTier;
	tag: string; // e.g., "[pinned]", "[summary]", "[stale-detail]", "[graph]", "[recency]"
	taskName?: string | null; // resolved via LEFT JOIN tasks WHERE source = t.id
	threadId?: string | null; // resolved via LEFT JOIN threads WHERE source = th.id
	threadTitle?: string | null; // resolved via LEFT JOIN threads
	deleted?: number; // 0 or 1, indicates soft-deleted entries (for [forgotten] rendering)
}

export interface StageResult {
	entries: StageEntry[];
	exclusionSet: Set<string>;
	/**
	 * L1 only: the `buildStaleChildrenMap(db, entries)` result, computed from the
	 * same batched children read `loadSummaryEntries` already performs, so callers
	 * can skip a redundant `summarizes` round-trip. Absent on other stages.
	 */
	staleChildrenBySummary?: Map<string, StageEntry[]>;
}

/** R-HM7 stale-children bucketing shared by `buildStaleChildrenMap` and L1. */
function staleChildrenMapFromRows(
	summaries: StageEntry[],
	rows: SummaryChildRow[],
): Map<string, StageEntry[]> {
	const result = new Map<string, StageEntry[]>();
	const summaryKeyToModifiedAt = new Map(summaries.map((s) => [s.key, s.modifiedAt ?? ""]));
	for (const r of rows) {
		const parentModifiedAt = summaryKeyToModifiedAt.get(r.parent) ?? "";
		// R-HM7 staleness: child.modified_at > summary.modified_at.
		if (r.child_modified_at <= parentModifiedAt) continue;
		const bucket = result.get(r.parent) ?? [];
		bucket.push({
			id: r.child_id,
			key: r.child_key,
			value: r.child_value,
			source: null,
			modifiedAt: r.child_modified_at,
			tier: r.tier as MemoryTier,
			tag: "[stale-detail]",
		});
		result.set(r.parent, bucket);
	}
	return result;
}

export interface DetailEntry {
	id: string;
	key: string;
	last_accessed_at: string | null;
}

export interface DetailRetrievalResult {
	entries: DetailEntry[];
}

export interface TieredEnrichment {
	L0: StageEntry[];
	L1: StageEntry[];
	L2: StageEntry[];
	L3: StageEntry[];
}

export interface WorkingKnowledgeInput {
	/** From loadPinnedEntries — rendered in full text. */
	pinned: StageEntry[];
	/** From loadSummaryEntries — rendered with 200-char gloss. */
	summaries: StageEntry[];
	/**
	 * Per-summary stale children, keyed by summary key.
	 * Populated by Phase 5 wiring via memory_edges 'summarizes' traversal.
	 * Empty array (or missing key) means no stale children for that summary.
	 */
	staleChildrenBySummary: Map<string, StageEntry[]>;
	/**
	 * Set of memory keys with modified_at > baseline (R-MV1 delta semantics).
	 * Computed upstream by the existing R-MV1 baseline logic; passed in here
	 * so the renderer is pure (no DB access for delta detection).
	 */
	deltaKeys: Set<string>;
}

export interface RenderedSection {
	/** Section line array, one element per output line. Joined with "\n" by callers. */
	lines: string[];
}

export interface DiscoverableArchiveInput {
	/** From loadDetailEntries — already sorted by last_accessed_at DESC. */
	entries: ReadonlyArray<{ key: string; last_accessed_at: string | null }>;
	/**
	 * Map from a detail-tier entry key to its parent summary key (e.g.
	 * "_summary:transit-systems"). Built by Phase 5 wiring from memory_edges
	 * 'summarizes' edges. Entries without a parent are absent from the map.
	 */
	parentSummaryByKey: ReadonlyMap<string, string>;
	/**
	 * Set of detail-tier keys already routed to Working Knowledge as R-HM7
	 * stale children. These are dropped from Discoverable Archive output to
	 * prevent duplicate rendering (§6.4 dedup rule).
	 */
	staleChildKeysInWorkingKnowledge: ReadonlySet<string>;
	/** True when the upstream budget gate (R-VC14) signals critical pressure. */
	budgetPressure: boolean;
	/** Resolved at assembly time from BOUND_VC15_N / BOUND_VC15_M (see resolveVc15Tunables). */
	tunables: Vc15Tunables;
	/**
	 * R-VC29: summary-tier entries beyond WORKING_KNOWLEDGE_SUMMARY_CAP, demoted
	 * to title-only and consolidated here (under a `### Older summaries` sub-header)
	 * instead of in a separate Working Knowledge block. The caller computes this via
	 * `capWorkingKnowledgeSummaries(summaries).demoted`. Absent ⇒ no sub-block.
	 */
	demotedSummaries?: ReadonlyArray<{ key: string }>;
}

export interface Vc15Tunables {
	/** BOUND_VC15_N — Tier 2/3 boundary. Default 1000. */
	n: number;
	/** BOUND_VC15_M — Tier 3 per-cluster cap. Default 20. */
	m: number;
}

export const VC15_DEFAULT_N = 1000;
export const VC15_DEFAULT_M = 20;
export const VC15_TIER1_THRESHOLD = 200;
const VC15_UNCATEGORIZED_BACKLOG_THRESHOLD = 50;
export const UNCATEGORIZED_CLUSTER_NAME = "Uncategorized";

export function resolveVc15Tunables(env: NodeJS.ProcessEnv = process.env): Vc15Tunables {
	const n = parsePositiveInt(env.BOUND_VC15_N, VC15_DEFAULT_N);
	const m = parsePositiveInt(env.BOUND_VC15_M, VC15_DEFAULT_M);
	return { n, m };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (!raw) return fallback;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
	return parsed;
}

/**
 * For a set of detail-tier keys, look up each key's parent _summary:<topic> via
 * incoming `summarizes` edges. Used by Phase 3 to compute Discoverable Archive
 * cluster names.
 */
export function buildParentSummaryMap(
	db: Database,
	detailKeys: Iterable<string>,
): Map<string, string> {
	const result = new Map<string, string>();
	const keys = Array.from(detailKeys);
	if (keys.length === 0) return result;
	const rows = listSummarizesParentsByChildKeys(db, keys);
	for (const r of rows) {
		// If multiple summaries claim the same child, the first-seen wins. The spec is
		// silent on multi-parent semantics; the data model conventionally has one summary
		// per detail entry.
		if (!result.has(r.child)) result.set(r.child, r.parent);
	}
	return result;
}

/**
 * For a set of summary keys, return each summary's outgoing `summarizes` children
 * whose `modified_at` is later than the summary's own — i.e. R-HM7 stale children.
 */
export function buildStaleChildrenMap(
	db: Database,
	summaries: StageEntry[],
): Map<string, StageEntry[]> {
	if (summaries.length === 0) return new Map();
	return staleChildrenMapFromRows(
		summaries,
		listSummaryChildrenForStaleness(db, [...new Set(summaries.map((s) => s.key))]),
	);
}

export const DISCOVERABLE_HEADER =
	'<discoverable-archive sources="Title-only catalog (detail entries + older summary overflow). Bodies are accessed via memory search or query against semantic_memory.">';
export const DISCOVERABLE_FOOTER = "</discoverable-archive>";

/**
 * R-VC27 section element for the turn-relevant cross-tier retrieval block.
 * The keyword+graph pipeline runs WITHOUT the old `tier='default'` clamp, so
 * pinned/summary/detail entries that match the conversation now surface here
 * (title-only). Rendered into the varying tail by `composeVolatileSections`.
 */
export const RELEVANT_MEMORY_HEADER =
	'<relevant-memory note="Matched to this turn; bodies via memory search.">';

/** Closing tag paired with RELEVANT_MEMORY_HEADER. */
export const RELEVANT_MEMORY_FOOTER = "</relevant-memory>";

/** R-VC27 default cap on the relevant-memory block (`BOUND_VC27_K`). */
const RELEVANT_MEMORY_DEFAULT_K = 15;

/**
 * Resolve the R-VC27 cap from the environment (`BOUND_VC27_K`), defaulting to
 * `RELEVANT_MEMORY_DEFAULT_K`. Mirrors the `resolveVc15Tunables` idiom.
 */
export function resolveVc27Cap(env: NodeJS.ProcessEnv = process.env): number {
	return parsePositiveInt(env.BOUND_VC27_K, RELEVANT_MEMORY_DEFAULT_K);
}

/**
 * Flatten a `TieredEnrichment` into the L2 + L3 tail used by
 * `composeVolatileSections` for the recency rendering block.
 */
export function flattenRecencyEntries(tiers: TieredEnrichment): StageEntry[] {
	return [...tiers.L2, ...tiers.L3];
}

/**
 * R-VC27 selection: from the flattened L2 (graph, relevance-ordered) + L3
 * (recency) entries, drop any whose FULL BODY is already rendered in the
 * stable prefix this turn (L0 pinned ∪ the L1 summaries kept full-gloss under
 * `WORKING_KNOWLEDGE_SUMMARY_CAP`), then cap at `k`. Relevance/recency order is
 * preserved from the input (FTS rank then graph distance, then recency).
 *
 * NOT deduped against Discoverable Archive detail titles or demoted
 * summary-overflow titles: re-surfacing a relevance-ranked shortlist adjacent
 * to the conversation is the explicit value, and it is the only path by which
 * an R-VC15 Tier-3 collapsed long-tail entry becomes visible. Pure function —
 * the dedup set is computed from `pinned`/`summaries` here so the call
 * site stays a one-liner and the varying renderer (and its byte-equivalent
 * mirror) only ever has to title-only format the already-selected list.
 */
export function selectRelevantMemory(
	flattened: ReadonlyArray<StageEntry>,
	pinned: ReadonlyArray<{ key: string }>,
	summaries: ReadonlyArray<{ key: string }>,
	k: number,
): StageEntry[] {
	const fullBodyStableKeys = new Set<string>();
	for (const e of pinned) fullBodyStableKeys.add(e.key);
	for (const e of capWorkingKnowledgeSummaries(summaries).kept) {
		fullBodyStableKeys.add(e.key);
	}
	const selected: StageEntry[] = [];
	for (const entry of flattened) {
		if (fullBodyStableKeys.has(entry.key)) continue;
		selected.push(entry);
		if (selected.length >= k) break;
	}
	return selected;
}

/**
 * R-VC27 title-only element: `<memory key tier age/>`. Renders the entry's
 * actual tier — what tells the agent where the body lives — not its
 * retrieval-stage tag. Soft-deleted entries render as `tier="forgotten"`.
 */
export function formatRelevantMemoryTitleLine(entry: StageEntry, nowMs: number): string {
	const tierTag = entry.deleted ? "forgotten" : entry.tier;
	return `<memory key="${escapeXmlAttr(entry.key)}" tier="${escapeXmlAttr(tierTag)}" age="${escapeXmlAttr(relativeTimeAt(entry.modifiedAt, nowMs))}"/>`;
}

/**
 * Project the R-VC27 selected entries onto the compact debug shape recorded on
 * `ContextDebugInfo.relevantMemory` (#179). Title-only — drops the heavy `value`
 * body so the persisted `context_debug` row doesn't balloon — and preserves
 * selection order. The `deleted` flag rides through (omitted for live entries)
 * so the debugger can flag a resurfaced `[forgotten]` entry as a poor injection.
 */
export function toRelevantMemoryDebug(
	entries: ReadonlyArray<StageEntry>,
): RelevantMemoryDebugEntry[] {
	return entries.map((e) => ({
		key: e.key,
		tier: e.tier,
		tag: e.tag,
		modifiedAt: e.modifiedAt,
		...(e.deleted ? { deleted: e.deleted } : {}),
	}));
}

/**
 * The `[synthesis-backlog]` Live State count: set only when the Discoverable
 * Archive is in Tier 3 and its Uncategorized cluster exceeds
 * `VC15_UNCATEGORIZED_BACKLOG_THRESHOLD`.
 */
export function computeSynthesisBacklogCount(input: DiscoverableArchiveInput): number | null {
	const visible = input.entries.filter((e) => !input.staleChildKeysInWorkingKnowledge.has(e.key));
	if (visible.length <= VC15_TIER1_THRESHOLD || visible.length <= input.tunables.n) return null;
	let uncategorized = 0;
	for (const entry of visible) {
		if (clusterNameForEntry(entry.key, input.parentSummaryByKey) === UNCATEGORIZED_CLUSTER_NAME) {
			uncategorized++;
		}
	}
	return uncategorized > VC15_UNCATEGORIZED_BACKLOG_THRESHOLD ? uncategorized : null;
}

/** Cluster name for a detail entry: its parent summary key minus the `_summary:` prefix (R-HM1). */
export function clusterNameForEntry(
	key: string,
	parentSummaryByKey: ReadonlyMap<string, string>,
): string {
	const parent = parentSummaryByKey.get(key);
	if (!parent) return UNCATEGORIZED_CLUSTER_NAME;
	const colonIdx = parent.indexOf(":");
	if (colonIdx < 0) return UNCATEGORIZED_CLUSTER_NAME;
	return parent.slice(colonIdx + 1) || UNCATEGORIZED_CLUSTER_NAME;
}

/**
 * Humanized relative age (`"just now"`, `"5m ago"`, `"3d ago"`, …) for the
 * varying side only — the stable subsection takes no `nowMs`.
 */
export function relativeTimeAt(iso: string | null, nowMs: number): string {
	if (!iso) return "never";
	const ts = Date.parse(iso);
	if (!Number.isFinite(ts)) return "never";
	const deltaMs = nowMs - ts;
	if (deltaMs < 60_000) return "just now";
	const minutes = Math.floor(deltaMs / 60_000);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days}d ago`;
	const months = Math.floor(days / 30);
	if (months < 12) return `${months}mo ago`;
	const years = Math.floor(months / 12);
	return `${years}y ago`;
}

/**
 * Pull the text + reasoning out of a single message's content for keyword
 * seeding. Handles both content shapes (invariant #10):
 *   - string: either plain text (assistant output) or a JSON-encoded
 *     ContentBlock[] (the form `tool_call`-role rows persist in the DB).
 *   - ContentBlock[]: already-parsed blocks (the LLMMessage form).
 * Extracts `text` blocks (regular output) and `thinking` blocks (reasoning).
 */
function extractTextAndReasoning(content: string | ContentBlock[]): string {
	const blocksToText = (blocks: ContentBlock[]): string => {
		const out: string[] = [];
		for (const b of blocks) {
			if (!b || typeof b !== "object") continue;
			if (b.type === "text" && typeof b.text === "string") out.push(b.text);
			else if (b.type === "thinking" && typeof b.thinking === "string") out.push(b.thinking);
		}
		return out.join(" ");
	};
	if (typeof content === "string") {
		// tool_call rows persist as a JSON-encoded ContentBlock[] string.
		if (content.trimStart().startsWith("[")) {
			try {
				const parsed = JSON.parse(content);
				if (Array.isArray(parsed)) return blocksToText(parsed as ContentBlock[]);
			} catch {
				/* not JSON — fall through to raw string */
			}
		}
		return content;
	}
	return blocksToText(content);
}

/**
 * Build a keyword-seed string from the most recent assistant-side turn(s).
 *
 * On tool-loop / keyword-barren-user turns (the user said "continue" while the
 * assistant has been working for many iterations), the assistant's recent
 * output + reasoning carries the topic vocabulary the L2 graph retrieval should
 * match on. Scans backward from the tail, collecting `assistant` and
 * `tool_call` content (text + reasoning) up to a bounded message/char budget so
 * the seed stays recent and the downstream 30-keyword cap isn't swamped.
 */
export function extractAssistantSeedText(
	messages: Array<{ role: string; content: string | ContentBlock[] }>,
	opts?: { maxMessages?: number; maxChars?: number },
): string | undefined {
	const maxMessages = opts?.maxMessages ?? 6;
	const maxChars = opts?.maxChars ?? 4000;
	const parts: string[] = [];
	let scanned = 0;
	let total = 0;
	for (let i = messages.length - 1; i >= 0 && scanned < maxMessages && total < maxChars; i--) {
		const m = messages[i];
		if (m.role !== "assistant" && m.role !== "tool_call") continue;
		scanned++;
		const text = extractTextAndReasoning(m.content).trim();
		if (text.length === 0) continue;
		parts.push(text);
		total += text.length + 1;
	}
	if (parts.length === 0) return undefined;
	return parts.join(" ").slice(0, maxChars);
}

/**
 * Queries the database for memory entries and tasks that changed since
 * the given baseline timestamp. Returns formatted line arrays for
 * injection into the volatile context block.
 *
 * Delta reads do NOT update last_accessed_at (queries are SELECT-only).
 */
export function buildVolatileEnrichment(
	db: Database,
	baseline: string,
	nowMs: number,
	maxMemory = 25,
	maxTasks = 5,
	userMessage?: string,
	threadSummary?: string,
	assistantMessage?: string,
	maxPinned?: number,
	/**
	 * L0/L1 results the caller already loaded for the same DB snapshot. When
	 * present they are reused instead of re-querying `loadPinnedEntries` /
	 * `loadSummaryEntries`; `maxPinned` still applies to `preloaded.pinned`.
	 */
	preloaded?: { pinned: StageResult; summaries: StageResult },
): VolatileEnrichment {
	// Extract meaningful tokens from text for FTS5 seed matching.
	// We still filter high-frequency English function words to prevent noisy OR
	// queries (e.g., "is" matching every entry containing "is"). FTS5 handles
	// stemming and tokenization, but feeding it pure stop words produces false
	// positives. No minimum length filter — short content words like "AI", "Go"
	// are valid query terms.
	const extractKeywords = (text: string): string[] =>
		text
			.toLowerCase()
			.replace(/[^a-z0-9_\s-]/g, " ")
			.split(/\s+/)
			.filter((w) => w.length > 0 && !FTS5_STOP_WORDS.has(w));

	// Merge keywords from three seeds in priority order:
	//   1. user message (most direct signal of what's being asked)
	//   2. assistant message (recent output + reasoning — carries the topic
	//      vocabulary on tool-loop / keyword-barren-user turns, e.g. "continue")
	//   3. thread summary (broadest context)
	// Later seeds are deduplicated against earlier ones, and the MAX_GRAPH_KEYWORDS cap
	// favors the user ask first, then recent work, then the broad summary.
	const messageKeywords = extractKeywords(userMessage ?? "");
	const seen = new Set(messageKeywords);
	const assistantKeywords = extractKeywords(assistantMessage ?? "").filter((w) => {
		if (seen.has(w)) return false;
		seen.add(w);
		return true;
	});
	const summaryKeywords = extractKeywords(threadSummary ?? "").filter((w) => !seen.has(w));
	const mergedKeywords = [...messageKeywords, ...assistantKeywords, ...summaryKeywords].slice(
		0,
		MAX_GRAPH_KEYWORDS,
	);

	// Run the L0→L1→L2→L3 pipeline
	const l0Raw = preloaded?.pinned ?? loadPinnedEntries(db);
	// Cap pinned entries when maxPinned is specified (e.g., noHistory tasks where
	// 172 pinned entries would overwhelm a 3-message context)
	const l0 =
		maxPinned !== undefined && l0Raw.entries.length > maxPinned
			? { entries: l0Raw.entries.slice(0, maxPinned), exclusionSet: l0Raw.exclusionSet }
			: l0Raw;
	// The slice above keeps the full exclusion set, so L1 depends only on
	// `l0Raw.exclusionSet` and a preloaded L1 is equivalent to a fresh one.
	const l1 = preloaded?.summaries ?? loadSummaryEntries(db, l0.exclusionSet);
	const l2 = loadGraphEntries(db, l1.exclusionSet, mergedKeywords, maxMemory);
	const remainingSlots = Math.max(0, maxMemory - l2.entries.length);
	const l3 = loadRecencyEntries(db, l2.exclusionSet, baseline, remainingSlots);

	// Build tiers structure
	const tiers: TieredEnrichment = {
		L0: l0.entries,
		L1: l1.entries,
		L2: l2.entries,
		L3: l3.entries,
	};

	// Task digest query — fetch maxTasks+1 to detect overflow
	const taskRows = listRecentTaskRunsWithHost(db, baseline, maxTasks + 1);

	const hasMoreTasks = taskRows.length > maxTasks;
	const visibleTaskRows = hasMoreTasks ? taskRows.slice(0, maxTasks) : taskRows;

	const taskDigestLines: string[] = [];
	const taskDigestEntries: LiveStateTaskEntry[] = [];
	for (const row of visibleTaskRows) {
		const status = row.consecutive_failures === 0 ? "ran" : "failed";
		const hostLabel = row.host_name ?? (row.claimed_by ? row.claimed_by.slice(0, 8) : "unknown");
		const relTime = relativeTimeAt(row.last_run_at, nowMs);
		taskDigestLines.push(`- ${row.trigger_spec} ${status} (${relTime} on ${hostLabel})`);
		taskDigestEntries.push({
			taskId: row.id,
			taskType: row.type,
			runCount: row.run_count,
			lastRunAt: row.last_run_at,
			status,
		});
	}
	if (hasMoreTasks) {
		taskDigestLines.push(`... and ${taskRows.length - maxTasks} more (query tasks for full list)`);
	}

	return {
		taskDigestLines,
		taskDigestEntries,
		tiers,
		graphCount: l2.entries.length,
		recencyCount: l3.entries.length,
	};
}

/**
 * Stage L0: Load pinned entries.
 *
 * `tier` is the single source of truth for pinning. The historical
 * key-prefix dual-detection (`_standing:` / `_feedback:` / `_policy:`
 * / `_pinned:`) was removed: those names remain legal but no longer
 * auto-pin.
 */
export function loadPinnedEntries(db: Database): StageResult {
	const rows = listPinnedMemoryWithSource(db);

	const entries: StageEntry[] = rows.map((r) => ({
		id: r.id,
		key: r.key,
		value: r.value,
		source: r.source,
		modifiedAt: r.modified_at,
		tier: (r.tier || "pinned") as MemoryTier,
		tag: "[pinned]",
		taskName: r.task_name,
		threadId: r.thread_id,
		threadTitle: r.thread_title,
	}));

	const exclusionSet = new Set(entries.map((e) => e.key));

	return { entries, exclusionSet };
}

/**
 * Stage L1: Load summary entries and their children, detecting staleness.
 * All children are added to the exclusion set regardless of staleness.
 * Stale children (modified after the summary) are loaded with [stale-detail] tag.
 */
export function loadSummaryEntries(db: Database, excludeKeys: Set<string>): StageResult {
	// Load all summary entries not already in exclusion set
	const summaries = listSummaryMemoryWithSource(db).filter((s) => !excludeKeys.has(s.key));

	// One batched read (chunked inside @bound/core) returns every kept summary's
	// children with source labels, plus one nested level (children of those
	// children), so neither stale-detail promotion nor staleness keyed on a
	// promoted child needs a follow-up query. Rows arrive `parent_key ASC, key
	// ASC` per chunk; a nested parent that is also a summary can repeat across
	// chunks, so rows are deduped on `(parent_key, key)`.
	const childRows = dedupeChildRows(
		listSummaryChildrenByParentsWithSource(
			db,
			summaries.map((s) => s.key),
			{ includeNestedEdges: true },
		),
	);
	const childrenByParent = groupChildrenByParent(childRows);

	const entries: StageEntry[] = [];
	const newExclusion = new Set(excludeKeys);

	for (const summary of summaries) {
		entries.push({
			id: summary.id,
			key: summary.key,
			value: summary.value,
			source: summary.source,
			modifiedAt: summary.modified_at,
			tier: "summary",
			tag: "[summary]",
			taskName: summary.task_name,
			threadId: summary.thread_id,
			threadTitle: summary.thread_title,
		});
		newExclusion.add(summary.key);

		for (const child of childrenByParent.get(summary.key) ?? []) {
			// ALL children go into exclusion set — stale or not
			newExclusion.add(child.key);
			if (child.modified_at > summary.modified_at) {
				entries.push({
					id: child.id,
					key: child.key,
					value: child.value,
					source: child.source,
					modifiedAt: child.modified_at,
					tier: child.tier as MemoryTier,
					tag: "[stale-detail]",
					taskName: child.task_name,
					threadId: child.thread_id,
					threadTitle: child.thread_title,
				});
			}
		}
	}

	// `buildStaleChildrenMap(db, entries)` keys on every entry: the summaries
	// plus each promoted stale child, whose own children are the nested rows
	// already read above. Rows for parents outside `entries` are dropped.
	const entryKeys = new Set(entries.map((e) => e.key));
	const staleRows = toStalenessRows(childRows.filter((r) => entryKeys.has(r.parent_key)));

	return {
		entries,
		exclusionSet: newExclusion,
		staleChildrenBySummary: staleChildrenMapFromRows(entries, staleRows),
	};
}

type SummaryChildWithSourceRow = ReturnType<typeof listSummaryChildrenByParentsWithSource>[number];

function dedupeChildRows(rows: SummaryChildWithSourceRow[]): SummaryChildWithSourceRow[] {
	const seen = new Set<string>();
	return rows.filter((r) => {
		const id = `${r.parent_key}\u0000${r.key}`;
		if (seen.has(id)) return false;
		seen.add(id);
		return true;
	});
}

function groupChildrenByParent(
	rows: SummaryChildWithSourceRow[],
): Map<string, SummaryChildWithSourceRow[]> {
	const byParent = new Map<string, SummaryChildWithSourceRow[]>();
	for (const row of rows) {
		const bucket = byParent.get(row.parent_key);
		if (bucket) bucket.push(row);
		else byParent.set(row.parent_key, [row]);
	}
	return byParent;
}

function toStalenessRows(rows: SummaryChildWithSourceRow[]): SummaryChildRow[] {
	return rows.map((r) => ({
		parent: r.parent_key,
		child_key: r.key,
		child_id: r.id,
		child_value: r.value,
		child_modified_at: r.modified_at,
		tier: r.tier,
	}));
}

/**
 * Stage L2: Load graph-seeded entries, applying tier and exclusion filters.
 * Returns only `default` tier entries (plus orphaned detail entries).
 * Respects excludeKeys from L0+L1 and expands the exclusion set.
 */
export function loadGraphEntries(
	db: Database,
	excludeKeys: Set<string>,
	keywords: string[],
	maxSlots: number,
): StageResult {
	if (keywords.length === 0 || maxSlots <= 0) {
		return { entries: [], exclusionSet: new Set(excludeKeys) };
	}

	const graphResults = graphSeededRetrieval(
		db,
		keywords,
		maxSlots + excludeKeys.size,
		3,
		excludeKeys,
	);

	const entries: StageEntry[] = [];
	const newExclusion = new Set(excludeKeys);

	// Build a map of key -> source resolution info from a single query
	const sourceInfoMap = new Map<
		string,
		{ taskName: string | null; threadId: string | null; threadTitle: string | null }
	>();

	if (graphResults.length > 0) {
		const keys = graphResults.map((r) => r.key);
		const sourceInfoRows = listMemorySourceInfoByKeys(db, keys);

		for (const row of sourceInfoRows) {
			sourceInfoMap.set(row.key, {
				taskName: row.task_name,
				threadId: row.thread_id,
				threadTitle: row.thread_title,
			});
		}
	}

	for (const r of graphResults) {
		if (newExclusion.has(r.key)) continue;
		if (entries.length >= maxSlots) break;

		const tag = "[graph]";

		// Preserve the original tier (default or orphaned detail)
		const tier = r.tier ? (r.tier as MemoryTier) : "default";

		const sourceInfo = sourceInfoMap.get(r.key) || {
			taskName: null,
			threadId: null,
			threadTitle: null,
		};

		entries.push({
			key: r.key,
			value: r.value,
			source: r.source,
			modifiedAt: r.modifiedAt,
			tier,
			tag,
			taskName: sourceInfo.taskName,
			threadId: sourceInfo.threadId,
			threadTitle: sourceInfo.threadTitle,
		});
		newExclusion.add(r.key);
	}

	return { entries, exclusionSet: newExclusion };
}

/**
 * Stage L3: Load recency-based entries, applying same tier/exclusion filters as L2.
 * Returns entries ordered by recency, limited to maxSlots.
 * Respects excludeKeys from L0+L1+L2 and expands the exclusion set.
 */
export function loadRecencyEntries(
	db: Database,
	excludeKeys: Set<string>,
	baseline: string,
	maxSlots: number,
): StageResult {
	if (maxSlots <= 0) {
		return { entries: [], exclusionSet: new Set(excludeKeys) };
	}

	// Query recent entries, excluding pinned/summary/detail tiers
	// (same filter as L2 — orphaned details also pass through)
	// Include deleted entries (deleted=1) so they can be rendered with [forgotten] tag
	const rows = listRecencyMemoryWithSource(db, baseline, maxSlots + excludeKeys.size);

	const entries: StageEntry[] = [];
	const newExclusion = new Set(excludeKeys);

	for (const row of rows) {
		if (newExclusion.has(row.key)) continue;
		if (entries.length >= maxSlots) break;

		entries.push({
			key: row.key,
			value: row.value,
			source: row.source,
			modifiedAt: row.modified_at,
			tier: (row.tier || "default") as MemoryTier,
			tag: "[recency]",
			taskName: row.task_name,
			threadId: row.thread_id,
			threadTitle: row.thread_title,
			deleted: row.deleted,
		});
		newExclusion.add(row.key);
	}

	return { entries, exclusionSet: newExclusion };
}

/**
 * Retrieval stage for R-VC4: Discoverable Archive.
 * Enumerates every non-deleted detail-tier entry in last_accessed_at DESC order.
 * Independent of R-HM6's slot accounting and tag dispatch.
 *
 * The query is intentionally unbounded: R-VC15's three-tier compression (Phase 3)
 * bounds the rendered output, not the underlying retrieval.
 *
 * Verifies R-MV5 (delta reads must not update last_accessed_at) by being a pure SELECT.
 */
export function loadDetailEntries(db: Database): DetailRetrievalResult {
	const rows = listDetailMemoryAccessOrder(db);

	return {
		entries: rows.map((r) => ({
			id: r.id,
			key: r.key,
			last_accessed_at: r.last_accessed_at,
		})),
	};
}

/**
 * Default debounce window for `bumpRenderedDetailEntries`. The render
 * path runs on every cold assembly, so without a debounce each cold
 * pass would generate one change_log entry per loaded detail entry —
 * a few hundred sync rows per cold turn on busy threads. One hour
 * caps the rate to at most one bump per entry per hour.
 */
const RENDER_BUMP_DEBOUNCE_MS = 60 * 60 * 1000;

/**
 * Bump `last_accessed_at` to `nowMs` for each rendered detail entry
 * whose existing access timestamp is older than the debounce window.
 *
 * R-MV5 (no-bump on `query` / `memory --action search`) is preserved:
 * this fires from the render pipeline, not the agent's deliberate
 * read tools. Without it, Discoverable Archive sorts and displays
 * rendered detail entries by their last WRITE time rather than their
 * actual usage. Observed in production: an entry rendered on every
 * cold assembly for weeks still showed `(last accessed 26d ago)`
 * because nothing on the read path advanced the column.
 *
 * **Documented exception to the change-log outbox invariant
 * (CONTRIBUTING.md #1).** This helper writes `last_accessed_at`
 * via direct SQL — NOT via `updateRow` — because:
 *
 *  1. `last_accessed_at` is a per-host relevance hint, not a
 *     content field. It does not need LWW resolution across hosts:
 *     each host's render activity informs only that host's local
 *     sort order. There is no cross-host correctness invariant
 *     keyed on this column.
 *  2. Routing through `updateRow` advances `modified_at` along
 *     with `last_accessed_at` because LWW requires it. That cascades
 *     into stale-child detection (`buildStaleChildrenMap` compares
 *     child.modified_at vs parent summary.modified_at) and would
 *     misclassify every actively-rendered detail entry as stale —
 *     defeating the rendering invariant we're trying to fix.
 *  3. The change-log volume from per-cold-assembly bumps on busy
 *     threads (~200 entries × multiple cold passes) would also be
 *     wasteful sync traffic for a signal other hosts ignore.
 *
 * The narrow column allowed here is `last_accessed_at` only.
 * Failures are non-fatal: a missed bump is a hint, not a
 * correctness gate, and the render must not break the agent loop.
 *
 * **LWW overwrite is acceptable.** A remote `memorize` from another
 * host arrives via the change-log reducer and overwrites every
 * column in the row, including `last_accessed_at`. The local bump
 * we just performed gets clobbered by the remote write's timestamp.
 * This is fine: a remote write IS a genuine content mutation, and
 * resetting the access time to that write's `now` is semantically
 * correct ("the entry was last touched then"). The local-render
 * bumps and remote-write bumps are not in tension — they're two
 * legitimate sources of access-time updates.
 */
export function bumpRenderedDetailEntries(
	db: Database,
	entries: DetailEntry[],
	nowMs: number,
	debounceMs: number = RENDER_BUMP_DEBOUNCE_MS,
): void {
	const nowIso = new Date(nowMs).toISOString();
	const cutoff = new Date(nowMs - debounceMs).toISOString();
	const pk = getPkColumn("semantic_memory");
	// Constant SQL string per call: bun:sqlite caches the compiled statement by
	// SQL text internally, so routing each bump through the chokepoint does not
	// re-compile per iteration — the prepare-once perf intent is preserved while
	// keeping every outbox bypass funneled through the single sanctioned seam.
	const sql = `UPDATE semantic_memory SET last_accessed_at = ? WHERE ${pk} = ? AND deleted = 0`;
	const due = entries.filter(
		(entry) => entry.last_accessed_at === null || entry.last_accessed_at < cutoff,
	);
	if (due.length === 0) return;
	// One transaction (a savepoint when the caller already holds one) instead of
	// an autocommit per row: a first render can bump thousands of titles.
	// The outer try covers BEGIN / COMMIT / SAVEPOINT failures too, so a busy or
	// read-only DB can never abort context assembly over a relevance hint.
	try {
		db.transaction(() => {
			for (const entry of due) {
				try {
					dangerouslyExecuteRawWrite(db, {
						sql,
						params: [nowIso, entry.id],
						reason:
							"per-host relevance hint (semantic_memory.last_accessed_at); routing through the outbox would advance modified_at and cascade into stale-child detection — see JSDoc on bumpRenderedDetailEntries",
					});
				} catch {
					// Non-fatal — bumping is a relevance hint, not a correctness gate.
				}
			}
		})();
	} catch {
		// Non-fatal — a failed transaction boundary drops this render's bumps only.
	}
}

export const WORKING_KNOWLEDGE_HEADER =
	'<working-knowledge sources="Bodies of summary entries are accessed via memory search using terms from the entry key.">';
export const WORKING_KNOWLEDGE_FOOTER = "</working-knowledge>";
const SUMMARY_GLOSS_MAX = 200;

/**
 * Maximum number of summary entries rendered at full gloss in the stable
 * Working Knowledge section. The stable prefix rode EVERY `tier='summary'`
 * entry at full 200-char gloss, uncapped — the largest growable slab in the
 * cached system prefix (166 entries / ~8.3k tokens observed live on a single
 * node). Summaries beyond this cap are demoted to title-only lines (see
 * `capWorkingKnowledgeSummaries`) so the agent still sees every summary exists
 * and can query its body, while the cached prefix stays bounded as memory
 * accumulates over months.
 *
 * 50 keeps roughly the last week of operational summaries at full gloss on the
 * reference node. The cap is positional over the recency-ordered list that
 * `loadSummaryEntries` returns (modified_at DESC, key ASC), so it keeps the
 * freshest summaries, deterministically.
 */
export const WORKING_KNOWLEDGE_SUMMARY_CAP = 50;

/**
 * Sub-header introducing the demoted (title-only) summary overflow in the
 * stable Working Knowledge section. Distinct from WORKING_KNOWLEDGE_HEADER so
 * the agent can tell full-gloss bodies (above) from query-for-body titles
 * (below).
 */
export const WORKING_KNOWLEDGE_DEMOTED_HEADER = "<older-summaries>";

/**
 * Split a recency-ordered summary list into the `kept` prefix (rendered at full
 * gloss) and the `demoted` overflow (rendered title-only). Pure positional
 * split — no sorting, no I/O — so it is byte-stable across cold rebuilds and
 * safe on the R-VC25 stable channel. Generic over the entry shape so the stable
 * renderer and `selectRelevantMemory` split identically.
 */
export function capWorkingKnowledgeSummaries<T extends { key: string }>(
	summaries: ReadonlyArray<T>,
): { kept: T[]; demoted: T[] } {
	return {
		kept: summaries.slice(0, WORKING_KNOWLEDGE_SUMMARY_CAP),
		demoted: summaries.slice(WORKING_KNOWLEDGE_SUMMARY_CAP),
	};
}

/** Truncate a summary value to `SUMMARY_GLOSS_MAX` chars. */
export function truncateGlossForSummary(value: string): string {
	return truncateGloss(value, SUMMARY_GLOSS_MAX);
}
const STALE_CHILD_GLOSS_MAX = 200;

function truncateGloss(s: string, max: number): string {
	if (s.length <= max) return s;
	return `${safeSlice(s, 0, max)}...`;
}

/**
 * Render the capture-time calendar-date prefix (`YYYY-MM-DD`, UTC) for a
 * stored ISO timestamp. Used on the STABLE Working Knowledge path (#71) to
 * surface when each pinned / summary body was last captured, alongside the
 * body itself.
 *
 * Wall-clock purity (R-VC25): this is a pure function of its argument — no
 * `Date.now()`, no `Date.parse`, no relative offsets. It slices the calendar
 * prefix directly off the stored UTC ISO string, so the rendered bytes change
 * only when the source column (`semantic_memory.modified_at`) advances, which
 * happens exactly on a real body rewrite. Stored timestamps are always written
 * UTC-ISO via the outbox helpers; malformed/empty input renders the literal
 * `unknown` so the line shape stays uniform.
 */
export function formatCalendarDate(iso: string | null | undefined): string {
	if (!iso || iso.length < 10) return "unknown";
	const datePart = iso.slice(0, 10);
	return /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart : "unknown";
}

/**
 * Header line emitted on the varying side when there are any updates to
 * report (deltas, stale children). Distinct from WORKING_KNOWLEDGE_HEADER so
 * the agent can visually pair updates with the stable bodies above without
 * re-parsing the section title.
 */
const WORKING_KNOWLEDGE_UPDATES_HEADER = "<working-knowledge-updates>";

/** Closing tag paired with WORKING_KNOWLEDGE_UPDATES_HEADER. */
const WORKING_KNOWLEDGE_UPDATES_FOOTER = "</working-knowledge-updates>";

/**
 * The varying-side `<working-knowledge-updates>` block: per-key delta markers
 * (R-VC11) and stale-child references (R-VC10). The stable bodies render via
 * `renderWorkingKnowledge` in `stable-prefix/compose.ts`. Empty when there are
 * no deltas and no stale children.
 */
export function renderWorkingKnowledgeUpdates(input: WorkingKnowledgeInput): string[] {
	const varyingLines: string[] = [];

	// Collect all per-key annotations (deltas + stale children) on the varying side.
	const pinnedDeltas = input.pinned.filter((e) => input.deltaKeys.has(e.key));
	// R-VC11(a): summary delta — keyed reference (body lives in stable). Only
	// genuine "[summary]" entries qualify. "[stale-detail]" children ALSO ride
	// `input.summaries` (so their body renders on the stable Working Knowledge
	// channel, identical on every surface), but their varying-side representation
	// is the "[stale child of …]" sub-bullet below — gated by
	// `staleChildrenBySummary`, which is empty on the active surface (#69). Without
	// this tag guard, a recently-modified stale-detail child whose `modified_at`
	// is past the delta baseline leaks a bare `- <key> [changed since last turn]`
	// line onto the active varying tail — the exact active-context crowding #69
	// removes, and a timing-dependent one (it only fired once the baseline aged
	// past the child's `modified_at`).
	const summaryDeltas = input.summaries.filter(
		(s) => s.tag === "[summary]" && input.deltaKeys.has(s.key),
	);
	let hasStaleChildren = false;
	for (const summary of input.summaries) {
		const children = input.staleChildrenBySummary.get(summary.key);
		if (children && children.length > 0) {
			hasStaleChildren = true;
			break;
		}
	}

	if (pinnedDeltas.length > 0 || summaryDeltas.length > 0 || hasStaleChildren) {
		varyingLines.push(WORKING_KNOWLEDGE_UPDATES_HEADER);

		// R-VC11(b): pinned delta — keyed reference (body lives in stable).
		for (const entry of pinnedDeltas) {
			varyingLines.push(`<memory key="${escapeXmlAttr(entry.key)}" tier="pinned" changed="true"/>`);
		}

		// R-VC11(a): summary delta — keyed reference (body lives in stable).
		for (const summary of summaryDeltas) {
			varyingLines.push(
				`<memory key="${escapeXmlAttr(summary.key)}" tier="summary" changed="true"/>`,
			);
		}

		// R-VC10/R-VC11(c): stale children referenced under their parent. The
		// child gloss travels with the marker because the staleness signal is
		// what makes it relevant — it would not appear otherwise. When the child
		// is also a delta, both signals ride the same element (`stale` +
		// `changed` attributes), preserving the R-VC11(c) composition.
		for (const summary of input.summaries) {
			const staleChildren = input.staleChildrenBySummary.get(summary.key) ?? [];
			for (const child of staleChildren) {
				const childGloss = truncateGloss(child.value, STALE_CHILD_GLOSS_MAX);
				varyingLines.push(
					`<memory key="${escapeXmlAttr(child.key)}" parent="${escapeXmlAttr(summary.key)}" stale="true" changed="${input.deltaKeys.has(child.key)}">${escapeXmlAttr(childGloss)}</memory>`,
				);
			}
		}

		varyingLines.push(WORKING_KNOWLEDGE_UPDATES_FOOTER);
	}

	return varyingLines;
}

/**
 * Live State data type for applied advisories (R-VC12).
 * Advisories where status = 'applied' within the prior 24 hours.
 */
export interface LiveStateAdvisory {
	advisoryId: string;
	title: string;
	/** ISO-8601 timestamp of the apply-status transition. */
	appliedAt: string;
}

/**
 * Loads applied advisories within the 24-hour window for Live State rendering (R-VC12).
 *
 * This query is distinct from the advisory feedback-loop in context-assembly.ts:362–:389,
 * which serves operator-feedback notifications. Here, we surface all applied advisories
 * (not authored-site-gated) and do not de-dupe by title (each application is independently
 * relevant as a pointer).
 *
 * CONTRIBUTING.md gotcha: never use SQLite datetime('now', '-N hours') against ISO-8601;
 * compute the cutoff in JS and pass as a parameter.
 */
export function loadAppliedAdvisoriesForLiveState(
	db: Database,
	nowMs: number,
): LiveStateAdvisory[] {
	const cutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
	const rows = listAppliedAdvisoriesResolvedSince(db, cutoff);
	return rows.map((r) => ({ advisoryId: r.id, title: r.title, appliedAt: r.resolved_at }));
}

/**
 * Loads file modification notices for Live State rendering (R-VC13, R-E20).
 * Queries _internal.file_thread.* entries and returns structured file entries
 * pointing to the last thread that modified each file, capped at 10 total.
 *
 * Non-fatal: query errors are swallowed; empty array returned on failure.
 */
export function loadFileModificationsForLiveState(
	db: Database,
	currentThreadId: string,
	localSiteId?: string,
	localHostName?: string,
	userId?: string,
): LiveStateFileEntry[] {
	try {
		const FILE_NOTIF_CAP = 10;
		// One JOIN: the file_thread entry's VALUE is the modifying thread id, so
		// resolve its title + host_origin and map host_origin → host_name via the
		// same LEFT JOIN the [thread] line uses (R-VC28). Sort local-host edits
		// ahead of remote ones so a remote modification doesn't crowd out a local
		// one under the cap and doesn't read as equally local-relevant.
		//
		// host_origin is mixed across rows (a site_id, a host_name, or
		// "localhost:port"), so "local" must match against BOTH this host's
		// site_id AND its host_name. Bind "" when either is absent (a real
		// host_origin never equals "") so the SQL CASE and the JS isLocal below
		// agree and undefined never reaches the binder.
		const localSite = localSiteId ?? "";
		const localHost = localHostName ?? "";
		const rows = listFileModificationNotices(db, {
			currentThreadId,
			localSite,
			localHost,
			limit: FILE_NOTIF_CAP,
		});
		const reader = threadReader(db, currentThreadId, userId);

		return rows.map((r): LiveStateFileEntry => {
			const rawPath = r.key.replace("_internal.file_thread.", "");
			const isLocal =
				r.host_origin != null && (r.host_origin === localSiteId || r.host_origin === localHostName);
			// host_origin is NOT NULL on threads, so null means no such thread.
			const agent = r.host_origin !== null ? describeListedThreadAgent(db, r, reader) : undefined;
			return {
				// Normalize the displayed path so legacy mangled keys (/C:\…) render
				// canonically even though the stored key isn't rewritten.
				path: normalizeFilePathForKey(rawPath),
				threadId: r.thread_id,
				threadTitle: r.thread_title || r.thread_id,
				...(agent ? { agent } : {}),
				host: r.host_name ?? r.host_origin ?? null,
				isLocal,
			};
		});
	} catch (error) {
		// Non-fatal: file thread notification query failed. Log for visibility.
		console.warn("loadFileModificationsForLiveState query failed:", error);
		return [];
	}
}

/**
 * Live State data type for task digest entries (R-VC5, R-MV6/R-MV7/R-MV8/R-MV9).
 * Represents a task run from the volatile digest.
 */
export interface LiveStateTaskEntry {
	taskId: string;
	taskType: string;
	runCount: number;
	lastRunAt: string;
	status: string;
}

/**
 * Live State data type for file modification notices (R-VC13, R-E20).
 * Represents a file modified from a sibling thread.
 */
export interface LiveStateFileEntry {
	path: string;
	threadId: string;
	threadTitle: string;
	/** Which agent ran that thread, from the reader's side; absent when unknown. */
	agent?: string;
	/**
	 * Resolved `host_name` of the thread that last modified the file (R-VC28),
	 * or null when the modifying thread's `host_origin` can't be resolved.
	 */
	host: string | null;
	/** True when the modifying thread ran on this host (local edit). */
	isLocal: boolean;
}

/** Untriaged friction summary for the Live State `<friction>` line (#343). */
export interface LiveStateFriction {
	count: number;
	top: string[];
}

/** How many friction signatures the Live State line names. */
const FRICTION_TOP_SIGNATURES = 3;

/**
 * Loads untriaged friction for Live State rendering (#343). DB-only, with no
 * clock, so assembly stays pure (invariant #24). Returns null when no friction
 * advisory is `proposed`.
 */
export function loadFrictionForLiveState(db: Database): LiveStateFriction | null {
	const friction = listProposedFrictionSignatures(db, FRICTION_TOP_SIGNATURES);
	return friction.count > 0 ? friction : null;
}

/**
 * Input to renderLiveState — composed from four subsystems by Phase 5 wiring.
 * Each field is pre-loaded by the caller; the renderer is a pure function.
 */
export interface LiveStateInput {
	/** Structured per-thread rows from buildCrossThreadDigest.entries */
	crossThreadEntries: CrossThreadDigestEntry[];
	/** Task digest rows from buildVolatileEnrichment */
	taskEntries: LiveStateTaskEntry[];
	/** File modification notices from context-assembly.ts */
	fileEntries: LiveStateFileEntry[];
	/** Applied advisories from loadAppliedAdvisoriesForLiveState */
	advisories: LiveStateAdvisory[];
	/**
	 * Untriaged friction (#343) from loadFrictionForLiveState: the count of
	 * `proposed` friction advisories and the newest signatures. Omitted from the
	 * output when absent or zero.
	 */
	friction?: LiveStateFriction | null;
	/** From computeSynthesisBacklogCount. Null when Tier 3 inactive or Uncategorized ≤ 50. */
	synthesisBacklogCount: number | null;
	/** True when budget pressure is active (R-VC14). */
	budgetPressure: boolean;
	/** Wall-clock anchor for relative-time formatting. Pass Date.now() at assembly time. */
	nowMs: number;
	/**
	 * Current host's `host_name`, used to compute the `local` attribute on
	 * `<thread>`/`<session>`/`<file>` elements (locality = "this pointer's
	 * activity is happening on the host assembling the context"). Optional:
	 * when absent (some test harnesses, pre-host-registration boot) every
	 * `local` resolves false, which is the correct conservative default.
	 */
	currentHost?: string;
	/**
	 * Live satellites (#547) serving the current thread: every `boundless`
	 * client a `target`-qualified client tool can run on. Rendered first so the
	 * fixed tool schemas never have to change as satellites come and go.
	 */
	satellites?: LiveStateSatellite[];
}

/** One `name@host` satellite on the current thread (#547). */
export interface LiveStateSatellite {
	ref: string;
	hostName: string;
	cwd?: string;
	os?: string;
	shell?: string;
	live: boolean;
}

const LIVE_STATE_FOOTER =
	"Current-thread event payloads live in your tool_results below; sibling-thread content via query against threads.summary; task results via query against tasks.result.";
const BUDGET_PRESSURE_SUBSYSTEM_CAP = 3;

/**
 * Meta-note carried on both `<volatile-context>` halves. Tells the model the
 * wrapped content is internal operational state — present so the agent can act
 * coherently, NOT something to surface to the user unprompted — and that when a
 * detail IS relevant, the wrapped pointers are a starting point to confirm
 * against the canonical source, not ground truth to quote verbatim.
 */
const VOLATILE_CONTEXT_NOTE =
	"Internal operational state, refreshed each turn. Don't mention or quote this to the user unless it's directly relevant to their request; when it is, treat these as pointers and confirm against the canonical source (query the DB, read the file) before relying on them.";

/**
 * Wraps one half of the volatile context in its `<volatile-context>` envelope.
 *
 * Applied at the channel boundary (context-assembly: the `systemParts` push for
 * `half="stable"`, the `developer` tail message for `half="varying"`), NOT
 * inside the renderers. Two reasons: (1) the stable inner bytes ride the
 * per-process subsection cache and the R-VC25 parity/drift checks — keeping the
 * envelope outside the cached unit leaves those byte-comparisons untouched
 * while the constant wrapper stays prefix-stable, so the prompt cache still
 * hits; (2) the two halves live in different channels with ~history between
 * them, so they can't share one element instance — each is a well-formed
 * fragment carrying the same root tag + note. `body` is the already-joined
 * inner content; the caller guards against empty bodies.
 */
export function wrapVolatileContext(half: "stable" | "varying", body: string): string {
	return `<volatile-context half="${half}" note="${escapeXmlAttr(VOLATILE_CONTEXT_NOTE)}">\n${body}\n</volatile-context>`;
}

/**
 * Renders the Live State section — the third top-level section.
 * Composes four subsystems (cross-thread, task, file, advisory) in fixed order,
 * each with an explicit source label, plus the conditional synthesis-backlog line.
 *
 * R-VC2: Produces header with exact em-dash character (U+2014).
 * R-VC5: Each entry renders with explicit source label naming the kind of pointer.
 * R-VC6: Produces exact footer text.
 * R-VC7: Cross-thread digest renders title, message count, last-updated timestamp.
 * R-VC12: Applied advisories render with relative time.
 * R-VC13: File modification notices render with em-dash separator (U+2014).
 * R-VC14: Under budget pressure, each subsystem is capped to most-recent-3.
 * R-VC15: synthesis-backlog line rendered conditionally, not affected by budget cap.
 * R-VC22: Header uses ## (top-level, uniform across sections).
 */
export function renderLiveState(input: LiveStateInput): RenderedSection {
	const cap = (arr: unknown[]) =>
		input.budgetPressure ? arr.slice(0, BUDGET_PRESSURE_SUBSYSTEM_CAP) : arr;

	const host = input.currentHost;
	const lines: string[] = [];
	// `<live-state>` replaces the old `## Live State` markdown header + footer.
	// The footer's canonical-source routing guidance survives as the `sources`
	// attribute. Element name carries the R-VC26 source label (thread / task /
	// file / advisory / synthesis-backlog) structurally — one label per row,
	// totality preserved. R-VC5 fixed ordering preserved: thread → task → file
	// → advisory → synthesis-backlog.
	lines.push(`<live-state sources="${escapeXmlAttr(LIVE_STATE_FOOTER)}">`);

	// #547: the current thread's satellites — the `target` values its
	// `boundless_*` tools accept. Never capped: an omitted satellite is one the
	// model cannot address.
	for (const s of input.satellites ?? []) {
		const attrs = [
			`satellite="${escapeXmlAttr(s.ref)}"`,
			`host="${escapeXmlAttr(s.hostName)}"`,
			...(s.cwd ? [`cwd="${escapeXmlAttr(s.cwd)}"`] : []),
			...(s.os ? [`os="${escapeXmlAttr(s.os)}"`] : []),
			...(s.shell ? [`shell="${escapeXmlAttr(s.shell)}"`] : []),
			`live="${s.live}"`,
		];
		lines.push(`<session ${attrs.join(" ")}/>`);
	}

	// §5.3 step 1 — cross-thread entries (R-VC7). `local` = a live client
	// session for this thread sits on the host assembling the context.
	for (const e of cap(input.crossThreadEntries) as CrossThreadDigestEntry[]) {
		const sessions = e.sessions ?? [];
		const threadLocal = host !== undefined && sessions.some((s) => s.live && s.hostName === host);
		const open =
			`<thread id="${escapeXmlAttr(e.threadId)}" title="${escapeXmlAttr(toOneLine(e.title))}"` +
			`${e.agent ? ` agent="${escapeXmlAttr(e.agent)}"` : ""} messages="${e.messageCount}"` +
			` updated="${escapeXmlAttr(e.lastUpdatedAt)}" local="${threadLocal}"`;
		if (sessions.length === 0) {
			lines.push(`${open}/>`);
			continue;
		}
		lines.push(`${open}>`);
		for (const s of sessions) {
			lines.push(`<session host="${escapeXmlAttr(s.hostName)}" live="${s.live}"/>`);
		}
		lines.push("</thread>");
	}

	// §5.3 step 2 — task digest entries (R-MV6/R-MV7/R-MV8/R-MV9).
	for (const t of cap(input.taskEntries) as LiveStateTaskEntry[]) {
		lines.push(
			`<task id="${escapeXmlAttr(t.taskId)}" type="${escapeXmlAttr(t.taskType)}"` +
				` runs="${t.runCount}" last-run="${escapeXmlAttr(t.lastRunAt)}"` +
				` status="${escapeXmlAttr(t.status)}"/>`,
		);
	}

	// §5.3 step 3 — file modification notices (R-VC13, R-E20, R-VC28). `local`
	// = the file's owning host is the one assembling the context (f.isLocal,
	// precomputed upstream). `host` attribute omitted when unresolvable.
	for (const f of cap(input.fileEntries) as LiveStateFileEntry[]) {
		const hostAttr = f.host ? ` host="${escapeXmlAttr(f.host)}"` : "";
		const agentAttr = f.agent ? ` agent="${escapeXmlAttr(f.agent)}"` : "";
		lines.push(
			`<file path="${escapeXmlAttr(f.path)}" thread="${escapeXmlAttr(toOneLine(f.threadTitle))}"` +
				`${agentAttr}${hostAttr} local="${f.isLocal}"/>`,
		);
	}

	// §5.3 step 4 — applied advisories (R-VC12).
	for (const a of cap(input.advisories) as LiveStateAdvisory[]) {
		lines.push(
			`<advisory id="${escapeXmlAttr(a.advisoryId)}" title="${escapeXmlAttr(a.title)}` +
				`" applied="${escapeXmlAttr(relativeTimeAt(a.appliedAt, input.nowMs))}"/>`,
		);
	}

	// #343 — untriaged friction: one line with the count and the newest
	// signatures, only while any friction advisory is `proposed`. Not
	// budget-capped (the loader already caps the signatures).
	if (input.friction && input.friction.count > 0) {
		const top = input.friction.top.map((t) =>
			t.startsWith("friction: ") ? t.slice("friction: ".length) : t,
		);
		lines.push(
			`<friction untriaged="${input.friction.count}" top="${escapeXmlAttr(top.join(" | "))}"/>`,
		);
	}

	// §5.3 trailing rule — synthesis-backlog line (R-VC15). Not budget-capped.
	if (input.synthesisBacklogCount !== null) {
		lines.push(`<synthesis-backlog count="${input.synthesisBacklogCount}"/>`);
	}

	lines.push("</live-state>");

	return { lines };
}

/**
 * System prompt for the rolling thread summary. With an assistant turn in the
 * summarized slice the summary is written in first person; without one, it
 * is a factual record that attributes no reasoning or decisions to the
 * assistant.
 */
export function buildSummarizationSystemPrompt(
	sliceHasAssistantTurn: boolean,
	userClause: string,
): string {
	const base =
		"You are maintaining a running summary of a conversation thread. Your summary serves as an orientation anchor — it will be shown alongside recent messages to help you understand the broader context of the conversation. You can always query the message database for specific details, so your job is to capture the WHY and WHERE-ARE-WE, not the exact WHAT.";
	const voice = sliceHasAssistantTurn
		? " Write in first person ('I investigated...', 'We decided...')."
		: " These messages contain no assistant turn: no reasoning, decision, or response was produced. Summarize factually what was requested and what the tool calls returned. Do not write in first person and do not attribute recognition, reasoning, intentions, or decisions to the assistant.";
	return `${base}${voice}${userClause} Refer to the user by name when possible, never as "you": you will read it later, here and from your other threads, so "you" would mean yourself.`;
}

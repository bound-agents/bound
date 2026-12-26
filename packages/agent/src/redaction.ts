import type { Database } from "bun:sqlite";
import {
	findFileIdContentDeletedByPath,
	findFirstMessageIdByThreadAndRole,
	findFirstRedactedMessageCreatedAt,
	findMessageById,
	findThreadById,
	isStoredSummaryUsable,
	listMissingDeferredIndexes,
	listThreadFactsWrittenSince,
	listThreadIdsWithRedactions,
	REDACTED_CONTENT,
	readSummaryInput,
	updateRow,
	withTx,
} from "@bound/core";
import type { Message, Result, Thread } from "@bound/shared";
import { createLogger, offloadToolResultPath, parseOffloadPointer } from "@bound/shared";
import { cascadeDeleteEdges } from "./graph-queries";

const logger = createLogger("@bound/agent", "redaction");

export interface RedactionResult {
	messagesRedacted: number;
	memoriesAffected: number;
	edgesAffected?: number;
}

/** Every write here must beat the stored version on peers, or the old text stays there. */
const SUPERSEDE = { supersede: true };

type RedactableMessage = Pick<Message, "id" | "role" | "content" | "tool_name">;

/**
 * Overwrite a message and the file its result was offloaded to, if any. A file
 * another user owns is not this thread's to erase (#865).
 */
function eraseMessage(
	db: Database,
	threadId: string,
	threadOwner: string | null,
	message: RedactableMessage,
	siteId: string,
): void {
	if (message.role === "tool_result" && message.tool_name) {
		// Only the path this very call was saved under: the pointer is tool text.
		const path = offloadToolResultPath(threadId, message.tool_name);
		const file =
			parseOffloadPointer(message.content)?.filePath === path
				? findFileIdContentDeletedByPath(db, path)
				: null;
		if (file && (file.created_by === null || file.created_by === threadOwner)) {
			updateRow(
				db,
				"files",
				file.id,
				{ content: REDACTED_CONTENT, size_bytes: REDACTED_CONTENT.length, deleted: 1 },
				siteId,
				SUPERSEDE,
			);
		}
	}
	updateRow(db, "messages", message.id, { content: REDACTED_CONTENT }, siteId, SUPERSEDE);
}

type ErasableMemory = { id: string; key: string; agent_id: string | null; deleted: number | null };

/**
 * Tombstone a memory without leaving its text in the tombstone. Returns edges
 * removed. A memory forgotten earlier lost its edges then; any under its key now
 * belong to a live memory that reuses the key.
 */
function eraseMemory(db: Database, memory: ErasableMemory, siteId: string): number {
	updateRow(
		db,
		"semantic_memory",
		memory.id,
		{ value: REDACTED_CONTENT, deleted: 1 },
		siteId,
		SUPERSEDE,
	);
	if (memory.deleted === 1) return 0;
	return cascadeDeleteEdges(db, memory.key, siteId, memory.agent_id);
}

function clearThreadText(
	db: Database,
	threadId: string,
	clear: { summary: boolean; title: boolean },
	siteId: string,
): void {
	if (!clear.summary && !clear.title) return;
	updateRow(
		db,
		"threads",
		threadId,
		{
			...(clear.summary && {
				summary: null,
				summary_through: null,
				summary_model_id: null,
				summary_coverage: null,
			}),
			...(clear.title && { title: null }),
		},
		siteId,
		SUPERSEDE,
	);
}

/**
 * Erase the seed facts a message created at `since` may have fed. They have a
 * fixed key and are written only from the thread's summary, so one written
 * earlier cannot contain it. Other memories do not record which message they
 * came from and are left alone.
 */
function eraseFactsSince(db: Database, threadId: string, since: string, siteId: string): void {
	for (const fact of listThreadFactsWrittenSince(db, threadId, since))
		eraseMemory(db, fact, siteId);
}

/** The messages `generateThreadTitle` reads. */
function titleInputIds(db: Database, threadId: string): Array<string | null> {
	return [
		findFirstMessageIdByThreadAndRole(db, threadId, "user"),
		findFirstMessageIdByThreadAndRole(db, threadId, "assistant"),
	];
}

/** The data is committed before listeners run, so a failing one is not a failed redaction. */
const AFTER_COMMIT = {
	onListenerError: (error: unknown) =>
		logger.warn("A change listener failed after a redaction was stored", {
			error: error instanceof Error ? error.message : String(error),
		}),
};

function attempt<T>(db: Database, run: () => T): Result<T, Error> {
	try {
		return { ok: true, value: withTx(db, run, AFTER_COMMIT) };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error : new Error("Unknown error") };
	}
}

/** Redact one message and the text Bound derived from it (#909), or change nothing. */
export function redactMessage(
	db: Database,
	messageId: string,
	siteId: string,
): Result<void, Error> {
	return attempt(db, () => {
		const message = findMessageById(db, messageId);
		if (!message) throw new Error("Message not found");
		const threadId = message.thread_id;
		// Follow up on earlier redactions first: what is cleared below would hide them.
		clearStaleSummary(db, threadId, siteId);
		const thread = findThreadById(db, threadId);
		eraseMessage(db, threadId, thread?.user_id ?? null, message, siteId);
		if (!thread) return;
		const { through } = readSummaryInput(thread);
		clearThreadText(
			db,
			threadId,
			{
				summary: through !== null && message.created_at <= through,
				title: thread.title !== null && titleInputIds(db, threadId).includes(messageId),
			},
			siteId,
		);
		eraseFactsSince(db, threadId, message.created_at, siteId);
	});
}

/** Redact a whole thread and the text Bound derived from it (#909), or change nothing. */
export function redactThread(
	db: Database,
	threadId: string,
	siteId: string,
): Result<RedactionResult, Error> {
	return attempt(db, () => {
		const messages = db
			.prepare("SELECT id, role, content, tool_name FROM messages WHERE thread_id = ?")
			.all(threadId) as RedactableMessage[];
		const thread = findThreadById(db, threadId);
		for (const message of messages)
			eraseMessage(db, threadId, thread?.user_id ?? null, message, siteId);

		if (thread) clearThreadText(db, threadId, { summary: true, title: true }, siteId);

		// Forgetting a memory keeps its text in the row, so forgotten ones count too.
		const memories = db
			.prepare(
				"SELECT id, key, agent_id, deleted FROM semantic_memory WHERE source = ? AND (deleted = 0 OR value != ?)",
			)
			.all(threadId, REDACTED_CONTENT) as ErasableMemory[];
		let edgesAffected = 0;
		for (const memory of memories) edgesAffected += eraseMemory(db, memory, siteId);

		return {
			messagesRedacted: messages.length,
			memoriesAffected: memories.length,
			edgesAffected,
		};
	});
}

/**
 * Clear a stored summary that covers a message redacted after it was written, or
 * the mark sync leaves when it drops one (#914). The same writer may have stored
 * facts and a title from the old text, so those go too. A mark can arrive before
 * its redaction; it then stays until that does.
 */
export function clearStaleSummary(db: Database, threadId: string, siteId: string): boolean {
	const thread: Thread | null = findThreadById(db, threadId);
	if (!thread || isStoredSummaryUsable(db, thread)) return false;
	withTx(
		db,
		() => {
			const titleFromRedacted = titleInputIds(db, threadId).some(
				(id) => id !== null && findMessageById(db, id)?.content === REDACTED_CONTENT,
			);
			clearThreadText(
				db,
				threadId,
				{ summary: true, title: thread.title !== null && titleFromRedacted },
				siteId,
			);
			const since = findFirstRedactedMessageCreatedAt(db, threadId);
			if (since !== null) eraseFactsSince(db, threadId, since, siteId);
		},
		AFTER_COMMIT,
	);
	return true;
}

/** Heartbeat pass over every thread with a redaction; waits for the index that keeps it cheap. */
export function clearStaleSummaries(db: Database, siteId: string): { cleared: number } {
	if (listMissingDeferredIndexes(db).includes("idx_messages_redacted")) return { cleared: 0 };
	let cleared = 0;
	for (const threadId of listThreadIdsWithRedactions(db)) {
		if (clearStaleSummary(db, threadId, siteId)) cleared++;
	}
	return { cleared };
}

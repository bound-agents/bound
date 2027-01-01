import type { Database } from "bun:sqlite";
import {
	BACKGROUND_RESULT_EVENT,
	drainExternalWakeErasuresAfterCommit,
	type ErasedSources,
	emitDurableWorkWritten,
	eraseExternalWakes,
	eraseQueuedText,
	findFileIdContentDeletedByPath,
	findFirstMessageIdByThreadAndRole,
	findMessageById,
	findThreadById,
	isStoredSummaryUsable,
	listMissingDeferredIndexes,
	listThreadFacts,
	listThreadIdsWithRedactions,
	type QueuedText,
	REDACTED_CONTENT,
	readMessageMetadata,
	readSummaryInput,
	updateRow,
	withTx,
} from "@bound/core";
import type { Message, Result, Thread } from "@bound/shared";
import {
	createLogger,
	offloadToolResultPath,
	parseOffloadPointer,
	repeatedSourceKey,
} from "@bound/shared";
import { cascadeDeleteEdges } from "./graph-queries";
import { notificationMessageId } from "./notification-injection";

const logger = createLogger("@bound/agent", "redaction");

/**
 * Route-host refusals (R-ET113) written inside a redaction's transaction, per
 * database; they are announced by {@link finishLocalErasure} after the commit. A
 * reply whose row a rollback removed is never announced.
 */
const pendingReplies = new WeakMap<Database, Array<{ id: string; target_site_id: string }>>();

function repliesFor(db: Database): Array<{ id: string; target_site_id: string }> {
	let list = pendingReplies.get(db);
	if (!list) {
		list = [];
		pendingReplies.set(db, list);
	}
	return list;
}

function eraseWakes(db: Database, sources: ErasedSources, siteId: string): void {
	eraseExternalWakes(db, sources, { siteId, replies: repliesFor(db) });
}

/**
 * After a local erasure commits: announce its refusals, then drain the erasure
 * records its writes left (an acknowledged wake is settled from them). Does
 * nothing inside an open transaction; the caller runs it after its own commit.
 * Neither step can make the erasure fail or look failed: errors are logged and
 * the records wait for the next drain.
 */
export function finishLocalErasure(db: Database, siteId: string): void {
	if (db.inTransaction) return;
	const held = pendingReplies.get(db)?.splice(0) ?? [];
	const exists = db.query<{ n: number }, [string]>(
		"SELECT COUNT(*) AS n FROM durable_work WHERE id = ?",
	);
	const replies = held.filter((reply) => (exists.get(reply.id)?.n ?? 0) > 0);
	try {
		emitDurableWorkWritten(replies);
	} catch (error) {
		logger.warn("Announcing an external wake refusal failed after a redaction", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	drainExternalWakeErasuresAfterCommit(db, siteId, logger);
}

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
	// #1099: the placeholder text goes too, so no later projection can show either copy.
	const metadata = readMessageMetadata(db, message.id);
	if (metadata && "background_placeholder" in metadata) {
		const { background_placeholder: _dropped, ...kept } = metadata;
		updateRow(
			db,
			"messages",
			message.id,
			{ content: REDACTED_CONTENT, metadata: JSON.stringify(kept) },
			siteId,
			SUPERSEDE,
		);
		return;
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
	// R-ET113: a queued external wake that repeats this memory goes too.
	eraseWakes(db, { keys: [repeatedSourceKey("memory", memory.id)] }, siteId);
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
	// R-ET113: a queued external wake that repeats this summary or title goes too.
	eraseWakes(db, { keys: [repeatedSourceKey("thread", threadId)] }, siteId);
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
 * Erase all of a thread's seed facts. A fact does not record which messages it came
 * from, and its time cannot tell: it is stamped by the clock of the host that wrote
 * it, while a message can be dated ahead of that clock (#917). Facts are written
 * again with the next summary. Other memories may not come from the thread's
 * messages at all and are left alone.
 */
function eraseThreadFacts(db: Database, threadId: string, siteId: string): void {
	for (const fact of listThreadFacts(db, threadId)) eraseMemory(db, fact, siteId);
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

function attempt<T>(db: Database, siteId: string, run: () => T): Result<T, Error> {
	try {
		const value = withTx(db, run, AFTER_COMMIT);
		finishLocalErasure(db, siteId);
		return { ok: true, value };
	} catch (error) {
		if (!db.inTransaction) pendingReplies.delete(db);
		return { ok: false, error: error instanceof Error ? error : new Error("Unknown error") };
	}
}

/** Text queued for this thread, sent from it, or reported by it to the thread that started it. */
function isThreadsQueuedText(threadId: string): (queued: QueuedText) => boolean {
	return ({ threadId: target, notification }) =>
		target === threadId ||
		notification?.source_thread === threadId ||
		notification?.aux_thread === threadId;
}

type StoredBlock = {
	type?: string;
	text?: unknown;
	id?: unknown;
	name?: unknown;
	input?: Record<string, unknown>;
};

function parseJson(json: string | null | undefined): unknown {
	try {
		return json ? JSON.parse(json) : null;
	} catch {
		return null;
	}
}

const trimmed = (value: unknown): string | null =>
	typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * Queued text that provably repeats `message` (#958). A row matches when
 * - the message was delivered from it, or from a copy with the same notification id;
 * - the message is the stored result of the background work whose report it holds;
 * - the message is that aux agent's own report, word for word;
 * - the message called `notify` with that text for that thread, or made that client call.
 *
 * Anything else, such as a note that quotes or paraphrases the message, records no
 * link to it and is kept.
 */
function isQueuedFrom(db: Database, message: Message): (queued: QueuedText) => boolean {
	const metadata = (parseJson(message.metadata) ?? {}) as {
		introspect_id?: unknown;
		aux_thread?: unknown;
		background_tool?: { execution_id?: unknown };
	};
	const content = parseJson(message.content);
	const blocks = (Array.isArray(content) ? content : []) as StoredBlock[];
	const calls =
		message.role === "tool_call" ? blocks.filter((block) => block?.type === "tool_use") : [];
	const reports =
		message.role === "assistant"
			? [
					trimmed(message.content),
					trimmed(blocks.map((b) => (b?.type === "text" ? b.text : "")).join("")),
				]
			: [];

	const deliveredFrom = ({ workId, threadId, notification }: QueuedText): boolean =>
		threadId === message.thread_id &&
		notification !== undefined &&
		(notificationMessageId(workId) === message.id ||
			(typeof metadata.introspect_id === "string" &&
				notification.correlation_id === metadata.introspect_id));
	// A relayed notification is stored twice under one id: as it travelled, and as queued.
	const deliveredIds = new Set<unknown>();
	if (message.role === "developer")
		eraseQueuedText(db, message.thread_id, (queued) => {
			if (deliveredFrom(queued) && typeof queued.notification?.notification_id === "string")
				deliveredIds.add(queued.notification.notification_id);
			return false;
		});

	return (queued) => {
		const { threadId, notification, clientCall, external } = queued;
		// An external wake names the stored messages it holds (R-ET79, R-ET113).
		if (external) return threadId === message.thread_id && external.messageIds.includes(message.id);
		if (clientCall) {
			const { callId, toolName, originCallId } = clientCall;
			return (
				threadId === message.thread_id &&
				calls.some(
					(call) =>
						(call.id === callId && call.name === toolName) ||
						// Background, copy and Yard calls run under an id of their own.
						(typeof originCallId === "string" &&
							call.id === originCallId &&
							(call.name === toolName || call.name === "yard")),
				)
			);
		}
		if (!notification) return false;
		if (message.role === "developer")
			return (
				deliveredFrom(queued) ||
				(threadId === message.thread_id && deliveredIds.has(notification.notification_id))
			);
		const text = trimmed(notification.content);
		if (notification.type === BACKGROUND_RESULT_EVENT) {
			const { aux_thread: aux, execution_id: execution } = notification;
			if (message.role === "tool_result")
				return (
					threadId === message.thread_id &&
					((typeof aux === "string" && aux === metadata.aux_thread) ||
						(typeof execution === "string" && execution === metadata.background_tool?.execution_id))
				);
			return aux === message.thread_id && text !== null && reports.includes(text);
		}
		return (
			notification.source_thread === message.thread_id &&
			text !== null &&
			calls.some(
				(call) =>
					call.name === "notify" &&
					call.input?.thread_id === threadId &&
					trimmed(call.input.message) === text,
			)
		);
	};
}

/** Redact one message and the text Bound derived from it (#909), or change nothing. */
export function redactMessage(
	db: Database,
	messageId: string,
	siteId: string,
): Result<void, Error> {
	return attempt(db, siteId, () => {
		const message = findMessageById(db, messageId);
		if (!message) throw new Error("Message not found");
		const threadId = message.thread_id;
		eraseQueuedText(db, threadId, isQueuedFrom(db, message), { siteId });
		eraseWakes(db, { messageIds: [messageId] }, siteId);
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
		eraseThreadFacts(db, threadId, siteId);
	});
}

/** Redact a whole thread and the text Bound derived from it (#909), or change nothing. */
export function redactThread(
	db: Database,
	threadId: string,
	siteId: string,
): Result<RedactionResult, Error> {
	return attempt(db, siteId, () => {
		const messages = db
			.prepare("SELECT id, role, content, tool_name FROM messages WHERE thread_id = ?")
			.all(threadId) as RedactableMessage[];
		const thread = findThreadById(db, threadId);
		for (const message of messages)
			eraseMessage(db, threadId, thread?.user_id ?? null, message, siteId);
		eraseQueuedText(db, threadId, isThreadsQueuedText(threadId), { siteId });
		eraseWakes(db, { threadId, messageIds: messages.map((m) => m.id) }, siteId);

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
			eraseThreadFacts(db, threadId, siteId);
		},
		AFTER_COMMIT,
	);
	finishLocalErasure(db, siteId);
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

import type { Database } from "bun:sqlite";
import { findAgentById, findThreadAgentIdById, findThreadById } from "@bound/core";
import { SYSTEM_TASK_OWNER } from "@bound/shared";
import { OWN_THREAD_LABEL } from "@bound/shared/notification-format";

/**
 * Says which agent ran a thread, from the reading agent's side (#724). A thread
 * run by the reader's own identity is the reader's past or parallel activity,
 * so it reads as `you`; any other identity is named and never merged with it.
 *
 * `null` is the main agent, matching `threads.agent_id`.
 */
export function describeThreadAgent(
	db: Database,
	ownerAgentId: string | null,
	readerAgentId: string | null,
): string {
	if (ownerAgentId === readerAgentId) return OWN_THREAD_LABEL;
	if (ownerAgentId === null) return "main agent";
	const name = findAgentById(db, ownerAgentId)?.name;
	return name ? `aux agent ${toOneLine(name)}` : "aux agent";
}

/** A title as one line: line breaks and control characters become spaces. */
export function toOneLine(value: string): string {
	return value.replace(/[\s\p{Cc}]+/gu, " ");
}

/** The identity running `threadId`: an aux agent's id, or null for the main agent. */
export function threadAgentId(db: Database, threadId: string | undefined): string | null {
	return threadId ? (findThreadAgentIdById(db, threadId)?.agent_id ?? null) : null;
}

export interface ThreadReader {
	agentId: string | null;
	userId: string | null;
}

/**
 * Who is reading from `threadId`: the identity running it and the user it serves.
 * `fallbackUserId` covers a reader whose thread row is not there to ask.
 */
export function threadReader(
	db: Database,
	threadId: string | undefined,
	fallbackUserId: string | null = null,
): ThreadReader {
	const thread = threadId ? findThreadById(db, threadId) : null;
	return { agentId: thread?.agent_id ?? null, userId: thread?.user_id ?? fallbackUserId };
}

/**
 * {@link describeThreadAgent} for listings that span users. Another user's
 * thread is never `you`; system-owned threads are the agent's own.
 */
export function describeListedThreadAgent(
	db: Database,
	thread: { agent_id: string | null; user_id: string | null },
	reader: ThreadReader,
): string | undefined {
	const label = describeThreadAgent(db, thread.agent_id, reader.agentId);
	const othersThread = thread.user_id !== reader.userId && thread.user_id !== SYSTEM_TASK_OWNER;
	return label === OWN_THREAD_LABEL && othersThread ? undefined : label;
}

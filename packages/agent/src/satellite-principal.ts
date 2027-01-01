import type { Database } from "bun:sqlite";
import {
	findActiveConnectorServerNameByThreadId,
	findAuxSeedSatellitePrincipal,
	findLiveThreadById,
	listLiveUserIdsByPlatformId,
	listPendingIntakeDurableWorkForRef,
	listRecentThreadMessageRoles,
} from "@bound/core";
import { type ConnectorSender, connectorBatchSenders, parseConnectorSenders } from "@bound/shared";

/** How far back a connector thread's history is read for the current batch. */
const BATCH_SCAN_LIMIT = 500;

function readMetadata(raw: string | null): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/**
 * Senders of the batch a connector thread is handling: the latest scheduler
 * wakeup's folded events, or the events relayed to this host since the last
 * reply, plus every event still waiting to be folded. The scheduler chooses
 * tools before it writes the wakeup, so waiting events must count.
 */
function currentBatchSenders(db: Database, threadId: string, platform: string): ConnectorSender[] {
	const senders: ConnectorSender[] = [];
	for (const row of listRecentThreadMessageRoles(db, threadId, BATCH_SCAN_LIMIT)) {
		if (row.role === "assistant") break;
		if (row.role !== "developer") continue;
		const metadata = readMetadata(row.metadata);
		if (!metadata) continue;
		senders.push(...(parseConnectorSenders(metadata.connector_senders) ?? []));
		if (metadata.source === "scheduler") break;
	}
	for (const row of listPendingIntakeDurableWorkForRef(db, threadId)) {
		if (row.kind === "connector_intake")
			senders.push(...connectorBatchSenders(platform, row.payload));
	}
	return senders;
}

/**
 * The Bound user a connector thread acts for (#1110): exactly one sender in
 * the current batch whose platform id maps to exactly one user. Anything else
 * (no batch, an unmapped or unidentified sender, several senders, a shared
 * platform id) is nobody, whoever owns the thread.
 */
function connectorBatchUserId(db: Database, threadId: string, platform: string): string | null {
	const ids = new Set<string>();
	for (const sender of currentBatchSenders(db, threadId, platform)) {
		if (sender.platform !== platform) return null;
		ids.add(sender.id);
	}
	if (ids.size !== 1) return null;
	const [id] = [...ids];
	if (!id) return null;
	const users = listLiveUserIdsByPlatformId(db, platform, id);
	return users.length === 1 ? users[0] : null;
}

/**
 * One thread's satellite principal. An aux thread answers with the principal
 * its seed pinned at invoke: a background errand outlives its parent's turn,
 * so the parent's live batch no longer speaks for it. A seed with no pin
 * falls back to the parent's current answer.
 */
export function resolveThreadSatelliteUserId(
	db: Database,
	threadId: string,
	hops = 0,
): string | null {
	const thread = findLiveThreadById(db, threadId);
	if (!thread) return null;
	if (thread.parent_thread_id && hops === 0) {
		const pinned = findAuxSeedSatellitePrincipal(db, threadId);
		if (pinned) return pinned.userId;
		return resolveThreadSatelliteUserId(db, thread.parent_thread_id, 1);
	}
	const platform = findActiveConnectorServerNameByThreadId(db, threadId);
	if (platform) return connectorBatchUserId(db, threadId, platform);
	// A connector thread whose handle is gone has no sender to act for.
	if (thread.interface === "platform") return null;
	return thread.user_id || null;
}

/**
 * Users whose satellites `threadIds` (a thread and, for an aux thread, its
 * parent) may see and target. A thread reaches the satellites of the user it
 * acts for: its owner, or for a connector-attached thread the
 * platform-verified sender of the batch being handled (#1110). A parent listed
 * beside its aux thread adds nothing: the aux thread answers for both. The
 * context roster, `target` routing, and tool advertisement all read this, so
 * they always agree.
 */
export function resolveSatelliteUserIds(db: Database, threadIds: string[]): Set<string> {
	const parents = new Set<string>();
	for (const id of threadIds) {
		const parent = findLiveThreadById(db, id)?.parent_thread_id;
		if (parent && parent !== id) parents.add(parent);
	}
	const out = new Set<string>();
	for (const id of threadIds) {
		if (parents.has(id)) continue;
		const userId = resolveThreadSatelliteUserId(db, id);
		if (userId) out.add(userId);
	}
	return out;
}

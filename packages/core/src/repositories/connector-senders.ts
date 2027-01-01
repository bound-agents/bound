import type { Database } from "bun:sqlite";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * Live users whose `platform_ids[platform]` is `platformUserId` (#1110). The
 * column is copied from `allowlist.users.<name>.platforms`, so every host
 * answers the same. More than one match is returned as is: the caller treats
 * an ambiguous mapping as no identity.
 */
export function listLiveUserIdsByPlatformId(
	db: Database,
	platform: string,
	platformUserId: string,
): string[] {
	if (!platform || !platformUserId) return [];
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("users")
			.select(["id", "platform_ids"])
			.where("deleted", "=", 0)
			.where("platform_ids", "is not", null),
	);
	const out: string[] = [];
	for (const row of rows) {
		try {
			const ids = JSON.parse(row.platform_ids ?? "null") as Record<string, unknown> | null;
			if (ids && typeof ids === "object" && ids[platform] === platformUserId) out.push(row.id);
		} catch {
			// Malformed platform_ids maps to nobody.
		}
	}
	return out;
}

/** Server name of the live connector handle whose task runs on `threadId`, or null. */
export function findActiveConnectorServerNameByThreadId(
	db: Database,
	threadId: string,
): string | null {
	return (
		getOne(
			db,
			queryBuilder
				.selectFrom("connector_handles as h")
				.innerJoin("tasks as t", "t.id", "h.task_id")
				.select("h.server_name")
				.where("t.thread_id", "=", threadId)
				.where("h.deleted", "=", 0)
				.where("t.deleted", "=", 0)
				.where("t.status", "<>", "cancelled"),
		)?.server_name ?? null
	);
}

/** Role and metadata of a thread's newest live messages, newest first. */
export function listRecentThreadMessageRoles(
	db: Database,
	threadId: string,
	limit: number,
): Array<{ role: string; metadata: string | null }> {
	return getAll(
		db,
		queryBuilder
			.selectFrom("messages")
			.select(["role", "metadata"])
			.where("thread_id", "=", threadId)
			.where("deleted", "=", 0)
			.orderBy("created_at", "desc")
			.orderBy("id", "desc")
			.limit(limit),
	);
}

/**
 * The satellite principal an aux thread's seed pinned at invoke (#1110):
 * `{ userId }`, where a null `userId` pins nobody, or null when the seed
 * carries no `satellite_principal` (seeds written before the pin existed).
 * The seed is the thread's oldest live user-role message.
 */
export function findAuxSeedSatellitePrincipal(
	db: Database,
	threadId: string,
): { userId: string | null } | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("messages")
			.select("metadata")
			.where("thread_id", "=", threadId)
			.where("role", "=", "user")
			.where("deleted", "=", 0)
			.orderBy("created_at", "asc")
			.orderBy("id", "asc")
			.limit(1),
	);
	if (!row?.metadata) return null;
	let meta: unknown;
	try {
		meta = JSON.parse(row.metadata);
	} catch {
		return null;
	}
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
	if (!("satellite_principal" in meta)) return null;
	const value = (meta as { satellite_principal: unknown }).satellite_principal;
	return { userId: typeof value === "string" && value.length > 0 ? value : null };
}

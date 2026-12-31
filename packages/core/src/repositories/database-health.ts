import type { Database } from "bun:sqlite";

/** Read-only health probe of an opened database: `quick_check` verdict and journal mode. */
export function readDatabaseHealth(db: Database): { quickCheck: string; journalMode: string } {
	const integrity = db.query("PRAGMA quick_check").get() as Record<string, unknown> | null;
	const journal = db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
	return {
		quickCheck: integrity ? String(Object.values(integrity)[0]) : "no result",
		journalMode: journal?.journal_mode ?? "unknown",
	};
}

/**
 * Page accounting of an opened database as its current read sees it: total
 * pages (including pages so far only in the WAL), freelist pages, and page size.
 */
export function readDatabasePageUsage(db: Database): {
	pageCount: number;
	freePages: number;
	pageSize: number;
} {
	const pages = db.query("PRAGMA page_count").get() as { page_count?: number } | null;
	const free = db.query("PRAGMA freelist_count").get() as { freelist_count?: number } | null;
	const size = db.query("PRAGMA page_size").get() as { page_size?: number } | null;
	return {
		pageCount: pages?.page_count ?? 0,
		freePages: free?.freelist_count ?? 0,
		pageSize: size?.page_size ?? 0,
	};
}

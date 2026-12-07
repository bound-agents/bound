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

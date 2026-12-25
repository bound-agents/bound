import type { Database } from "bun:sqlite";

/** Add the local recovery table to fixtures that create a subset of the schema. */
export function addRecoveryFixtureSchema(db: Database): void {
	db.run(`CREATE TABLE IF NOT EXISTS sync_recovery_obligations (
		peer_site_id TEXT PRIMARY KEY,
		first_missed_hlc TEXT NOT NULL,
		pruned_through_hlc TEXT NOT NULL CHECK (pruned_through_hlc >= first_missed_hlc)
	) STRICT`);
}

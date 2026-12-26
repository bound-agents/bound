import type { Database } from "bun:sqlite";

/** Add local recovery metadata to fixtures that create a subset of the schema. */
export function addRecoveryFixtureSchema(db: Database): void {
	db.run("CREATE TABLE IF NOT EXISTS host_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
	db.run(`CREATE TABLE IF NOT EXISTS sync_recovery_obligations (
		peer_site_id TEXT PRIMARY KEY,
		first_missed_hlc TEXT NOT NULL,
		pruned_through_hlc TEXT NOT NULL CHECK (pruned_through_hlc >= first_missed_hlc)
	) STRICT`);
	db.run(`CREATE TABLE IF NOT EXISTS sync_replay_holes (
		peer_site_id TEXT NOT NULL,
		incoming_hlc TEXT NOT NULL,
		table_name TEXT NOT NULL,
		row_id TEXT NOT NULL,
		incoming_modified_at TEXT,
		first_seen_at TEXT NOT NULL,
		PRIMARY KEY (peer_site_id, incoming_hlc)
	) STRICT`);
}

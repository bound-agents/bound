import type { Database } from "bun:sqlite";
import { HLC_ZERO, type SyncedTableName, TABLE_REDUCER_MAP } from "@bound/shared";
import {
	CONSISTENCY_TABLES,
	getPkColumn,
	SYNCED_TABLE_NAMES,
	validateColumnName,
} from "./change-log.js";
import { applyExternalWakeErasuresSchema } from "./external-wake-erasures";
import {
	applyExternalWakeSendKeysSchema,
	applyExternalWakeSendsRetention,
	applyExternalWakeSendsSchema,
} from "./external-wake-sends";
import {
	applyExternalWakeTurnsRetention,
	applyExternalWakeTurnsSchema,
} from "./external-wake-turns";
import { CANONICAL_RELATIONS } from "./memory-relations";
import { bucketSqlExpression } from "./row-buckets.js";

/**
 * Migrate change_log from seq INTEGER PK to hlc TEXT PK.
 * Only runs if the old seq-based table exists. Safe to call on fresh installs
 * (table doesn't exist yet) or already-migrated databases (hlc column present).
 */
function migrateChangeLogToHlc(db: Database): void {
	// Check if change_log exists and has a seq column
	const cols = db.query("PRAGMA table_info(change_log)").all() as Array<{
		name: string;
		type: string;
	}>;
	if (cols.length === 0) return; // Table doesn't exist yet — fresh install
	const hasSeq = cols.some((c) => c.name === "seq");
	const hasHlc = cols.some((c) => c.name === "hlc");
	if (!hasSeq || hasHlc) return; // Already migrated or fresh install

	// Read site_id from host_meta for HLC generation
	const metaRow = db.query("SELECT value FROM host_meta WHERE key = 'site_id'").get() as {
		value: string;
	} | null;
	const fallbackSiteId = metaRow?.value ?? "0000";

	db.exec("BEGIN");
	try {
		// Create the new HLC-based table
		db.exec(`
			CREATE TABLE change_log_v2 (
				hlc        TEXT PRIMARY KEY,
				table_name TEXT NOT NULL,
				row_id     TEXT NOT NULL,
				site_id    TEXT NOT NULL,
				timestamp  TEXT NOT NULL,
				row_data   TEXT NOT NULL
			) STRICT
		`);

		// Migrate data: generate HLC from (timestamp, seq, site_id)
		// seq provides unique counter within same timestamp
		const rows = db
			.query(
				"SELECT seq, table_name, row_id, site_id, timestamp, row_data FROM change_log ORDER BY seq ASC",
			)
			.all() as Array<{
			seq: number;
			table_name: string;
			row_id: string;
			site_id: string;
			timestamp: string;
			row_data: string;
		}>;

		const insert = db.prepare(
			"INSERT INTO change_log_v2 (hlc, table_name, row_id, site_id, timestamp, row_data) VALUES (?, ?, ?, ?, ?, ?)",
		);

		for (const row of rows) {
			const counter = (row.seq % 65536).toString(16).padStart(4, "0");
			const siteId = row.site_id || fallbackSiteId;
			const hlc = `${row.timestamp}_${counter}_${siteId}`;
			insert.run(hlc, row.table_name, row.row_id, row.site_id, row.timestamp, row.row_data);
		}

		// Drop old index first, then swap tables
		db.exec("DROP INDEX IF EXISTS idx_changelog_seq");
		db.exec("DROP TABLE change_log");
		db.exec("ALTER TABLE change_log_v2 RENAME TO change_log");

		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// ROLLBACK failed, original error takes priority
		}
		throw error;
	}
}

/**
 * Migrate sync_state from INTEGER cursors to TEXT HLC cursors.
 * Converts seq-based cursors to HLC by looking up the corresponding
 * change_log entry. If the exact seq doesn't exist (pruned), uses HLC_ZERO.
 */
function migrateSyncStateToHlc(db: Database): void {
	const cols = db.query("PRAGMA table_info(sync_state)").all() as Array<{
		name: string;
		type: string;
	}>;
	if (cols.length === 0) return; // Table doesn't exist yet

	const lastReceivedCol = cols.find((c) => c.name === "last_received");
	if (!lastReceivedCol) return;
	if (lastReceivedCol.type === "TEXT") return; // Already migrated

	db.exec("BEGIN");
	try {
		db.exec(`
			CREATE TABLE sync_state_v2 (
				peer_site_id  TEXT PRIMARY KEY,
				last_received TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sent     TEXT NOT NULL DEFAULT '${HLC_ZERO}',
				last_sync_at  TEXT,
				sync_errors   INTEGER DEFAULT 0
			) STRICT
		`);

		// For each peer, try to find the HLC for their cursor position.
		// Since we just migrated change_log, the new hlc column is available.
		const peers = db
			.query(
				"SELECT peer_site_id, last_received, last_sent, last_sync_at, sync_errors FROM sync_state",
			)
			.all() as Array<{
			peer_site_id: string;
			last_received: number;
			last_sent: number;
			last_sync_at: string | null;
			sync_errors: number;
		}>;

		const insertPeer = db.prepare(
			"INSERT INTO sync_state_v2 (peer_site_id, last_received, last_sent, last_sync_at, sync_errors) VALUES (?, ?, ?, ?, ?)",
		);

		for (const peer of peers) {
			// After migration, seq N maps to the Nth entry. Use HLC_ZERO as safe default.
			insertPeer.run(peer.peer_site_id, HLC_ZERO, HLC_ZERO, peer.last_sync_at, peer.sync_errors);
		}

		db.exec("DROP TABLE sync_state");
		db.exec("ALTER TABLE sync_state_v2 RENAME TO sync_state");

		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// ROLLBACK failed
		}
		throw error;
	}
}

/**
 * Add a column to an existing table if it is absent.
 *
 * `CREATE TABLE IF NOT EXISTS` is a no-op on an existing database, so a column
 * declared inline in the CREATE never materializes on an upgrade path. Any index
 * or trigger created later in `applySchema` that references such a column then
 * fails with "no such column" — on existing installs only, while fresh installs
 * stay green. #201 hit exactly that: `agent_id` was declared inline on
 * semantic_memory / memory_edges / threads and the composite unique indexes
 * referencing it are created immediately after the CREATE, ~500 lines before the
 * ALTER migration block near the end of this function.
 *
 * Detect via PRAGMA table_info rather than try/catch so a genuine failure still
 * throws instead of being swallowed as "already exists".
 */
function ensureColumn(db: Database, table: string, column: string, type = "TEXT"): void {
	const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
	if (cols.length === 0) return; // table doesn't exist yet — CREATE will carry the column
	if (cols.some((c) => c.name === column)) return;
	db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/**
 * Drop `index` only when it exists without `column`, so a pre-#201 single-tenant
 * index is rebuilt once while an already-migrated index survives every later
 * boot untouched (#442). A missing index needs no drop: the caller's
 * `CREATE ... IF NOT EXISTS` builds it.
 */
function dropIndexMissingColumn(db: Database, index: string, column: string): void {
	const cols = db.query(`PRAGMA index_info(${index})`).all() as Array<{ name: string | null }>;
	if (cols.length === 0 || cols.some((c) => c.name === column)) return;
	db.run(`DROP INDEX IF EXISTS ${index}`);
}

/**
 * Drain the retired local `dispatch_queue` table into `durable_work` and drop it.
 *
 * Idempotent: a database without the table is a no-op. Every unconsumed row
 * (`pending` / `processing`) becomes a `pending` local `dispatch_message` row
 * with the same `message_id`, `thread_id`, `event_type`, `event_payload`, and
 * `created_at`; a `client_tool_call` keeps its `claimed_by` as
 * `payload.connection_id` and its entry id as the durable row id. Idempotency
 * keys match the live enqueue paths, and a legacy row whose dispatch identity
 * already has a durable twin is not copied (the twin is the delivery). The
 * drain, the coverage check, and the DROP run in one transaction: if any
 * unconsumed row is left without a durable row, it throws and the legacy table
 * survives for the next boot.
 */
function migrateAndDropLegacyDispatchQueue(db: Database): void {
	const exists = db
		.query("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'dispatch_queue'")
		.get() as { hit: number } | null;
	if (!exists) return;

	const identity = (eventType: string, messageId: string, eventPayload: string | null) => {
		if (eventType !== "tool_result") return messageId;
		let callId: unknown;
		try {
			callId = (JSON.parse(eventPayload ?? "{}") as { call_id?: unknown }).call_id;
		} catch {
			callId = undefined;
		}
		return typeof callId === "string" ? `tool-result-call:${callId}` : messageId;
	};

	db.transaction(() => {
		const cols = new Set(
			(db.query("PRAGMA table_info(dispatch_queue)").all() as Array<{ name: string }>).map(
				(c) => c.name,
			),
		);
		const eventTypeCol = cols.has("event_type") ? "event_type" : "'user_message'";
		const eventPayloadCol = cols.has("event_payload") ? "event_payload" : "NULL";
		const rows = db
			.query(
				`SELECT message_id, thread_id, claimed_by, ${eventTypeCol} AS event_type,
				        ${eventPayloadCol} AS event_payload, created_at
				 FROM dispatch_queue WHERE status IN ('pending', 'processing')
				 ORDER BY created_at, rowid`,
			)
			.all() as Array<{
			message_id: string;
			thread_id: string;
			claimed_by: string | null;
			event_type: string;
			event_payload: string | null;
			created_at: string;
		}>;

		if (rows.length > 0) {
			const twins = db
				.query(
					`SELECT json_extract(payload, '$.thread_id') AS thread_id,
					        json_extract(payload, '$.message_id') AS message_id,
					        json_extract(payload, '$.event_type') AS event_type,
					        json_extract(payload, '$.event_payload') AS event_payload
					 FROM durable_work WHERE kind = 'dispatch_message' AND target_site_id = 'local'`,
				)
				.all() as Array<{
				thread_id: string;
				message_id: string;
				event_type: string;
				event_payload: string | null;
			}>;
			const fenced = new Set(
				twins.map(
					(t) => `${t.thread_id}\u0000${identity(t.event_type, t.message_id, t.event_payload)}`,
				),
			);
			const insert = db.prepare(
				`INSERT INTO durable_work
				 (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at)
				 VALUES (?, 'local', 'dispatch_message', ?, ?, 'pending', 0, ?)
				 ON CONFLICT DO NOTHING`,
			);
			const hasKey = db.prepare(
				"SELECT 1 AS hit FROM durable_work WHERE kind = 'dispatch_message' AND idempotency_key = ?",
			);
			for (const row of rows) {
				const fence = `${row.thread_id}\u0000${identity(row.event_type, row.message_id, row.event_payload)}`;
				if (fenced.has(fence)) continue;
				const isClientCall = row.event_type === "client_tool_call";
				let key: string;
				if (isClientCall) key = `client-tool-call:${row.message_id}`;
				else if (row.event_type === "notification") key = `notify:${row.message_id}`;
				else if (row.event_type === "tool_result") {
					const callIdentity = identity(row.event_type, row.message_id, row.event_payload);
					key =
						callIdentity === row.message_id
							? `legacy-dispatch:${row.message_id}`
							: `tool-result:${row.thread_id}:${callIdentity.slice("tool-result-call:".length)}`;
				} else if (row.event_type === "user_message") key = row.message_id;
				else key = `legacy-dispatch:${row.message_id}`;
				const payload: Record<string, unknown> = {
					message_id: row.message_id,
					thread_id: row.thread_id,
					event_type: row.event_type,
					event_payload: row.event_payload,
				};
				if (isClientCall) payload.connection_id = row.claimed_by;
				insert.run(
					isClientCall ? row.message_id : `legacy-dispatch:${row.message_id}`,
					JSON.stringify(payload),
					key,
					row.created_at,
				);
				if (!hasKey.get(key)) {
					throw new Error(
						`dispatch_queue migration: unconsumed row ${row.message_id} (${row.event_type}) has no durable_work row; legacy table kept`,
					);
				}
				fenced.add(fence);
			}
		}

		db.run("DROP INDEX IF EXISTS idx_dispatch_queue_pending");
		db.run("DROP TABLE IF EXISTS dispatch_queue");
	})();
}

/**
 * Rebuild the local durable spool when upgrading from the 4A shape. SQLite
 * cannot alter a CHECK constraint, so adding `consumed` needs a table swap.
 */
function migrateDurableWorkForConsumedState(db: Database): void {
	const columns = db.query("PRAGMA table_info(durable_work)").all() as Array<{ name: string }>;
	if (columns.length === 0 || columns.some((column) => column.name === "consumed_at")) return;

	db.exec("BEGIN");
	try {
		db.exec(`CREATE TABLE durable_work_new (
			id TEXT PRIMARY KEY,
			target_site_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			payload TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			claim_state TEXT NOT NULL DEFAULT 'pending' CHECK (claim_state IN ('pending', 'processing', 'transferring', 'consumed', 'dead_letter')),
			claim_token TEXT,
			claimed_at TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT,
			dead_lettered_at TEXT,
			consumed_at TEXT,
			ref_id TEXT,
			source_site TEXT,
			received_at TEXT,
			stream_id TEXT
		) STRICT`);
		db.exec(`INSERT INTO durable_work_new (
			id, target_site_id, kind, payload, idempotency_key, claim_state,
			claim_token, claimed_at, attempt_count, last_error, created_at, expires_at, dead_lettered_at
		) SELECT id, target_site_id, kind, payload, idempotency_key, claim_state,
			claim_token, claimed_at, attempt_count, last_error, created_at, expires_at, dead_lettered_at
			FROM durable_work`);
		db.exec("DROP TABLE durable_work");
		db.exec("ALTER TABLE durable_work_new RENAME TO durable_work");
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}

export function installRowHashInvalidationTriggers(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS row_state_hashes (
			table_name TEXT NOT NULL, pk TEXT NOT NULL, state_hash TEXT NOT NULL, hashed_at TEXT NOT NULL,
			bucket INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (table_name, pk)
		) STRICT, WITHOUT ROWID
	`);
	const cacheColumns = db.query("PRAGMA table_info(row_state_hashes)").all() as Array<{
		name: string;
	}>;
	if (!cacheColumns.some((column) => column.name === "bucket")) {
		// One-time local cache migration (#410): the cache is host-local and
		// never synced, so backfilling the bucket in place is safe.
		db.run("ALTER TABLE row_state_hashes ADD COLUMN bucket INTEGER NOT NULL DEFAULT 0");
		db.run(`UPDATE row_state_hashes SET bucket = ${bucketSqlExpression("pk")}`);
	}
	// Covering index on (table_name, bucket, pk, state_hash) so bucket-scoped
	// cache reads avoid scanning the entire table's PK range or doing random
	// PK lookups back into the WITHOUT ROWID primary B-tree.
	const existingRshBucketIdx = db
		.query<{ sql: string | null }, []>(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_row_state_hashes_bucket'",
		)
		.get();
	if (existingRshBucketIdx?.sql && !existingRshBucketIdx.sql.includes("state_hash")) {
		db.run("DROP INDEX idx_row_state_hashes_bucket");
	}
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_row_state_hashes_bucket ON row_state_hashes (table_name, bucket, pk, state_hash)",
	);
	// Host-local per-bucket digest cache (#410). A missing row means the bucket
	// is dirty; the triggers below delete the row on any write to the bucket.
	db.run(`
		CREATE TABLE IF NOT EXISTS table_bucket_digests (
			table_name TEXT NOT NULL, bucket INTEGER NOT NULL, digest TEXT NOT NULL,
			row_count INTEGER NOT NULL, computed_at TEXT NOT NULL,
			PRIMARY KEY (table_name, bucket)
		) STRICT, WITHOUT ROWID
	`);
	// Host-local record of the column set each table's cached hashes were
	// computed over. `computeRowStateHash` hashes every `SELECT *` column, so an
	// `ALTER TABLE ... ADD/DROP COLUMN` changes every row's hash without firing a
	// row trigger. A table whose column set differs from the recorded one (or
	// has none recorded) has its cached row hashes and bucket digests discarded;
	// otherwise a peer keeps advertising pre-migration hashes for rows it never
	// rewrites, and every backfill re-pulls them without converging.
	db.run(`
		CREATE TABLE IF NOT EXISTS row_state_hash_schemas (
			table_name TEXT PRIMARY KEY, columns TEXT NOT NULL, recorded_at TEXT NOT NULL
		) STRICT, WITHOUT ROWID
	`);
	// Host-local record of row pulls that changed nothing here (#1083): while a
	// peer's table has a column this host lacks (or the reverse), every row hashes
	// differently on the two sides. A pair recorded here lets the next backfill
	// pass treat exactly that (local hash, peer hash) pair as matching; any change
	// on either side moves a hash and the row is diffed normally again.
	db.run(`
		CREATE TABLE IF NOT EXISTS row_hash_equivalences (
			peer_site_id TEXT NOT NULL, table_name TEXT NOT NULL, pk TEXT NOT NULL,
			local_hash TEXT NOT NULL, remote_hash TEXT NOT NULL, recorded_at TEXT NOT NULL,
			PRIMARY KEY (table_name, pk, peer_site_id)
		) STRICT, WITHOUT ROWID
	`);
	const consistencyTables = new Set<string>(CONSISTENCY_TABLES);
	for (const table of SYNCED_TABLE_NAMES) {
		const exists = db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(table);
		if (!exists) continue;
		validateColumnName(table);
		const pk = getPkColumn(table);
		validateColumnName(pk);
		const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
		// A legacy turns table can predate modified_at (#871). Leave its digest
		// objects to applyMetricsSchema, which migrates the table and reruns this installer.
		if (table === "turns" && !columns.some((column) => column.name === "modified_at")) continue;
		discardCachesOnColumnSetChange(db, table, columns);
		for (const [operation, references] of [
			["insert", ["NEW"]],
			["update", ["NEW", "OLD"]],
			["delete", ["OLD"]],
		] as const) {
			const name = `rsh_inv_${table}_${operation}`;
			if (operation === "update") {
				// Upgrade the previous NEW-only trigger, including orphaned hashes
				// that an old PK update may have left behind.
				const prior = db
					.query<{ sql: string }, [string]>(
						"SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
					)
					.get(name);
				if (prior && !prior.sql.includes(`OLD.${pk}`)) {
					db.run(`DROP TRIGGER ${name}`);
					db.run(
						`DELETE FROM row_state_hashes WHERE table_name = ? AND pk NOT IN (SELECT ${pk} FROM ${table} WHERE ${pk} IS NOT NULL)`,
						[table],
					);
				}
			}
			const keys = references.map((reference) => `${reference}.${pk}`);
			db.run(
				`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${operation.toUpperCase()} ON ${table} BEGIN DELETE FROM row_state_hashes WHERE table_name = '${table}' AND pk IN (${keys.join(", ")}); END`,
			);
			if (operation === "delete") {
				// A deleted row's equivalence records can never match again (#1083).
				db.run(
					`CREATE TRIGGER IF NOT EXISTS rhe_inv_${table}_delete AFTER DELETE ON ${table} BEGIN DELETE FROM row_hash_equivalences WHERE table_name = '${table}' AND pk = OLD.${pk}; END`,
				);
			}
		}
		if (!consistencyTables.has(table)) continue;
		// Bucket-scoped reads (`WHERE <bucket expr> = ? ORDER BY pk`) walk this
		// index instead of the whole table. It also carries every column
		// `getBucketScopePage` selects (`modified_at`, or the `credentials`
		// generation ordering key) so bucket pages stay covering-index scans
		// instead of one random heap lookup per row on wide tables such as
		// `turns` (#649). `messages` adds `role` for the invariant #19 filter.
		const bucketIdxName = `idx_${table}_digest_bucket`;
		const coveringColumns =
			table === "messages"
				? ["role", "modified_at"]
				: TABLE_REDUCER_MAP[table as SyncedTableName] === "credential-generation"
					? ["generation", "modified_at", "updated_by"]
					: ["modified_at"];
		const existingBucketIdx = db
			.query<{ sql: string | null }, [string]>(
				"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
			)
			.get(bucketIdxName);
		if (
			existingBucketIdx?.sql &&
			!coveringColumns.every((column) => existingBucketIdx.sql?.includes(column))
		) {
			db.run(`DROP INDEX ${bucketIdxName}`);
		}
		db.run(
			`CREATE INDEX IF NOT EXISTS ${bucketIdxName} ON ${table} (${bucketSqlExpression(pk)}, ${pk}, ${coveringColumns.join(", ")})`,
		);
		for (const [operation, references] of [
			["insert", ["NEW"]],
			["update", ["NEW", "OLD"]],
			["delete", ["OLD"]],
		] as const) {
			const buckets = references.map((reference) => bucketSqlExpression(`${reference}.${pk}`));
			db.run(
				`CREATE TRIGGER IF NOT EXISTS tbd_inv_${table}_${operation} AFTER ${operation.toUpperCase()} ON ${table} BEGIN DELETE FROM table_bucket_digests WHERE table_name = '${table}' AND bucket IN (${buckets.join(", ")}); END`,
			);
		}
	}
}

function discardCachesOnColumnSetChange(
	db: Database,
	table: string,
	tableInfo: Array<{ name: string }>,
): void {
	const columns = tableInfo
		.map((column) => column.name)
		.sort()
		.join(",");
	const recorded = db
		.query<{ columns: string }, [string]>(
			"SELECT columns FROM row_state_hash_schemas WHERE table_name = ?",
		)
		.get(table);
	if (recorded?.columns === columns) return;
	db.transaction(() => {
		db.run("DELETE FROM row_state_hashes WHERE table_name = ?", [table]);
		db.run("DELETE FROM table_bucket_digests WHERE table_name = ?", [table]);
		// Every local hash of this table changed, so no record can match (#1083).
		db.run("DELETE FROM row_hash_equivalences WHERE table_name = ?", [table]);
		db.run(
			"INSERT INTO row_state_hash_schemas (table_name, columns, recorded_at) VALUES (?, ?, ?) ON CONFLICT(table_name) DO UPDATE SET columns = excluded.columns, recorded_at = excluded.recorded_at",
			[table, columns, new Date().toISOString()],
		);
	})();
}

/**
 * Non-critical performance indexes on large tables (#620). On an upgraded
 * database with millions of `messages` rows, building one synchronously during
 * {@link applySchema} can outlast a container healthcheck window. Boot passes
 * `deferLargeIndexes` and builds them with {@link ensureDeferredIndexes} after
 * the web server listens; every other caller builds them inline.
 */
export const DEFERRED_INDEXES: ReadonlyArray<{ name: string; table: string; sql: string }> = [
	{
		// #595: clusterinfo's per-host activity readout filters messages by a
		// recent created_at window and groups by host_origin. No other messages
		// index leads with created_at, so without this covering index the query
		// scans the whole table.
		name: "idx_messages_created_host",
		table: "messages",
		sql: "CREATE INDEX IF NOT EXISTS idx_messages_created_host ON messages(created_at, host_origin)",
	},
	{
		// #676: the threads directory's includeEmpty=false gate asks "does this
		// thread hold a live user message?" for every candidate thread. Only user
		// rows enter this index, so the probe is one covering seek instead of a
		// walk over the thread's history fetching table rows to test `role`.
		// Queries must spell `deleted = 0 AND role = 'user'` as literals for the
		// planner to prove the partial predicate.
		name: "idx_messages_live_user_thread",
		table: "messages",
		sql: "CREATE INDEX IF NOT EXISTS idx_messages_live_user_thread ON messages(thread_id) WHERE deleted = 0 AND role = 'user'",
	},
	{
		// #648: MCP call counts read only tool_call rows whose content mentions a
		// subcommand. Without this partial index the count scanned every live
		// message (24 s on a 4 GB database). countMcpToolCalls repeats the
		// predicate verbatim so the planner can use it.
		name: "idx_messages_mcp_tool_calls",
		table: "messages",
		sql: `CREATE INDEX IF NOT EXISTS idx_messages_mcp_tool_calls ON messages(created_at) WHERE role = 'tool_call' AND deleted = 0 AND instr(content, '"subcommand"') > 0`,
	},
	{
		// #682: MCP calls made through bms_bash are recorded as
		// metadata.mcp_calls on the tool_result row. countMcpToolCalls repeats
		// this predicate verbatim so its shell-call scan reads only those rows.
		name: "idx_messages_mcp_shell_calls",
		table: "messages",
		sql: `CREATE INDEX IF NOT EXISTS idx_messages_mcp_shell_calls ON messages(created_at) WHERE role = 'tool_result' AND deleted = 0 AND instr(metadata, '"mcp_calls"') > 0`,
	},
	{
		// #909: every read of a stored summary checks which messages it covers
		// have since been redacted. Redacted rows are rare, so this stays tiny;
		// without it the check reads the content of the thread's whole history.
		name: "idx_messages_redacted",
		table: "messages",
		sql: "CREATE INDEX IF NOT EXISTS idx_messages_redacted ON messages(thread_id, created_at, id) WHERE content = '[redacted]'",
	},
	{
		// #989: each run looks up the newest usage-limit parks of its thread.
		// Parks are rare; without this a thread that has none is read in full.
		name: "idx_messages_parks",
		table: "messages",
		sql: `CREATE INDEX IF NOT EXISTS idx_messages_parks ON messages(thread_id, created_at) WHERE role = 'developer' AND instr(metadata, '"resume_task_id"') > 0`,
	},
	{
		// Outbox audit, relay confirmation and drift predecessor probes must not
		// scan the retained log once per message or candidate row.
		name: "idx_change_log_entity_hlc",
		table: "change_log",
		sql: "CREATE INDEX IF NOT EXISTS idx_change_log_entity_hlc ON change_log(table_name, row_id, hlc)",
	},
	{
		name: "idx_change_log_timestamp",
		table: "change_log",
		sql: "CREATE INDEX IF NOT EXISTS idx_change_log_timestamp ON change_log(timestamp)",
	},
	{
		name: "idx_change_log_table_timestamp",
		table: "change_log",
		sql: "CREATE INDEX IF NOT EXISTS idx_change_log_table_timestamp ON change_log(table_name, timestamp)",
	},
];

/** Row count (by `max(rowid)`) at or above which a missing deferred index is built after boot. */
export const DEFERRED_INDEX_ROW_THRESHOLD = 100_000;

export interface ApplySchemaOptions {
	/**
	 * Skip building {@link DEFERRED_INDEXES} that are missing on a table at or
	 * above {@link DEFERRED_INDEX_ROW_THRESHOLD} rows. Small and fresh databases
	 * still get them inline.
	 */
	deferLargeIndexes?: boolean;
}

/** Whether the index is there now. Reads the schema table, so it sees a build finish. */
export function indexExists(db: Database, name: string): boolean {
	return (
		db
			.query<{ n: number }, [string]>(
				"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = ?",
			)
			.get(name)?.n === 1
	);
}

/** `max(rowid)`: an O(log n) upper bound on a rowid table's row count. */
function approximateRowCount(db: Database, table: string): number {
	const row = db.query<{ n: number | null }, []>(`SELECT MAX(rowid) AS n FROM ${table}`).get();
	return row?.n ?? 0;
}

/** Names of {@link DEFERRED_INDEXES} not yet present. */
export function listMissingDeferredIndexes(db: Database): string[] {
	return DEFERRED_INDEXES.filter((index) => !indexExists(db, index.name)).map((i) => i.name);
}

/** Builds each of `indexes` that is missing; returns the names it built. */
export function ensureDeferredIndexes(db: Database, indexes = DEFERRED_INDEXES): string[] {
	const built: string[] = [];
	for (const index of indexes) {
		if (indexExists(db, index.name)) continue;
		db.run(index.sql);
		built.push(index.name);
	}
	return built;
}

/** Install or migrate the host-local spool independently of the replicated tables. */
export function applyDurableWorkSchema(db: Database): void {
	migrateDurableWorkForConsumedState(db);

	// durable_work is host-local and intentionally has no change-log integration (R-DW19).
	db.run(`
		CREATE TABLE IF NOT EXISTS durable_work (
			id TEXT PRIMARY KEY,
			target_site_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			payload TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			claim_state TEXT NOT NULL DEFAULT 'pending' CHECK (claim_state IN ('pending', 'processing', 'transferring', 'consumed', 'dead_letter')),
			claim_token TEXT,
			claimed_at TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT,
			dead_lettered_at TEXT,
			consumed_at TEXT,
			ref_id TEXT,
			source_site TEXT,
			received_at TEXT,
			stream_id TEXT,
			trace_context TEXT
		) STRICT
	`);
	ensureColumn(db, "durable_work", "ref_id");
	ensureColumn(db, "durable_work", "source_site");
	ensureColumn(db, "durable_work", "received_at");
	ensureColumn(db, "durable_work", "stream_id");
	ensureColumn(db, "durable_work", "trace_context");
	// Older executors did not distinguish dispatch claims from retained launch claims.
	// Preserve their no-replay recovery behavior for in-flight multipart rows on upgrade.
	db.transaction(() => {
		const columns = db.query<{ name: string }, []>("PRAGMA table_info(durable_work)").all();
		if (columns.some((column) => column.name === "retained_claim_token")) return;
		db.run("ALTER TABLE durable_work ADD COLUMN retained_claim_token TEXT");
		db.run(
			"UPDATE durable_work SET retained_claim_token = claim_token WHERE kind = 'inference_part' AND claim_state = 'processing'",
		);
	})();
	// NULL marks a claim from a build that did not record its dispatch generation.
	ensureColumn(db, "durable_work", "dispatch_claim_token");
	// #253 reconnect auto-redrive budget, persistent across reconnects.
	ensureColumn(db, "durable_work", "reclassify_count", "INTEGER NOT NULL DEFAULT 0");

	db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_work_kind_key
		ON durable_work(kind, idempotency_key)`);
	db.run(`CREATE INDEX IF NOT EXISTS idx_durable_work_claimable
		ON durable_work(target_site_id, claim_state, created_at)
		WHERE claim_state = 'pending'`);
	db.run(`CREATE INDEX IF NOT EXISTS idx_durable_work_processing
		ON durable_work(target_site_id, kind)
		WHERE claim_state = 'processing'`);
	db.run(`CREATE INDEX IF NOT EXISTS idx_durable_work_expiry
		ON durable_work(expires_at) WHERE expires_at IS NOT NULL`);
	// The sender's record of each external wake, written with its durable_work row.
	applyExternalWakeSendsSchema(db);
	applyExternalWakeSendKeysSchema(db);
	// The route host's link from each external wake it claimed to its turn.
	applyExternalWakeTurnsSchema(db);
}

/**
 * Creates every table, index and migration. Returns the deferred index names
 * left for {@link ensureDeferredIndexes} (empty unless `deferLargeIndexes`).
 */
export function applySchema(db: Database, options: ApplySchemaOptions = {}): string[] {
	db.run(`
		CREATE TABLE IF NOT EXISTS users (
			id            TEXT PRIMARY KEY,
			display_name  TEXT NOT NULL,
			platform_ids  TEXT,
			first_seen_at TEXT NOT NULL,
			modified_at   TEXT NOT NULL,
			deleted       INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS threads (
			id               TEXT PRIMARY KEY,
			user_id          TEXT NOT NULL,
			interface        TEXT NOT NULL,
			host_origin      TEXT NOT NULL,
			color            INTEGER DEFAULT 0,
			title            TEXT,
			summary          TEXT,
			summary_through  TEXT,
			summary_model_id TEXT,
			extracted_through TEXT,
			summary_coverage TEXT, -- #480: JSON SummaryCoverage record (cursor + input accounting + retry state)
			created_at       TEXT NOT NULL,
			last_message_at  TEXT NOT NULL,
			modified_at      TEXT NOT NULL,
			deleted          INTEGER DEFAULT 0,
			agent_id         TEXT, -- #201: NULL = main agent; non-null = aux identity
			parent_thread_id TEXT  -- #201: dispatching parent thread for aux conversations
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_threads_user ON threads(user_id, last_message_at)
		WHERE deleted = 0
	`);

	// Directory listing (#257): equality on user_id/deleted, then the keyset
	// order (last_message_at DESC, id DESC), so the page reads in index order
	// without a temp B-tree sort.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_threads_user_dir
		ON threads(user_id, deleted, last_message_at DESC, id DESC)
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS messages (
			id          TEXT PRIMARY KEY,
			thread_id   TEXT NOT NULL,
			role        TEXT NOT NULL,
			content     TEXT NOT NULL,
			model_id    TEXT,
			tool_name   TEXT,
			created_at  TEXT NOT NULL,
			modified_at TEXT,
			host_origin TEXT NOT NULL,
			deleted     INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at)
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_messages_consistency
		ON messages(id, modified_at, role) WHERE role != 'system'
	`);

	// Context assembly and web history repeatedly fetch live thread messages in
	// chronological order. The general index above includes tombstones, so this
	// partial index keeps the hot live-only path compact and ordered.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_messages_live_thread_created
		ON messages(thread_id, created_at)
		WHERE deleted = 0
	`);

	// message_edits (non-replicated, local-only, #884): the latest in-place change
	// to each message's rendered columns. An edit keeps `created_at`, so a cached
	// context cannot see it from the message rows alone. Triggers cover every
	// writer: local updates, sync replay and snapshot apply. Metadata is left out
	// so delivery stamps do not count as edits. DELETE then INSERT, not REPLACE:
	// the firing statement's conflict policy would override a trigger's REPLACE.
	db.run(`
		CREATE TABLE IF NOT EXISTS message_edits (
			seq        INTEGER PRIMARY KEY AUTOINCREMENT,
			message_id TEXT NOT NULL UNIQUE,
			thread_id  TEXT NOT NULL,
			created_at TEXT NOT NULL
		) STRICT
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_message_edits_thread
		ON message_edits(thread_id, seq, created_at)
	`);
	const recordMessageEdit = `
		DELETE FROM message_edits WHERE message_id = OLD.id;
		INSERT INTO message_edits (message_id, thread_id, created_at)
		VALUES (OLD.id, OLD.thread_id, OLD.created_at);
	`;
	const renderedColumns = [
		"thread_id",
		"role",
		"content",
		"model_id",
		"tool_name",
		"created_at",
		"deleted",
	];
	db.run(`
		CREATE TRIGGER IF NOT EXISTS message_edits_update
		AFTER UPDATE OF ${renderedColumns.join(", ")} ON messages
		WHEN ${renderedColumns.map((column) => `OLD.${column} IS NOT NEW.${column}`).join(" OR ")}
		BEGIN ${recordMessageEdit} END
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS message_edits_delete
		AFTER DELETE ON messages
		BEGIN ${recordMessageEdit} END
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS semantic_memory (
			id              TEXT PRIMARY KEY,
			key             TEXT NOT NULL,
			value           TEXT NOT NULL,
			source          TEXT,
			created_at      TEXT NOT NULL,
			modified_at     TEXT NOT NULL,
			last_accessed_at TEXT,
			deleted         INTEGER DEFAULT 0,
			agent_id        TEXT -- #201: NULL = main agent; auxiliary-agent namespace partition
		) STRICT
	`);

	// #201: uniqueness moves from `key` alone to `(agent_id, key)` so two
	// namespaces can reuse the same key. Drop the old single-column index on
	// installations that still carry it, then create the composite.
	//
	// ensureColumn FIRST: on an upgrade the CREATE above was a no-op, so the
	// inline agent_id never materialized and the composite index below would
	// fail with "no such column: agent_id".
	ensureColumn(db, "semantic_memory", "agent_id");
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_semantic_memory_consistency
		ON semantic_memory(id, modified_at)
	`);
	dropIndexMissingColumn(db, "idx_memory_key", "agent_id");
	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_key
		ON semantic_memory(agent_id, key) WHERE deleted = 0
	`);
	// idx_memory_key leads on agent_id, so a bare `key` lookup (edge-target
	// joins, `key IN (...)` batches) cannot use it. This index serves those.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_memory_live_key
		ON semantic_memory(key) WHERE deleted = 0
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS tasks (
			id              TEXT PRIMARY KEY,
			type            TEXT NOT NULL,
			status          TEXT NOT NULL,
			trigger_spec    TEXT NOT NULL,
			payload         TEXT,
			created_at      TEXT NOT NULL,
			created_by      TEXT,
			thread_id       TEXT,
			claimed_by      TEXT,
			claimed_at      TEXT,
			lease_id        TEXT,
			next_run_at     TEXT,
			last_run_at     TEXT,
			run_count       INTEGER DEFAULT 0,
			max_runs        INTEGER,
			requires        TEXT,
			model_hint      TEXT,
			no_history      INTEGER DEFAULT 0,
			inject_mode     TEXT DEFAULT 'results',
			depends_on      TEXT,
			require_success INTEGER DEFAULT 0,
			alert_threshold INTEGER DEFAULT 3,
			consecutive_failures INTEGER DEFAULT 0,
			event_depth     INTEGER DEFAULT 0,
			no_quiescence   INTEGER DEFAULT 0,
			allow_fallback  INTEGER NOT NULL DEFAULT 0,
			owner_user_id   TEXT,
			heartbeat_at    TEXT,
			result          TEXT,
			error           TEXT,
			modified_at     TEXT NOT NULL,
			deleted         INTEGER DEFAULT 0,
			settings_modified_at TEXT,
			run_epoch       INTEGER,
			run_gen         INTEGER,
			run_gen_key     TEXT,
			run_modified_at TEXT,
			external_wake   TEXT
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS files (
			id          TEXT PRIMARY KEY,
			path        TEXT NOT NULL,
			content     TEXT,
			is_binary   INTEGER DEFAULT 0,
			size_bytes  INTEGER NOT NULL,
			created_at  TEXT NOT NULL,
			modified_at TEXT NOT NULL,
			deleted     INTEGER DEFAULT 0,
			created_by  TEXT,
			host_origin TEXT
		) STRICT
	`);

	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_files_path ON files(path)
		WHERE deleted = 0
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_files_modified ON files(modified_at, path)
		WHERE deleted = 0
	`);

	// #909: every workspace save and hydration asks which files were redacted.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_files_redacted ON files(path)
		WHERE deleted = 1 AND content = '[redacted]'
	`);

	// #922 (non-replicated, local-only): the order in which this host stored file
	// changes, one entry per path. `modified_at` is the writer's time, so it cannot
	// tell what arrived since the last hydration. Triggers cover every apply path.
	db.run(`
		CREATE TABLE IF NOT EXISTS file_arrivals (
			seq  INTEGER PRIMARY KEY AUTOINCREMENT,
			path TEXT NOT NULL UNIQUE
		) STRICT
	`);
	for (const [operation, event, rows] of [
		["insert", "INSERT", ["NEW"]],
		["update", "UPDATE OF path, content, is_binary, deleted", ["OLD", "NEW"]],
		["delete", "DELETE", ["OLD"]],
	] as const) {
		const body = rows
			.map(
				(row) => `DELETE FROM file_arrivals WHERE path = ${row}.path;
				INSERT INTO file_arrivals (path) VALUES (${row}.path);`,
			)
			.join("\n");
		db.run(
			`CREATE TRIGGER IF NOT EXISTS file_arrivals_${operation} AFTER ${event} ON files BEGIN ${body} END`,
		);
	}

	db.run(`
		CREATE TABLE IF NOT EXISTS hosts (
			site_id      TEXT PRIMARY KEY,
			host_name    TEXT NOT NULL,
			version      TEXT,
			commit_hash  TEXT,
			sync_url     TEXT,
			mcp_servers  TEXT,
			mcp_tools    TEXT,
			mcp_tool_annotations TEXT,
			mcp_capabilities TEXT,
			work_spool_capable INTEGER NOT NULL DEFAULT 0,
			models       TEXT,
			online_at    TEXT,
			modified_at  TEXT NOT NULL,
			platforms    TEXT,
			sync_crypto  TEXT,
			supervisor   TEXT,
			deleted      INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS cluster_config (
			key         TEXT PRIMARY KEY,
			value       TEXT NOT NULL,
			modified_at TEXT NOT NULL
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS advisories (
			id          TEXT PRIMARY KEY,
			type        TEXT NOT NULL,
			status      TEXT NOT NULL,
			title       TEXT NOT NULL,
			detail      TEXT NOT NULL,
			action      TEXT,
			impact      TEXT,
			evidence    TEXT,
			proposed_at TEXT NOT NULL,
			defer_until TEXT,
			resolved_at TEXT,
			created_by  TEXT,
			thread_id   TEXT,
			resolved_by      TEXT,
			resolution_note  TEXT,
			modified_at TEXT NOT NULL,
			deleted     INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS skills (
			id                TEXT PRIMARY KEY,
			name              TEXT NOT NULL,
			description       TEXT NOT NULL,
			skill_root        TEXT NOT NULL,
			content_hash      TEXT,
			allowed_tools     TEXT,
			compatibility     TEXT,
			metadata_json     TEXT,
			activated_at      TEXT,
			created_by_thread TEXT,
			activation_count  INTEGER DEFAULT 0,
			last_activated_at TEXT,
			modified_at       TEXT NOT NULL,
			deleted           INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name ON skills(name)
			WHERE deleted = 0
	`);

	// agents (#201) — durable, persona-scoped auxiliary-agent identities.
	// Shaped like `skills` (synced LWW, cluster-wide): an identity defined on one
	// host is invocable from any thread on any host, and its memory namespace
	// travels with it. `retired_at` is domain state (hidden from list/invoke,
	// namespace still readable) and is deliberately distinct from `deleted`, which
	// stays a pure sync tombstone — conflating them would make retirement
	// indistinguishable from removal at the sync layer. `name` carries NO UNIQUE
	// index (unlike skills): synced tables can't enforce cluster-wide uniqueness,
	// so two hosts defining the same name offline must both converge, not break
	// sync; dispatch resolves name → non-retired/non-deleted with a deterministic
	// modified_at DESC tiebreak, and `list` surfaces duplicates for cleanup.
	db.run(`
		CREATE TABLE IF NOT EXISTS agents (
			id                TEXT PRIMARY KEY,
			name              TEXT NOT NULL,
			persona           TEXT NOT NULL,
			tools             TEXT,
			model_hint        TEXT,
			retired_at        TEXT,
			created_by_thread TEXT,
			created_at        TEXT NOT NULL,
			modified_at       TEXT NOT NULL,
			deleted           INTEGER DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS memory_edges (
			id          TEXT PRIMARY KEY,
			source_key  TEXT NOT NULL,
			target_key  TEXT NOT NULL,
			relation    TEXT NOT NULL,
			weight      REAL DEFAULT 1.0,
			created_at  TEXT NOT NULL,
			modified_at TEXT NOT NULL,
			deleted     INTEGER DEFAULT 0,
			agent_id    TEXT, -- #201: NULL = main agent; edges never cross namespaces
			context     TEXT
		) STRICT
	`);

	// #201: uniqueness moves from (source, target, relation) to
	// (source, target, relation, agent_id) so two namespaces can have the
	// same edge triple. Drop the old index only where it still lacks agent_id.
	//
	// ensureColumn FIRST for the same reason as semantic_memory above: the
	// CREATE is a no-op on an upgrade, so the inline agent_id never lands and
	// the composite index below fails with "no such column: agent_id".
	ensureColumn(db, "memory_edges", "agent_id");
	dropIndexMissingColumn(db, "idx_edges_triple", "agent_id");
	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_triple
		ON memory_edges(source_key, target_key, relation, agent_id) WHERE deleted = 0
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_edges_source ON memory_edges(source_key) WHERE deleted = 0
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_edges_target ON memory_edges(target_key) WHERE deleted = 0
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS connector_handles (
			id            TEXT PRIMARY KEY,
			server_name   TEXT NOT NULL,
			event_name    TEXT NOT NULL,
			event_args    TEXT NOT NULL,
			delivery_mode TEXT NOT NULL,
			cursor        TEXT,
			task_id       TEXT,
			created_at    TEXT NOT NULL,
			deleted       INTEGER NOT NULL DEFAULT 0,
			modified_at   TEXT NOT NULL
		) STRICT
	`);

	// webhooks (synced) — HMAC-authenticated HTTP endpoints that trigger agent tasks
	db.run(`
		CREATE TABLE IF NOT EXISTS webhooks (
			id               TEXT PRIMARY KEY,
			name             TEXT NOT NULL,
			secret           TEXT NOT NULL,
			signature_format TEXT NOT NULL DEFAULT 'github',
			description      TEXT,
			task_id          TEXT NOT NULL,
			thread_id        TEXT NOT NULL,
			created_at       TEXT NOT NULL,
			deleted          INTEGER NOT NULL DEFAULT 0,
			modified_at      TEXT NOT NULL
		) STRICT
	`);

	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_webhooks_name
		ON webhooks(name) WHERE deleted = 0
	`);

	// rss_feeds (synced) — polled RSS/Atom feeds that trigger agent tasks.
	// Mirrors the webhook three-row pattern (feed row + delivery thread + event
	// task with trigger_spec `rss:<name>`), but items are PULLED by the
	// leader-gated poller in @bound/platforms rather than pushed over HTTP.
	// `seen_guids` is the durable dedup cursor (JSON array, newest last, capped)
	// — relay_inbox idempotency keys are pruned with the inbox, so seen-state
	// must live on the synced row to survive leader failover. `last_polled_at`
	// and `last_error` record the outcome of the latest poll (#1120) so a broken
	// feed is distinguishable from a quiet one.
	db.run(`
		CREATE TABLE IF NOT EXISTS rss_feeds (
			id                    TEXT PRIMARY KEY,
			name                  TEXT NOT NULL,
			url                   TEXT NOT NULL,
			description           TEXT,
			poll_interval_seconds INTEGER NOT NULL DEFAULT 900,
			seen_guids            TEXT,
			task_id               TEXT NOT NULL,
			thread_id             TEXT NOT NULL,
			created_at            TEXT NOT NULL,
			deleted               INTEGER NOT NULL DEFAULT 0,
			modified_at           TEXT NOT NULL,
			last_polled_at        TEXT,
			last_error            TEXT
		) STRICT
	`);

	// #1120: existing installs gain the poll-status columns; peers on an older
	// schema drop the unknown columns on apply (reducers keep only known columns).
	ensureColumn(db, "rss_feeds", "last_polled_at");
	ensureColumn(db, "rss_feeds", "last_error");

	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_rss_feeds_name
		ON rss_feeds(name) WHERE deleted = 0
	`);

	// checks (synced) — zero-LLM scheduled pre-checks that trigger agent tasks.
	// Same three-row pattern as rss_feeds (check row + delivery thread + event
	// task with trigger_spec `check:<name>`). The leader-gated check runner in
	// @bound/platforms runs `command` in the unkernel sandbox on its cadence and
	// writes a passive `check_intake` durable-work row only when `trigger_mode`
	// fires. `last_run_at` is the cluster-wide cadence anchor and
	// `last_output_hash` the on_change cursor; both live on the synced row so a
	// failed-over leader neither double-runs a slot nor re-seeds.
	db.run(`
		CREATE TABLE IF NOT EXISTS checks (
			id               TEXT PRIMARY KEY,
			name             TEXT NOT NULL,
			description      TEXT,
			command          TEXT NOT NULL,
			interval_seconds INTEGER NOT NULL DEFAULT 300,
			timeout_seconds  INTEGER NOT NULL DEFAULT 60,
			trigger_mode     TEXT NOT NULL DEFAULT 'on_nonzero',
			last_output_hash TEXT,
			last_run_at      TEXT,
			last_exit_code   INTEGER,
			last_error       TEXT,
			last_fired_at    TEXT,
			task_id          TEXT NOT NULL,
			thread_id        TEXT NOT NULL,
			created_at       TEXT NOT NULL,
			deleted          INTEGER NOT NULL DEFAULT 0,
			modified_at      TEXT NOT NULL,
			paused           INTEGER NOT NULL DEFAULT 0
		) STRICT
	`);

	// paused (#491): an operator-paused check stays defined but the runner skips
	// it. ensureColumn so existing installs gain it; peers on an older schema
	// drop the unknown column on apply (reducers keep only known columns).
	ensureColumn(db, "checks", "paused", "INTEGER NOT NULL DEFAULT 0");

	db.run(`
		CREATE UNIQUE INDEX IF NOT EXISTS idx_checks_name
		ON checks(name) WHERE deleted = 0
	`);

	// client_sessions (synced) — tracks which host holds the live WS
	// connection (boundless / external BoundClient) subscribed to a thread, so
	// notify/introspect wakeups can be routed to the host that can actually
	// supply the thread's client tools. See invariant #21 (client-session
	// affinity) and issue #91.
	db.run(`
		CREATE TABLE IF NOT EXISTS client_sessions (
			id            TEXT PRIMARY KEY,
			connection_id TEXT NOT NULL,
			thread_id     TEXT NOT NULL,
			site_id       TEXT NOT NULL,
			client_tools  TEXT,
			satellite_ref TEXT,
			satellite_meta TEXT,
			created_at    TEXT NOT NULL,
			deleted       INTEGER NOT NULL DEFAULT 0,
			modified_at   TEXT NOT NULL
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_client_sessions_thread
		ON client_sessions(thread_id) WHERE deleted = 0
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_client_sessions_connection
		ON client_sessions(connection_id) WHERE deleted = 0
	`);

	// mcp_auth_challenges (synced, LWW) — an unmet OAuth authorization
	// demand for an http MCP server (MCP OAuth RFC
	// docs/design/specs/2026-09-21-mcp-oauth.md, §5, R-MO6/R-MO9). Challenge
	// identity is one deterministic row per (owning site_id, MCP server name).
	// The row carries the DEMAND (server URL, scope demand, currently-granted
	// scopes, resource_metadata hint, client_id) — never a secret (R-MO7): no
	// client_secret, PKCE verifier, authorization code, or token. `status`
	// transitions are owner-only and guarded/terminal-wins (R-MO8a) — see
	// repositories/mcp-auth-challenges.ts and docs/design/sync-protocol.md.
	// No expiry column (R-MO8): staleness is authorization-server-owned.
	db.run(`
		CREATE TABLE IF NOT EXISTS mcp_auth_challenges (
			id                     TEXT PRIMARY KEY,
			server_name            TEXT NOT NULL,
			owning_site_id         TEXT NOT NULL,
			server_url             TEXT NOT NULL,
			scope_demand           TEXT NOT NULL,
			granted_scopes         TEXT NOT NULL,
			resource_metadata_hint TEXT,
			client_id              TEXT,
			status                 TEXT NOT NULL,
			failure_reason         TEXT,
			deleted                INTEGER NOT NULL DEFAULT 0,
			modified_at            TEXT NOT NULL
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_mcp_auth_challenges_status
		ON mcp_auth_challenges(status) WHERE deleted = 0
	`);

	// Routing preferences (synced, LWW) — cluster-wide model-routing
	// preferences split into three independently-editable STRICT tables so
	// row-level LWW resolves concurrent edits to different models/routes/aliases
	// cleanly (2026-11-21-model-routing.md §4.2, R-RT5). No foreign keys
	// (invariant #20): a route_order / drain / alias entry may reference a
	// RouteId or logical model not yet (or no longer) advertised — such rows are
	// retained as dormant no-ops (§6.3) rather than rejected or cascaded.
	//
	// model_routing_rules: per-logical-model route priority (route_order, a JSON
	// RouteId[]) and refusal-fallback override (fallback_policy, a JSON
	// ModelFallbackPolicy). Both fields co-reside on one row keyed by
	// logical_model, so concurrent edits to either field of the same model
	// resolve at row granularity (last full-row write wins).
	db.run(`
		CREATE TABLE IF NOT EXISTS model_routing_rules (
			logical_model   TEXT PRIMARY KEY,
			route_order     TEXT,
			fallback_policy TEXT,
			deleted         INTEGER NOT NULL DEFAULT 0,
			modified_at     TEXT NOT NULL
		) STRICT
	`);

	// route_drains: operator drains keyed by RouteId. A drained route is excluded
	// from all normal candidate lists and half-open trials until the operator
	// re-enables it (§6.2). Automatic health transitions never touch this table.
	db.run(`
		CREATE TABLE IF NOT EXISTS route_drains (
			route_id    TEXT PRIMARY KEY,
			drained_at  TEXT NOT NULL,
			reason      TEXT,
			deleted     INTEGER NOT NULL DEFAULT 0,
			modified_at TEXT NOT NULL
		) STRICT
	`);

	// model_aliases: cluster-global alias overrides keyed by provider_key
	// (`${provider}:${provider_model_id}`). logical_model may be null to keep a
	// provider model deliberately ungrouped (§4.2).
	db.run(`
		CREATE TABLE IF NOT EXISTS model_aliases (
			provider_key  TEXT PRIMARY KEY,
			logical_model TEXT,
			deleted       INTEGER NOT NULL DEFAULT 0,
			modified_at   TEXT NOT NULL
		) STRICT
	`);

	// credentials (synced, credential-generation reducer) — envelope-encrypted
	// replicated credentials (docs/design/specs/2026-12-07-replicated-credential-store.md
	// §4.1). Only XChaCha20-Poly1305 ciphertext is stored (R-CS1); tombstones carry
	// empty ciphertext/nonce/key_id (R-CS12). Conflicts resolve on
	// (generation, modified_at, updated_by), never modified_at alone (R-CS27).
	db.run(`
		CREATE TABLE IF NOT EXISTS credentials (
			id                 TEXT PRIMARY KEY,
			kind               TEXT NOT NULL,
			scope_type         TEXT NOT NULL,
			scope_id           TEXT NOT NULL,
			ciphertext         TEXT NOT NULL,
			nonce              TEXT NOT NULL,
			key_id             TEXT NOT NULL,
			generation         INTEGER NOT NULL DEFAULT 1,
			updated_by         TEXT NOT NULL,
			refresh_owner      TEXT,
			expires_at         TEXT,
			status             TEXT NOT NULL DEFAULT 'active',
			last_refreshed_at  TEXT,
			last_error         TEXT,
			created_at         TEXT NOT NULL,
			modified_at        TEXT NOT NULL,
			deleted            INTEGER NOT NULL DEFAULT 0
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_credentials_scope
		ON credentials(scope_type, scope_id) WHERE deleted = 0
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_credentials_refresh
		ON credentials(refresh_owner, status, expires_at)
		WHERE deleted = 0 AND kind = 'oauth_bundle'
	`);

	// Migration: if old seq-based table exists, migrate to HLC-based table
	migrateChangeLogToHlc(db);

	db.run(`
		CREATE TABLE IF NOT EXISTS change_log (
			hlc        TEXT PRIMARY KEY,
			table_name TEXT NOT NULL,
			row_id     TEXT NOT NULL,
			site_id    TEXT NOT NULL,
			timestamp  TEXT NOT NULL,
			row_data   TEXT NOT NULL
		) STRICT
	`);

	// Migration: if old INTEGER cursors exist, migrate to TEXT HLC cursors
	migrateSyncStateToHlc(db);

	db.run(`
		CREATE TABLE IF NOT EXISTS sync_state (
			peer_site_id   TEXT PRIMARY KEY,
			last_received  TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			last_sent      TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			last_confirmed TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000',
			last_sync_at   TEXT,
			sync_errors    INTEGER DEFAULT 0
		) STRICT
	`);

	// This local record outlives sockets and sync_state cursor resets. Only a
	// verified recovery protocol may retire it; do not cascade cursor deletion.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_obligations (
			peer_site_id       TEXT PRIMARY KEY,
			first_missed_hlc   TEXT NOT NULL,
			pruned_through_hlc TEXT NOT NULL CHECK (pruned_through_hlc >= first_missed_hlc)
		) STRICT
	`);

	// Incoming changes this host could not store because a different row holds a
	// unique value (#933). Unlike the diagnostics below, these rows are authority:
	// no acknowledgement to the peer may reach the first one.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_replay_holes (
			peer_site_id         TEXT NOT NULL,
			incoming_hlc         TEXT NOT NULL,
			table_name           TEXT NOT NULL,
			row_id               TEXT NOT NULL,
			incoming_modified_at TEXT,
			first_seen_at        TEXT NOT NULL,
			PRIMARY KEY (peer_site_id, incoming_hlc)
		) STRICT
	`);
	db.run(
		"CREATE INDEX IF NOT EXISTS idx_sync_replay_holes_row ON sync_replay_holes (table_name, row_id)",
	);

	// Diagnostics are local and independent of cursors and obligations.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_conflicts (
			peer_site_id  TEXT NOT NULL,
			table_name    TEXT NOT NULL,
			row_key       TEXT,
			reason        TEXT NOT NULL CHECK (reason IN (
				'schema-mismatch', 'secondary-unique-conflict', 'credential-version-conflict',
				'append-only-conflict', 'row-constraint-conflict', 'invalid-row-image'
			)),
			first_seen_at TEXT NOT NULL,
			UNIQUE (peer_site_id, table_name, row_key, reason)
		) STRICT
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_conflict_overflow (
			peer_site_id TEXT NOT NULL,
			table_name TEXT NOT NULL,
			reason TEXT NOT NULL CHECK (reason IN (
				'schema-mismatch', 'secondary-unique-conflict', 'credential-version-conflict',
				'append-only-conflict', 'row-constraint-conflict', 'invalid-row-image'
			)),
			lowest_key TEXT,
			highest_key TEXT,
			keyless INTEGER NOT NULL CHECK (keyless IN (0, 1)),
			first_seen_at TEXT NOT NULL,
			PRIMARY KEY (peer_site_id, table_name, reason),
			CHECK ((lowest_key IS NULL) = (highest_key IS NULL)),
			CHECK (lowest_key <= highest_key),
			CHECK (highest_key IS NOT NULL OR keyless = 1)
		) STRICT
	`);
	// Widen only the local diagnostic reason constraint; preserve existing details
	// and overflow intervals across upgrades. These tables never enter the outbox.
	db.transaction(() => {
		for (const table of ["sync_recovery_conflicts", "sync_recovery_conflict_overflow"] as const) {
			const schema = db
				.query<{ sql: string }, [string]>(
					"SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
				)
				.get(table)!;
			if (schema.sql.includes("'source-row-too-large'")) continue;
			db.run(`ALTER TABLE ${table} RENAME TO ${table}_old`);
			db.run(
				schema.sql.replace(
					"'invalid-row-image'",
					"'invalid-row-image', 'source-row-too-large'" +
						(schema.sql.includes("'resident-row-too-large'")
							? ""
							: ", 'resident-row-too-large', 'resident-read-budget'"),
				),
			);
			db.run(`INSERT INTO ${table} SELECT * FROM ${table}_old`);
			db.run(`DROP TABLE ${table}_old`);
		}
	}).immediate();
	db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_recovery_conflicts_keyless
		ON sync_recovery_conflicts (peer_site_id, table_name, reason) WHERE row_key IS NULL`);

	// One sanitized local verification failure per peer; never part of a recovery proof.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_verification_failures (
			peer_site_id TEXT PRIMARY KEY,
			reason TEXT NOT NULL CHECK (reason IN (
				'deadline-exceeded', 'cancelled', 'schema-mismatch', 'invalid-row-image',
				'unsupported-digest-version', 'read-failed'
			))
		) STRICT
	`);

	// Retain the timeout revision after deletion so a verifier on another
	// connection can detect a reset even when the diagnostic is absent again.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_timeout_epochs (
			peer_site_id TEXT PRIMARY KEY,
			epoch INTEGER NOT NULL
		) STRICT
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS bump_recovery_timeout_epoch_on_delete
		AFTER DELETE ON sync_recovery_verification_failures
		WHEN OLD.reason = 'deadline-exceeded'
		BEGIN
			INSERT INTO sync_recovery_timeout_epochs VALUES (OLD.peer_site_id, 1)
			ON CONFLICT (peer_site_id) DO UPDATE SET epoch = epoch + 1;
		END
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS bump_recovery_timeout_epoch_on_replace
		AFTER UPDATE OF reason ON sync_recovery_verification_failures
		WHEN OLD.reason = 'deadline-exceeded' AND NEW.reason <> OLD.reason
		BEGIN
			INSERT INTO sync_recovery_timeout_epochs VALUES (OLD.peer_site_id, 1)
			ON CONFLICT (peer_site_id) DO UPDATE SET epoch = epoch + 1;
		END
	`);

	// Local retry budget bound to both endpoints of the current gap. Keep legacy
	// timeout diagnostics separate: they have no retry schedule.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_retry (
			peer_site_id TEXT PRIMARY KEY,
			first_missed_hlc TEXT NOT NULL,
			pruned_through_hlc TEXT NOT NULL,
			reason TEXT NOT NULL CHECK (reason IN ('digest-mismatch', 'read-failed', 'cancelled')),
			failure_count INTEGER NOT NULL CHECK (failure_count BETWEEN 0 AND 7),
			failed_at_ms INTEGER NOT NULL,
			receipt_started_at_ms INTEGER
		) STRICT
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS clear_recovery_retry_on_gap_update
		AFTER UPDATE OF first_missed_hlc, pruned_through_hlc ON sync_recovery_obligations
		WHEN OLD.first_missed_hlc <> NEW.first_missed_hlc OR OLD.pruned_through_hlc <> NEW.pruned_through_hlc
		BEGIN DELETE FROM sync_recovery_retry WHERE peer_site_id = OLD.peer_site_id; END
	`);
	db.run(`
		CREATE TRIGGER IF NOT EXISTS clear_recovery_retry_on_gap_delete
		AFTER DELETE ON sync_recovery_obligations
		BEGIN DELETE FROM sync_recovery_retry WHERE peer_site_id = OLD.peer_site_id; END
	`);

	// The receiving spoke's last page-transfer observation. Never a cursor or proof.
	db.run(`
		CREATE TABLE IF NOT EXISTS sync_recovery_transfer (
			peer_site_id TEXT PRIMARY KEY,
			first_missed_hlc TEXT NOT NULL,
			pruned_through_hlc TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN (
				'waiting', 'transferring', 'complete', 'stale-gap', 'invalid-sequence',
				'not-admitted', 'row-too-large', 'invalid-row-image', 'schema-mismatch',
				'read-failed', 'apply-failed', 'resident-row-too-large', 'resident-read-budget',
				'timeout', 'send-refused', 'credentials-changed', 'disconnected', 'interrupted',
				'accepted', 'proof-local-deadline', 'proof-read-failed', 'proof-blocked',
				'proof-digest-mismatch', 'proof-refused', 'proof-timeout'
			))
		) STRICT
	`);
	// Obligations are hub-local; transfer observations are spoke-local. Neither
	// trigger could observe the remote obligation being retired.
	db.run("DROP TRIGGER IF EXISTS clear_recovery_transfer_on_gap_update");
	db.run("DROP TRIGGER IF EXISTS clear_recovery_transfer_on_gap_delete");
	// Atomically widen the local CHECK, retaining observations and explicit indexes.
	// A startup interruption rolls back the entire rebuild; the next startup retries.
	db.transaction(() => {
		const table = "sync_recovery_transfer";
		const schema = db
			.query<{ sql: string }, [string]>(
				"SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?",
			)
			.get(table)!;
		if (schema.sql.includes("'proof-timeout'")) return;
		const indexes = db
			.query<{ sql: string }, [string]>(
				"SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL",
			)
			.all(table);
		db.run(`ALTER TABLE ${table} RENAME TO ${table}_old`);
		db.run(
			schema.sql.replace(
				"'interrupted'",
				"'interrupted', 'accepted', 'proof-local-deadline', 'proof-read-failed', 'proof-blocked', 'proof-digest-mismatch', 'proof-refused', 'proof-timeout'",
			),
		);
		db.run(`INSERT INTO ${table} SELECT * FROM ${table}_old`);
		db.run(`DROP TABLE ${table}_old`);
		for (const index of indexes) db.run(index.sql);
	}).immediate();

	// last_confirmed column migration (idempotent — ignore if column already
	// exists). Distinct from last_sent (optimistic) and last_received (inbound):
	// last_confirmed is the peer-acknowledged watermark, advanced ONLY on
	// changelog_ack, and is the sole anchor authority for delegation range
	// segments (R-UD7/R-UD11). See docs/design/specs/2026-06-29-unified-delegation.md.
	try {
		db.run(
			"ALTER TABLE sync_state ADD COLUMN last_confirmed TEXT NOT NULL DEFAULT '0000-00-00T00:00:00.000Z_0000_0000'",
		);
	} catch {
		/* already exists */
	}

	db.run(`
		CREATE TABLE IF NOT EXISTS host_meta (
			key   TEXT PRIMARY KEY,
			value TEXT NOT NULL
		) STRICT
	`);

	// local_flags (non-replicated, local-only): per-host one-way lifecycle
	// markers that must NOT sync. A spoke that drops its legacy relay tables
	// (slice 4E gated drop) records the fact here so every legacy code path can
	// early-return instead of touching a table that no longer exists on THIS
	// host. Distinct from host_meta (reserved for site_id/HLC bootstrap identity)
	// so the flag namespace stays independent of bootstrap identity.
	db.run(`
		CREATE TABLE IF NOT EXISTS local_flags (
			key        TEXT PRIMARY KEY,
			value      TEXT NOT NULL,
			set_at     TEXT NOT NULL
		) STRICT
`);

	// Release N+1 startup refusal: a host reaching this binary with a legacy
	// relay table that still holds LIVE rows never released the release-N
	// drain-and-drop gate (slice 4E). "tables empty after drain" can fail to hold
	// for reasons other than skipping the migration — most importantly rows
	// addressed to a peer that went offline or was never upgraded can never
	// deliver, so the gate never releases even though the host ran release N for
	// days. Refuse only when LIVE work is present; classify each row so
	// contractually-dead residue (expired or already-delivered/-processed) never
	// bricks the boot. Probe sqlite_master raw so this check has no dependency on
	// the (deleted) row types. `table` is a compile-time literal, not user input,
	// so interpolating it into COUNT(*) is safe (invariant #4).
	//
	// This is a BOOT-SAFETY gate, so the classification is conservative: a row is
	// dropped only when it is PROVABLY consumed or PROVABLY validly-expired.
	// Everything else — NULL/malformed expires_at, NULL delivered/processed, any
	// row the two safe buckets can't claim — counts as LIVE and refuses. That
	// remainder is computed arithmetically (live = total - consumed - expired)
	// rather than by a third predicate, which guarantees the buckets are
	// exhaustive and always sum to total.
	//
	// SHARED PREDICATES — the classifier and the advertised inspection SQL are
	// built from ONE set of SQL-fragment constants per table so they cannot
	// drift (objection 1): whatever the classifier counted live is EXACTLY what
	// the operator's inspection query returns. The two provably-safe buckets,
	// matching how the rest of the codebase treats these columns (delivered/
	// processed are the consumed flags; expires_at is an ISO 8601 string):
	//   consumed: COALESCE(<flag> IN (1, '1'), 0)
	//   expired:  COALESCE(<flag> = 0, 0) AND expires_at IS NOT NULL
	//             AND expires_at GLOB <full ISO shape> AND datetime(expires_at)
	//             IS NOT NULL AND expires_at <= now
	//   live:     NOT (consumed) AND NOT (expired)   -- the exact complement
	// Both safe fragments are COALESCE-wrapped so they are TOTAL (never NULL):
	// a NULL flag makes `IN (1,'1')` and `= 0` yield NULL, and `NOT NULL` is
	// NULL, which would drop the row from the complement WHERE clause while the
	// arithmetic remainder still counted it live — the exact obj-1 drift. With
	// COALESCE(...,0) a NULL flag is `not provably consumed` and `not provably
	// expired`, so it lands in live from BOTH the arithmetic count and the
	// complement SQL. Verified: the buckets are mutually exclusive (a consumed
	// row has flag != 0, failing expired's `= 0` guard), so live counted
	// arithmetically equals COUNT(* WHERE liveFrag).
	//
	// CONSUMED is a PROVEN marker, not `!= 0` (objection 3): release-N code wrote
	// integer 1 to delivered/processed. On a hand-migrated NON-STRICT legacy
	// table, `<flag> != 0` treats '' and 'garbage' as consumed (both compare
	// != 0 TRUE under SQLite affinity), silently dropping live work. `IN (1, '1')`
	// accepts only the value release N actually wrote (integer 1; '1' for a
	// non-STRICT table whose affinity stored text). 0 / NULL / '' / 'garbage' /
	// 2 / -1 are NOT provably consumed → fall through to expired-or-live.
	//
	// EXPIRED requires a FULL ISO shape, not a date-shaped prefix (objection 2):
	// the GLOB spans year through seconds so '2026-01-01Tgarbage' is rejected,
	// and `datetime(expires_at) IS NOT NULL` uses SQLite's own parser to reject
	// semantically-invalid instants the GLOB can't catch ('2026-99-99T00:00:00',
	// '0000-00-00T00:00:00' both parse to NULL — verified empirically, so no
	// year floor is needed). `datetime()` normalizes an out-of-range day like
	// '2026-02-31' to a real instant, which is acceptable: it is a genuine past
	// timestamp SQLite accepts, so dropping it is correct. SQLite subtleties this
	// defends against: `NULL > x` / `NULL <= x` both evaluate NULL (a NULL
	// expires_at falls to neither safe bucket → live), and `'' <= nowIso` /
	// `'garbage' <= nowIso` are TRUE under string comparison (the GLOB + parse
	// guards keep malformed timestamps out of expired → live). An expired relay
	// row is contractually dead — the requester's await timed out long ago; the
	// TTL is the delivery contract. A delivered/processed row is consumed. Either
	// is safe to drop.
	const nowIso = new Date().toISOString();
	for (const table of ["relay_outbox", "relay_inbox"] as const) {
		const exists = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
		if (!exists) continue; // already dropped (4E) — the healthy N→N+1 path
		const consumedCol = table === "relay_outbox" ? "delivered" : "processed";
		// Full ISO-8601 shape: year through seconds. Rejects date-shaped prefixes
		// ('2026-01-01Tgarbage') that a year-through-'T' GLOB would wrongly accept.
		// Paired with datetime()-parse below to reject semantically-invalid instants
		// the shape alone can't catch ('2026-99-99T00:00:00', '0000-00-00T00:00:00').
		const isoShapeGlob =
			"[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]*";
		// SHARED FRAGMENTS (objection 1): one definition each, reused verbatim by the
		// classifier aggregate AND the advertised inspection SQL so they cannot drift.
		// COALESCE(...,0) makes each safe fragment TOTAL (never NULL) so `NOT (...)`
		// in liveFrag is well-defined for NULL flags — see the block comment above.
		// The GLOB literal and nowIso are interpolated (not bound) because the same
		// text must appear inside both the aggregate CASEs and the standalone
		// inspection SQL string handed to the operator; both are compile-time-shaped
		// (the GLOB is a constant, nowIso is an ISO string from Date, consumedCol is a
		// literal), so no user input reaches the SQL (invariant #4).
		const consumedFrag = `COALESCE(${consumedCol} IN (1, '1'), 0)`;
		const expiredFrag = `COALESCE(${consumedCol} = 0, 0) AND expires_at IS NOT NULL AND expires_at GLOB '${isoShapeGlob}' AND datetime(expires_at) IS NOT NULL AND datetime(expires_at) <= datetime('${nowIso}')`;
		const liveFrag = `NOT (${consumedFrag}) AND NOT (${expiredFrag})`;
		const { total, consumed, expired } = db
			.query(
				`SELECT
					COUNT(*) AS total,
					SUM(CASE WHEN ${consumedFrag} THEN 1 ELSE 0 END) AS consumed,
					SUM(CASE WHEN ${expiredFrag} THEN 1 ELSE 0 END) AS expired
				FROM ${table}`,
			)
			.get() as {
			total: number;
			consumed: number;
			expired: number;
		};
		// Exhaustive remainder: any row the two provably-safe buckets can't claim is
		// unsafe to drop and refuses. Guarantees live + expired + consumed == total.
		const live = total - consumed - expired;
		if (live > 0) {
			const consumedLabel = table === "relay_outbox" ? "delivered" : "processed";
			// Per-table inspection SQL and diagnosis wording. relay_outbox rows are
			// addressed to a (possibly-offline) target peer; relay_inbox rows are
			// local received-but-unprocessed work the release-N binary would have
			// consumed. The column lists match the verified release-N table shapes
			// (outbox: target_site_id/created_at; inbox: source_site_id/received_at) —
			// a shared list naming outbox columns would error against relay_inbox.
			const inspectCols =
				table === "relay_outbox"
					? `${consumedCol}, kind, target_site_id, created_at, expires_at`
					: `${consumedCol}, kind, source_site_id, received_at, expires_at`;
			// WHERE liveFrag is the SAME shared fragment the classifier counted with, so
			// the operator query returns EXACTLY the ${live} rows the count named — not
			// the round-2 `${consumedCol} = 0 AND expires_at > now`, which excluded every
			// indeterminate live row (NULL/malformed expires_at, NULL flag) and could
			// return zero while the message reported live > 0 (objection 1).
			const inspectSql = `SELECT ${inspectCols} FROM ${table} WHERE ${liveFrag};`;
			const diagnosis =
				table === "relay_outbox"
					? `most plausibly because these rows are addressed to a peer that is offline or was never upgraded, so "tables empty after drain" never held`
					: 'these are local received-but-unprocessed relay work items that the release-N binary would have consumed, so "tables empty after drain" never held';
			const remedies =
				table === "relay_outbox"
					? "Two remedies: (a) roll back to the release-N binary (hasDroppedLegacyRelayTables / commit 5aaecbd3) ONLY if the target peer(s) can come back online to drain these rows; or (b) if they are addressed to a permanently-gone peer, manually export/delete the live rows (they can never deliver) and restart this binary, which will then drop the empty table cleanly."
					: "Two remedies: (a) roll back to the release-N binary (hasDroppedLegacyRelayTables / commit 5aaecbd3) so it can consume these local rows before upgrading; or (b) if this work is no longer wanted, manually export/delete the live rows and restart this binary, which will then drop the empty table cleanly.";
			throw new Error(
				`Refusing to start: legacy relay table "${table}" still holds ${live} live row(s) (undelivered/unprocessed, or of indeterminate state, AND not validly expired), plus ${expired} expired and ${consumed} ${consumedLabel} residue (${total} total). This host did not complete the release-N drain-and-drop migration (slice 4E) — ${diagnosis}. Inspect the live rows:\n  ${inspectSql}\n${remedies}`,
			);
		}
		// No live rows: either empty, or only contractually-dead residue (expired
		// and/or consumed). Both are safe. Log one structured warning naming the
		// per-table breakdown, then drop — N+1 never creates these tables, so there
		// is no create block to contend with.
		if (total > 0) {
			const consumedLabel = table === "relay_outbox" ? "delivered" : "processed";
			console.warn(
				`[schema] dropping legacy ${table}: ${total} row(s), all expired/${consumedLabel} residue (${expired} expired, ${consumed} ${consumedLabel}); no live work — safe to drop.`,
			);
		}
		db.run(`DROP TABLE IF EXISTS ${table}`);
	}

	// relay_outbox / relay_inbox were retired at release N+1 — never created here.
	// The durable_work spool (below) is the sole store; the startup refusal above
	// guards a host that reached this binary with populated legacy tables.
	// relay_cycles (retained telemetry) is created unconditionally below.

	applyDurableWorkSchema(db);
	applyExternalWakeTurnsRetention(db);
	applyExternalWakeSendsRetention(db);
	// R-ET113: erasures from any writer are recorded for the external-wake drain.
	applyExternalWakeErasuresSchema(db);
	db.run(`
		CREATE TABLE IF NOT EXISTS relay_cycles (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			direction TEXT NOT NULL,
			peer_site_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			delivery_method TEXT NOT NULL,
			latency_ms INTEGER,
			expired INTEGER NOT NULL DEFAULT 0,
			success INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_relay_cycles_created
		ON relay_cycles(created_at)
	`);

	// mcp_auth_waiters (non-replicated, local-only): a requester's durable
	// record that a thread is waiting on an MCP OAuth challenge to reach a
	// terminal status (MCP OAuth RFC docs/design/specs/2026-09-21-mcp-oauth.md
	// §7, R-MO15/R-MO16b). Requester-LOCAL — the requester consumes its own
	// record — so it never syncs (invariant #3 lane); the challenge row itself is
	// the only synced artifact. Keyed by (challenge_id, thread_id): a second
	// settle for the same pair UPSERTs (INSERT OR REPLACE), never appends, so a
	// re-driven settle leaves exactly one record. The boot sweep (R-MO16b) reads
	// unconsumed rows; `consumed_at` fences a wake to exactly-once.
	db.run(`
		CREATE TABLE IF NOT EXISTS mcp_auth_waiters (
			challenge_id TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			consumed_at TEXT,
			PRIMARY KEY (challenge_id, thread_id)
		) STRICT
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_mcp_auth_waiters_challenge
		ON mcp_auth_waiters(challenge_id)
	`);

	// snapshot_applied_rows (non-replicated, local-only): provenance markers for
	// rows written by the snapshot / row-pull apply path (`applySnapshotRows`),
	// which legitimately lands synced rows without a local change_log entry.
	// The outbox audit exempts a row only while its current `modified_at` still
	// matches the recorded image, so a later raw write that advances
	// `modified_at` without going through the outbox is still flagged.
	db.run(`
		CREATE TABLE IF NOT EXISTS snapshot_applied_rows (
			table_name TEXT NOT NULL,
			row_id TEXT NOT NULL,
			modified_at TEXT,
			PRIMARY KEY (table_name, row_id)
		) STRICT
	`);

	// stream_id column migration (idempotent — ignore if column already exists).
	// relay_outbox/relay_inbox were retired at release N+1; relay_cycles is
	// retained telemetry and always migrated.
	try {
		db.run("ALTER TABLE relay_cycles ADD COLUMN stream_id TEXT");
	} catch {
		/* already exists */
	}

	// relay_outbox/relay_inbox stream indexes were retired at release N+1.

	// trace_context column migrations for the legacy relay tables were retired at
	// release N+1 (the tables no longer exist).

	// #93: link an advisory to the thread it originated from so the web UI can
	// navigate operators straight to the source conversation. Idempotent — older
	// databases gain the column on next startup; existing rows default to NULL.
	try {
		db.run("ALTER TABLE advisories ADD COLUMN thread_id TEXT");
	} catch {
		/* already exists */
	}

	// #192: record advisory outcome provenance. `resolved_by` stamps the actor
	// that changed state ("agent" for the advisory tool, an operator user id for
	// the web path); `resolution_note` carries the required rationale/outcome for
	// the transition. Idempotent — older rows default to NULL.
	try {
		db.run("ALTER TABLE advisories ADD COLUMN resolved_by TEXT");
	} catch {
		/* already exists */
	}
	try {
		db.run("ALTER TABLE advisories ADD COLUMN resolution_note TEXT");
	} catch {
		/* already exists */
	}

	// #201: auxiliary-agent columns. All nullable — NULL means the main agent, so
	// every existing row keeps main-agent semantics and no behavior changes until
	// the aux tool starts writing them. Idempotent ALTERs (older DBs gain them on
	// next startup); STRICT tables accept nullable ADD COLUMN cleanly. No FK
	// clauses (invariant #20 — referential integrity by convention on synced
	// tables). Behavioral code identifies aux threads by `agent_id IS NOT NULL`,
	// never by `threads.interface`.
	//   - threads.agent_id / parent_thread_id: an aux conversation is a child
	//     thread carrying its identity and its dispatching parent.
	//   - semantic_memory.agent_id: the hard memory-namespace partition.
	//   - memory_edges.agent_id: load-bearing, not decorative. Edges reference
	//     source_key/target_key (key strings, not row ids), and namespacing
	//     semantic_memory moves key uniqueness from `key` to `(agent_id, key)`;
	//     without a namespace column on the edge, two aux' same-named keys are
	//     indistinguishable at the edge layer. One column IS the
	//     never-cross-namespaces rule, enforced by shape.
	for (const [table, col] of [
		["threads", "agent_id"],
		["threads", "parent_thread_id"],
		["semantic_memory", "agent_id"],
		["memory_edges", "agent_id"],
	] as const) {
		try {
			db.run(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`);
		} catch {
			/* already exists */
		}
	}

	// Add platform_ids column to users (replaces discord_id)
	try {
		db.run("ALTER TABLE users ADD COLUMN platform_ids TEXT");
	} catch {
		/* already exists */
	}
	// Migrate existing discord_id values → platform_ids JSON {"discord":"<id>"}
	// Safe to re-run: WHERE clause skips rows already migrated
	// Uses PRAGMA table_info to check if discord_id column still exists before migrating
	try {
		db.run(
			`UPDATE users
			 SET    platform_ids = json_object('discord', discord_id)
			 WHERE  discord_id IS NOT NULL
			   AND  platform_ids IS NULL`,
		);
	} catch {
		/* discord_id column doesn't exist (fresh install or already migrated) */
	}

	// Drop the discord index BEFORE dropping the column
	// (SQLite rejects DROP COLUMN on indexed columns)
	db.run("DROP INDEX IF EXISTS idx_users_discord");

	// Drop the discord_id column
	// (Requires SQLite 3.35.0+; Bun bundles 3.51.0)
	try {
		db.run("ALTER TABLE users DROP COLUMN discord_id");
	} catch {
		/* already dropped, or column does not exist on fresh install */
	}

	// R-DW14: synced binary capability, not local spool state. Existing hosts
	// gain the conservative false value until their next startup registration.
	ensureColumn(db, "hosts", "work_spool_capable", "INTEGER NOT NULL DEFAULT 0");

	// R-CS14: synced credential-store capability flag; hosts predating the
	// credential store read the conservative 0 until their next registration.
	ensureColumn(db, "hosts", "credentials_capable", "INTEGER NOT NULL DEFAULT 0");

	// #1112: synced capability flag for hosts whose every `tasks` write keeps the
	// per-row ordering keys. Hosts predating it read the conservative 0 until
	// their next registration, which keeps keyed task-row merging switched off.
	ensureColumn(db, "hosts", "task_row_keys_capable", "INTEGER NOT NULL DEFAULT 0");

	// #430: each host advertises its booted sync crypto status as
	// `{"suite": string, "pskPeers": string[]}` JSON (peer site ids with a
	// pre-shared key configured; never key material). NULL when sync is not
	// configured or the host predates the column.
	ensureColumn(db, "hosts", "sync_crypto", "TEXT");

	// #754: each supervised daemon advertises its `bound supervise` process as
	// `{"pid", "startedAt", "commit", "capabilities"}` JSON read from
	// supervisor.json at boot, so every host can tell a peer's stale supervisor.
	// NULL when unsupervised or the host predates the column.
	ensureColumn(db, "hosts", "supervisor", "TEXT");

	// Add platforms column to hosts
	try {
		db.run("ALTER TABLE hosts ADD COLUMN platforms TEXT");
	} catch {
		/* already exists */
	}

	// Add mcp_tool_annotations column to hosts (per-server, per-tool MCP-spec
	// annotations captured from listTools() — used by the agent retry policy
	// to look up target idempotency for relay-routed tool calls).
	// Shape: {[serverName]: {[toolName]: {idempotentHint?, readOnlyHint?}}}
	try {
		db.run("ALTER TABLE hosts ADD COLUMN mcp_tool_annotations TEXT");
	} catch {
		/* already exists */
	}

	// Full per-server MCP capability inventory (serverInfo from the initialize
	// handshake, tools with descriptions, prompts, resources) — the complete
	// surface a server exposes to agents. Rendered by the web UI's
	// Connections → MCP view.
	// Shape: {[serverName]: {serverInfo?, tools?, prompts?, resources?}}
	try {
		db.run("ALTER TABLE hosts ADD COLUMN mcp_capabilities TEXT");
	} catch {
		/* already exists */
	}

	// #120: record each node's build commit hash so `clusterinfo` can surface it,
	// letting agents reason about inconsistent cluster behavior across nodes
	// running different builds. Idempotent — older databases gain the column on
	// next startup; existing rows default to NULL until the host re-registers.
	try {
		db.run("ALTER TABLE hosts ADD COLUMN commit_hash TEXT");
	} catch {
		/* already exists */
	}

	// Invariant #21: client tool definitions sync with the session row so a
	// turn started on another host can offer and relay the session's tools.
	try {
		db.run("ALTER TABLE client_sessions ADD COLUMN client_tools TEXT");
	} catch {
		/* already exists */
	}

	// #547: each tool-bearing session carries its `name@host` satellite ref and
	// a JSON `{ cwd, os, shell }` descriptor so every host can route a
	// `target`-qualified client tool to the named session and render the roster.
	for (const column of ["satellite_ref", "satellite_meta"]) {
		try {
			db.run(`ALTER TABLE client_sessions ADD COLUMN ${column} TEXT`);
		} catch {
			/* already exists */
		}
	}

	// Add origin_thread_id column to tasks (tracks the conversation that scheduled the task,
	// separate from thread_id which is the execution thread)
	try {
		db.run("ALTER TABLE tasks ADD COLUMN origin_thread_id TEXT");
	} catch {
		/* already exists */
	}

	// system_prompt_addition column on tasks — persistent prompt injection for
	// event tasks (webhooks, scheduled), replacing ephemeral WS-only mechanism.
	// Read by scheduler and relay processor when building AgentLoopConfig.
	try {
		db.run("ALTER TABLE tasks ADD COLUMN system_prompt_addition TEXT");
	} catch {
		/* already exists */
	}

	// allow_fallback column on tasks — per-task opt-in to the logical model's
	// fallback chain when the primary model_hint is unresolvable
	// (2026-11-21-model-routing.md §6.3). Existing tasks default to opted out.
	ensureColumn(db, "tasks", "allow_fallback", "INTEGER NOT NULL DEFAULT 0");

	// owner_user_id column on tasks — the durable user identity a task runs as.
	// Set by every producer from a trusted caller (the scheduling thread's owner)
	// or the explicit system owner; never derived from a caller-supplied thread
	// id. Legacy rows stay NULL and are resolved fail-closed by the scheduler.
	ensureColumn(db, "tasks", "owner_user_id", "TEXT");

	// Ordering keys of a task row's two column groups (#1112, task-row-merge.ts).
	// No default and no backfill: a row written before them stays NULL, which the
	// keyed merge reads as epoch 0, and gets keys on its next write. Adding them
	// rewrites no row and logs nothing. Appended in the same order as CREATE.
	ensureColumn(db, "tasks", "settings_modified_at", "TEXT");
	ensureColumn(db, "tasks", "run_epoch", "INTEGER");
	ensureColumn(db, "tasks", "run_gen", "INTEGER");
	ensureColumn(db, "tasks", "run_gen_key", "TEXT");
	ensureColumn(db, "tasks", "run_modified_at", "TEXT");
	// #1085 R-ET174, §4.2: the wake of the run's current send and its route host, as JSON
	// `{wakeId, routeSiteId}`. NULL when no task wake is out. No default and no backfill.
	ensureColumn(db, "tasks", "external_wake", "TEXT");

	// deleted column on cluster_config — brings it under the soft-delete invariant
	// (invariant #2). Existing rows default to live (0). Writers soft-delete via
	// the standard UPDATE-deleted=1 path; live reads filter deleted = 0.
	try {
		db.run("ALTER TABLE cluster_config ADD COLUMN deleted INTEGER DEFAULT 0");
	} catch {
		/* already exists */
	}
	// Drop skills.status / retired_by / retired_reason (idempotent).
	// The `retire` operation and status filtering were removed; the only skill
	// states are live (deleted = 0) and tombstoned (deleted = 1), so these
	// three columns carry no information. On existing DBs they are dropped here;
	// fresh installs never create them (see the CREATE TABLE above). DDL only —
	// not a synced row write, so raw db.run is correct (cf. the discord_id drop).
	// None are indexed (the unique index is on `name`), so DROP COLUMN succeeds.
	// (Requires SQLite 3.35.0+; Bun bundles 3.51.0.)
	for (const col of ["status", "retired_by", "retired_reason"]) {
		try {
			db.run(`ALTER TABLE skills DROP COLUMN ${col}`);
		} catch {
			/* already dropped, or column does not exist on fresh install */
		}
	}

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_memory_modified ON semantic_memory(modified_at DESC)
	`);

	// #201: namespace-scoped lookups — dispatch resolves (agent_id, key), and
	// aux context injection filters by agent_id on every memory read.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_memory_agent_key
		ON semantic_memory(agent_id, key) WHERE deleted = 0
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_edges_agent ON memory_edges(agent_id) WHERE deleted = 0
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_tasks_last_run ON tasks(last_run_at DESC)
		WHERE deleted = 0 AND last_run_at IS NOT NULL
	`);

	// Relay idempotency: prevent duplicate UNDELIVERED outbox entries with the
	// same idempotency_key targeting the same site. Without this, a double-fired
	// Discord event (or any retry) can create duplicate intake/process relays
	// that spawn multiple concurrent agent loops for one user message.
	// The index is scoped to delivered = 0 so that delivered entries don't block
	// legitimate retries (e.g., filing the same Discord message again later).
	// Drop the old over-broad index (no delivered filter) if it exists, then
	// clean up pre-existing undelivered duplicates before creating the new one.
	// The relay_outbox idempotency-index rebuild and the relay_outbox/relay_inbox
	// cleanup indexes were retired at release N+1 (the tables no longer exist).

	// exit_code column on messages (tool_result exit status for UI error styling)
	try {
		db.run("ALTER TABLE messages ADD COLUMN exit_code INTEGER");
	} catch {
		/* already exists */
	}

	// metadata column on messages — opaque JSON property bag scoped to
	// platform connectors (e.g. Discord delivery-retry tombstones). Most of
	// the application treats this field as "does not exist." Platform-specific
	// code reads/writes it via readMessageMetadata / writeMessageMetadata.
	// Convention: platform writers prefix keys with their platform name
	// (discord_*, slack_*) to avoid collisions.
	try {
		db.run("ALTER TABLE messages ADD COLUMN metadata TEXT");
	} catch {
		/* already exists */
	}

	// #384: boot-time background tool orphan reaping
	// (listUnresolvedBackgroundToolPlaceholders) runs synchronously before the
	// event loop serves MCP connects. Without this partial index it scans every
	// live message row; created after the `metadata` ALTER so fresh and upgraded
	// databases both have the column it references.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_messages_background_placeholders
		ON messages(host_origin, id)
		WHERE deleted = 0 AND role = 'tool_result' AND json_extract(metadata, '$.background') = 1
	`);

	// #595/#620: deferred performance indexes (see DEFERRED_INDEXES). Built
	// inline unless boot asked to defer them on a large table.
	const deferred: string[] = [];
	for (const index of DEFERRED_INDEXES) {
		if (indexExists(db, index.name)) continue;
		if (
			options.deferLargeIndexes === true &&
			approximateRowCount(db, index.table) >= DEFERRED_INDEX_ROW_THRESHOLD
		) {
			deferred.push(index.name);
			continue;
		}
		db.run(index.sql);
	}

	// Performance indexes for scheduler task queries (run every tick)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_tasks_pending_schedule
		ON tasks(status, next_run_at)
		WHERE status = 'pending' AND deleted = 0 AND next_run_at IS NOT NULL
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_tasks_claimed_at
		ON tasks(claimed_at)
		WHERE deleted = 0 AND claimed_by IS NOT NULL
	`);

	db.run(`
		CREATE INDEX IF NOT EXISTS idx_tasks_running_heartbeat
		ON tasks(heartbeat_at)
		WHERE status = 'running' AND deleted = 0
	`);

	// Dispatch state lives in durable_work (`kind = 'dispatch_message'`). A host
	// upgrading from the retired local dispatch table drains its unconsumed rows
	// into the spool and drops it.
	migrateAndDropLegacyDispatchQueue(db);

	// Hierarchical memory: add tier column for retrieval priority classification
	try {
		db.run("ALTER TABLE semantic_memory ADD COLUMN tier TEXT DEFAULT 'default'");
	} catch {
		/* already exists */
	}

	// Partial index on tier for efficient tier-filtered queries (only non-deleted rows)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_memory_tier ON semantic_memory(tier)
		WHERE deleted = 0
	`);

	// Partial index for R-VC4 detail-tier retrieval (unbounded SELECT ordered by recency)
	// COVERING index: includes `key` column so planner can satisfy SELECT without table lookup
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_memory_detail_recency
			ON semantic_memory(last_accessed_at DESC, key)
			WHERE tier = 'detail' AND deleted = 0
	`);

	// Thread model hint: authoritative model preference for inference on this thread.
	// Replaces the heuristic of scanning messages.model_id for thread model resolution.
	try {
		db.run("ALTER TABLE threads ADD COLUMN model_hint TEXT");
	} catch {
		/* already exists */
	}

	// #480: input-derived summary cursor/coverage record (JSON). Nullable; the
	// sync reducer drops unknown columns, so older peers ignore it.
	try {
		db.run("ALTER TABLE threads ADD COLUMN summary_coverage TEXT");
	} catch {
		/* already exists */
	}

	// ── Edge graph normalization ─────────────────────────────────────────────────

	// Add context column to memory_edges (nullable free-text annotation)
	try {
		db.run("ALTER TABLE memory_edges ADD COLUMN context TEXT");
	} catch {
		/* already exists */
	}

	// Generate trigger SQL from canonical set — single source of truth.
	// Safety: CANONICAL_RELATIONS values are string literals defined in memory-relations.ts.
	// None contain single quotes, so interpolation into SQL string literals is safe.
	// If a value with a single quote were ever added to the set, the trigger CREATE
	// would fail loudly at startup (SQL syntax error), not silently inject.
	const canonicalList = CANONICAL_RELATIONS.map((r) => `'${r}'`).join(", ");
	const triggerMsg = `Invalid relation. Must be one of: ${CANONICAL_RELATIONS.join(", ")}. Use context column for bespoke phrasing.`;

	db.run(`
		CREATE TRIGGER IF NOT EXISTS memory_edges_canonical_relation_insert
		BEFORE INSERT ON memory_edges
		FOR EACH ROW WHEN NEW.relation NOT IN (${canonicalList})
		BEGIN SELECT RAISE(ABORT, '${triggerMsg}'); END
	`);

	db.run(`
		CREATE TRIGGER IF NOT EXISTS memory_edges_canonical_relation_update
		BEFORE UPDATE OF relation ON memory_edges
		FOR EACH ROW WHEN NEW.relation NOT IN (${canonicalList})
		BEGIN SELECT RAISE(ABORT, '${triggerMsg}'); END
	`);

	// ── FTS5 full-text search index for semantic_memory ─────────────────────────
	// Local-only index (NOT synced). Each node rebuilds from semantic_memory data.
	// Uses porter stemmer for morphological matching and unicode61 for non-ASCII.
	//
	// #201: agent_id is an UNINDEXED column used for namespace-scoped searches.
	// The triggers scope DELETE by (key, agent_id) so two namespaces using the
	// same key don't clobber each other's FTS5 entries.

	// #201: FTS5 virtual tables do NOT support ALTER TABLE ADD COLUMN.
	// The previous migration tried ALTER inside try/catch, which silently
	// failed on existing databases — leaving the FTS table without agent_id
	// while triggers referenced it, causing runtime errors on aux memory writes.
	// Fix: detect the missing column and DROP+CREATE (safe — FTS is local-only,
	// rebuilt from the base semantic_memory table).
	const ftsColumns = db.query("PRAGMA table_info(semantic_memory_fts)").all() as Array<{
		name: string;
	}>;
	const ftsHasAgentId = ftsColumns.some((c) => c.name === "agent_id");
	if (!ftsHasAgentId) {
		db.run("DROP TABLE IF EXISTS semantic_memory_fts");
	}
	db.run(`
		CREATE VIRTUAL TABLE IF NOT EXISTS semantic_memory_fts
		USING fts5(key, value, agent_id UNINDEXED, tokenize='porter unicode61')
	`);

	// Triggers to keep FTS5 in sync with semantic_memory writes.
	// All writes go through insertRow/updateRow/softDelete, which hit the base
	// table — triggers fire automatically, including on sync replay.
	// #201: DROP+CREATE (not IF NOT EXISTS) so trigger definitions pick up
	// the agent_id scoping on existing installations.
	// memory_fts_update fires only on the columns FTS indexes (plus `deleted`,
	// which gates membership): a `last_accessed_at` bump must not delete and
	// re-insert the FTS row, or rendering N detail titles costs N FTS rewrites.
	db.run("DROP TRIGGER IF EXISTS memory_fts_insert");
	db.run("DROP TRIGGER IF EXISTS memory_fts_update");
	db.run("DROP TRIGGER IF EXISTS memory_fts_delete");

	db.run(`
		CREATE TRIGGER memory_fts_insert
		AFTER INSERT ON semantic_memory
		WHEN NEW.deleted = 0 AND NEW.key NOT LIKE '_internal.%'
		BEGIN
			INSERT INTO semantic_memory_fts(key, value, agent_id) VALUES (NEW.key, NEW.value, NEW.agent_id);
		END
	`);

	db.run(`
		CREATE TRIGGER memory_fts_update
		AFTER UPDATE OF key, value, deleted, agent_id ON semantic_memory
		BEGIN
			DELETE FROM semantic_memory_fts WHERE key = OLD.key AND agent_id IS OLD.agent_id;
			INSERT INTO semantic_memory_fts(key, value, agent_id)
				SELECT NEW.key, NEW.value, NEW.agent_id
				WHERE NEW.deleted = 0 AND NEW.key NOT LIKE '_internal.%';
		END
	`);

	db.run(`
		CREATE TRIGGER memory_fts_delete
		AFTER UPDATE OF deleted ON semantic_memory
		WHEN NEW.deleted = 1
		BEGIN
			DELETE FROM semantic_memory_fts WHERE key = OLD.key AND agent_id IS OLD.agent_id;
		END
	`);

	// Backfill FTS5 from existing semantic_memory data, but only if FTS is empty.
	//
	// The memory_fts_insert/update/delete triggers above are the source of truth
	// during steady-state, so a routine restart never needs to rebuild. The
	// rebuild only matters on the upgrade path (FTS table existed but was empty
	// before triggers were added) and on fresh installs (no-op anyway).
	//
	// Previously this ran unconditionally as DELETE+INSERT every boot, which
	// re-tokenized every memory through the porter stemmer on every daemon
	// start. Measured ~330ms warm against ~1k memories; longer on cold disk.
	//
	// Edge case: if the exclusion list (`key NOT LIKE '_internal.%'`) ever
	// changes, FTS rows for newly-excluded keys will linger until an explicit
	// rebuild. That should be handled as a deliberate migration step, not
	// implicitly on every boot.
	const ftsCount = (
		db.query("SELECT COUNT(*) AS n FROM semantic_memory_fts").get() as { n: number }
	).n;
	if (ftsCount === 0) {
		db.run(`
			INSERT INTO semantic_memory_fts(key, value, agent_id)
			SELECT key, value, agent_id FROM semantic_memory
			WHERE deleted = 0 AND key NOT LIKE '_internal.%'
		`);
	}

	installRowHashInvalidationTriggers(db);
	return deferred;
}

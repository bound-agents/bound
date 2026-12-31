import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { ContextDebugInfo } from "@bound/shared";
import { dangerouslyExecuteRawWrite, insertRow, updateRow } from "./change-log.js";
import { installRowHashInvalidationTriggers } from "./schema.js";

/**
 * A single LLM turn, recorded once per inference attempt. Rows replicate
 * across hosts via the change_log (append-only / hybrid reducer) so
 * cost/usage queries and the web context-debug panel span the whole
 * cluster. All columns replicate, including `context_debug`,
 * `relay_target`, and `relay_latency_ms` — a thread can bounce between
 * hosts mid-run, so any host may be asked to render the full context
 * history for a thread.
 */
export interface TurnRecord {
	thread_id?: string;
	task_id?: string;
	dag_root_id?: string;
	model_id: string;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_write: number | null;
	tokens_cache_read: number | null;
	/** USD cost for this turn. `null` when no pricing layer could price it (unknown, not $0). */
	cost_usd?: number | null;
	created_at: string;
	/**
	 * Inference outcome. Default "ok". Set to "error" when the provider
	 * call failed before producing output, or "aborted" when the stream
	 * was cancelled mid-flight. Failed/aborted turns still get a row so
	 * cost/usage analysis sees them instead of silently dropping.
	 */
	status?: "ok" | "error" | "aborted";
	/**
	 * The four per-component cost parts for this turn, in USD, JSON-serialized
	 * (`{ input, output, cacheRead, cacheWrite }`). Recorded at the moment the
	 * turn's cost is decided so the metrics route sums authoritative recorded
	 * parts instead of re-deriving a skewed token-proportional split. Absent
	 * (`null`) for legacy rows.
	 *
	 * An optional `source` records which pricing layer priced the turn (the
	 * `PricingSource` union). It rides alongside the four numeric components as an
	 * extra key the metrics `json_extract` paths never read, so older readers stay
	 * tolerant. A turn with a known source but NO numeric split (a plain-number
	 * `price(turn)` callback) records a SOURCE-ONLY object `{ source }` — not
	 * `null` — so provenance survives; the metrics route treats a breakdown with no
	 * `$.input` component as legacy (token-proportional split of `cost_usd`).
	 */
	cost_breakdown?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		source?: string;
		/** `"delivered"`: the loop observed this turn's `route_id` deliver output (#736). */
		route_source?: "delivered";
		/** Usage of an external turn is estimated: a prompt was cancelled or did not resolve (R-ET148). */
		estimated?: boolean;
	} | null;
	/**
	 * The `RouteId` (`${siteId}:${provider}:${backendId}`) that served this turn.
	 * Null for legacy rows and turns recorded before route identity existed.
	 * Read on the NEXT turn for thread-sticky routing (2026-11-21-model-routing.md
	 * §5.3): a thread stays on its last ok turn's route while that route is
	 * eligible and within its cache window.
	 */
	route_id?: string | null;
	/**
	 * When a model refusal substituted a different model, the ORIGINALLY requested
	 * logical model (§5.3). Null on a normal turn. Lets a sticky refusal
	 * substitution persist across turns until the operator clears it.
	 */
	substituted_from?: string | null;
}

export function applyMetricsSchema(db: Database): void {
	// Migrate legacy schema: older bound versions used INTEGER PRIMARY KEY
	// AUTOINCREMENT for turns.id. Autoincrement ids collide across hosts
	// and cannot be safely replicated. Detect and rebuild the table with a
	// TEXT id, preserving data. This must run BEFORE the CREATE IF NOT
	// EXISTS below so we don't skip the migration on an already-present
	// legacy table.
	const existing = db
		.query("SELECT name FROM sqlite_master WHERE type='table' AND name='turns'")
		.get() as { name: string } | null;
	if (existing) {
		const cols = db.query("PRAGMA table_info(turns)").all() as Array<{
			name: string;
			type: string;
			pk: number;
		}>;
		const idCol = cols.find((c) => c.name === "id");
		if (idCol && idCol.type.toUpperCase() === "INTEGER") {
			migrateTurnsIntToText(db, cols);
		}
	}

	db.run(`
		CREATE TABLE IF NOT EXISTS turns (
			id TEXT PRIMARY KEY,
			thread_id TEXT,
			task_id TEXT,
			dag_root_id TEXT,
			model_id TEXT NOT NULL,
			tokens_in INTEGER NOT NULL,
			tokens_out INTEGER NOT NULL,
			cost_usd REAL,
			created_at TEXT NOT NULL
		) STRICT
	`);

	// Idempotent ALTERs for columns added over time. Each try/catch is a
	// no-op if the column already exists (SQLite has no ADD COLUMN IF NOT
	// EXISTS). Order-independent.
	for (const [colName, decl] of [
		["relay_target", "TEXT"],
		["relay_latency_ms", "INTEGER"],
		["tokens_cache_write", "INTEGER"],
		["tokens_cache_read", "INTEGER"],
		["context_debug", "TEXT"],
		// Turn outcome: "ok" | "error" | "aborted". Default "ok" at INSERT
		// time (recordTurn normalizes). We don't add a DEFAULT clause here
		// because SQLite ALTER TABLE ... ADD COLUMN ... DEFAULT behaves
		// oddly with STRICT tables and we want existing legacy rows to
		// stay NULL (interpreted as "ok" downstream).
		["status", "TEXT"],
		// Recording host. Lets cross-host queries attribute each row to
		// who ran the inference.
		["host_origin", "TEXT"],
		// Append-only hybrid reducer honors modified_at when present. We
		// bump it in updateRow() when recordContextDebug / recordTurnRelayMetrics
		// run, so post-insert column writes replicate correctly.
		["modified_at", "TEXT"],
		["deleted", "INTEGER NOT NULL DEFAULT 0"],
		// Per-component cost parts for the turn as JSON { input, output,
		// cacheRead, cacheWrite } in USD, written by recordTurn. Nullable: legacy
		// rows and plain-number price(turn) callbacks have no breakdown. The
		// append-only reducer drops this key on older peers that haven't migrated
		// (forward-compat; see packages/sync/src/reducers.ts).
		["cost_breakdown", "TEXT"],
		// Thread-sticky routing provenance (2026-11-21-model-routing.md §5.3):
		// route_id is the RouteId that served the turn; substituted_from is the
		// requested logical model when a refusal fallback substituted another.
		// Older peers' reducers drop unknown keys (packages/sync/src/reducers.ts),
		// so a mixed-version peer falls back to ranked selection.
		["route_id", "TEXT"],
		["substituted_from", "TEXT"],
		// Harness session of an external turn, set when its `open` record is
		// written (2026-12-29-antigravity-external-turns.md R-ET105, §4.1). NULL
		// for native turns. Ships only on builds with #1068 and #1083 everywhere.
		["session_id", "TEXT"],
	] as const) {
		try {
			db.run(`ALTER TABLE turns ADD COLUMN ${colName} ${decl}`);
		} catch {
			// Column already exists — fine.
		}
	}

	db.run(`
		CREATE TABLE IF NOT EXISTS daily_summary (
			date TEXT PRIMARY KEY,
			total_tokens_in INTEGER DEFAULT 0,
			total_tokens_out INTEGER DEFAULT 0,
			total_cost_usd REAL DEFAULT 0,
			turn_count INTEGER DEFAULT 0
		) STRICT
	`);

	// Performance index for turns by thread (context debug lookups, thread status)
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_turns_thread
		ON turns(thread_id, created_at DESC)
	`);
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_turns_consistency
		ON turns(id, modified_at)
	`);

	// #615: usage and cost of Responses-API calls (`POST /v1/responses`, over
	// HTTP or from inside BMS at http://bound). Kept apart from `turns` so API
	// traffic never feeds thread cost, daily budgets, or context-debug panels.
	// Append-only and replicated, like `turns`.
	db.run(`
		CREATE TABLE IF NOT EXISTS api_usage (
			id TEXT PRIMARY KEY,
			endpoint TEXT NOT NULL,
			source TEXT NOT NULL,
			model_id TEXT NOT NULL,
			route_id TEXT,
			host_origin TEXT,
			relay_target TEXT,
			relay_latency_ms INTEGER,
			tokens_in INTEGER NOT NULL,
			tokens_out INTEGER NOT NULL,
			tokens_cache_read INTEGER,
			tokens_cache_write INTEGER,
			cost_usd REAL,
			cost_breakdown TEXT,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			modified_at TEXT NOT NULL,
			deleted INTEGER NOT NULL DEFAULT 0
		) STRICT
	`);
	db.run("CREATE INDEX IF NOT EXISTS idx_api_usage_created_at ON api_usage(created_at)");
	db.run("CREATE INDEX IF NOT EXISTS idx_api_usage_consistency ON api_usage(id, modified_at)");

	// Performance index for turns by created_at. The scheduler's daily-budget
	// check (shouldSkipDueToBudget) sums cost_usd over a single calendar day and
	// runs per autonomous task on scheduler ticks. idx_turns_thread leads with
	// thread_id, so a created_at-only range cannot use it — this index lets the
	// sargable `created_at >= ? AND created_at < ?` bound SEARCH instead of SCAN
	// the whole (growing) table.
	db.run(`
		CREATE INDEX IF NOT EXISTS idx_turns_created_at
		ON turns(created_at)
	`);

	// Install once, after both metrics tables have their final columns.
	installRowHashInvalidationTriggers(db);
}

function migrateTurnsIntToText(
	db: Database,
	cols: Array<{ name: string; type: string; pk: number }>,
): void {
	// Build the new table with TEXT id, preserving all other column types
	// and declarations. Copy rows with id CAST to TEXT (stable per-host;
	// integers are already unique within a host so a string copy is
	// collision-free locally). Then drop/rename.
	//
	// We do this in a transaction so a crash mid-migration rolls back to
	// the legacy shape, leaving a retry on the next startup viable.
	const colDecls = cols.map((c) => {
		if (c.name === "id") return "id TEXT PRIMARY KEY";
		// Preserve NOT NULL constraint on model_id, tokens_in, tokens_out,
		// created_at — these pre-existed in the legacy schema. Safest path
		// is to rebuild from PRAGMA (which doesn't surface NOT NULL), so
		// instead we re-declare the known-required columns explicitly and
		// let the rest be nullable.
		if (c.name === "model_id") return "model_id TEXT NOT NULL";
		if (c.name === "tokens_in") return "tokens_in INTEGER NOT NULL";
		if (c.name === "tokens_out") return "tokens_out INTEGER NOT NULL";
		if (c.name === "created_at") return "created_at TEXT NOT NULL";
		return `${c.name} ${c.type}`;
	});

	const colNames = cols.map((c) => c.name);
	const colList = colNames.join(", ");
	const selectList = colNames.map((n) => (n === "id" ? "CAST(id AS TEXT)" : n)).join(", ");

	db.exec("BEGIN");
	try {
		db.run(`CREATE TABLE turns_new (${colDecls.join(", ")}) STRICT`);
		db.run(`INSERT INTO turns_new (${colList}) SELECT ${selectList} FROM turns`);
		db.run("DROP TABLE turns");
		db.run("ALTER TABLE turns_new RENAME TO turns");
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			// rollback best-effort
		}
		throw err;
	}
}

/**
 * Insert a turn row. If `siteId` is provided, the row replicates via the
 * standard outbox (`insertRow`) so cost/usage and context-debug data are
 * visible from every host. Without `siteId` the row stays local — tests
 * and utility scripts use this path.
 */
export function recordTurn(db: Database, turn: TurnRecord, siteId?: string): string {
	const id = randomUUID();
	const status = turn.status ?? "ok";

	const row: import("@bound/shared").Turn = {
		id,
		thread_id: turn.thread_id ?? null,
		task_id: turn.task_id ?? null,
		dag_root_id: turn.dag_root_id ?? null,
		model_id: turn.model_id,
		tokens_in: turn.tokens_in,
		tokens_out: turn.tokens_out,
		tokens_cache_write: turn.tokens_cache_write ?? null,
		tokens_cache_read: turn.tokens_cache_read ?? null,
		// `null` means no pricing layer could price this turn (unknown, not $0); the
		// `turns.cost_usd` column is nullable REAL, so unknown stays distinguishable
		// from a real $0 in cost queries. The daily_summary rollup below cannot carry
		// unknown, so it coalesces to 0 there.
		cost_usd: turn.cost_usd ?? null,
		created_at: turn.created_at,
		modified_at: turn.created_at,
		status,
		host_origin: siteId ?? null,
		relay_target: null,
		relay_latency_ms: null,
		context_debug: null,
		cost_breakdown: turn.cost_breakdown ? JSON.stringify(turn.cost_breakdown) : null,
		route_id: turn.route_id ?? null,
		substituted_from: turn.substituted_from ?? null,
		deleted: 0,
	};

	if (siteId) {
		insertRow(db, "turns", row, siteId);
	} else {
		const rowData = row as unknown as Record<string, unknown>;
		const colsInOrder = Object.keys(rowData);
		const placeholders = colsInOrder.map(() => "?").join(", ");
		const values = colsInOrder.map((k) => rowData[k]) as Array<string | number | null>;
		dangerouslyExecuteRawWrite(db, {
			sql: `INSERT INTO turns (${colsInOrder.join(", ")}) VALUES (${placeholders})`,
			params: values,
			reason: "no siteId provided: local-only turn row for tests and utility scripts",
		});
	}

	// Update daily_summary for the calendar date of this turn. daily_summary
	// is a local rollup — not synced — so this runs outside the outbox path.
	const date = turn.created_at.split("T")[0];
	const existing = db.prepare("SELECT 1 FROM daily_summary WHERE date = ?").get(date);
	if (existing) {
		db.prepare(
			`UPDATE daily_summary
			 SET total_tokens_in = total_tokens_in + ?,
			     total_tokens_out = total_tokens_out + ?,
			     total_cost_usd = total_cost_usd + ?,
			     turn_count = turn_count + 1
			 WHERE date = ?`,
		).run(turn.tokens_in, turn.tokens_out, turn.cost_usd ?? 0, date);
	} else {
		db.prepare(
			`INSERT INTO daily_summary (date, total_tokens_in, total_tokens_out, total_cost_usd, turn_count)
			 VALUES (?, ?, ?, ?, 1)`,
		).run(date, turn.tokens_in, turn.tokens_out, turn.cost_usd ?? 0);
	}

	return id;
}

/** Which surface a Responses-API call came in on (#615). */
export type ApiUsageSource = "http" | "bms";

/** One `api_usage` row to record; see {@link recordApiUsage}. */
export interface ApiUsageRecord {
	/** The API path served, e.g. `/v1/responses`. */
	endpoint: string;
	source: ApiUsageSource;
	model_id: string;
	route_id?: string | null;
	relay_target?: string | null;
	relay_latency_ms?: number | null;
	tokens_in: number;
	tokens_out: number;
	tokens_cache_read?: number | null;
	tokens_cache_write?: number | null;
	/** USD cost; `null` when no pricing layer could price the call (unknown, not $0). */
	cost_usd?: number | null;
	/** Same shape as `TurnRecord.cost_breakdown`. */
	cost_breakdown?: TurnRecord["cost_breakdown"];
	status: "ok" | "error" | "aborted";
	created_at: string;
}

/**
 * Insert one `api_usage` row through the outbox so API usage replicates like
 * `turns` does. Never touches `turns` or `daily_summary`: API calls stay out of
 * thread cost and the scheduler's daily budget.
 */
export function recordApiUsage(db: Database, record: ApiUsageRecord, siteId: string): string {
	const id = randomUUID();
	const row: import("@bound/shared").ApiUsage = {
		id,
		endpoint: record.endpoint,
		source: record.source,
		model_id: record.model_id,
		route_id: record.route_id ?? null,
		host_origin: siteId,
		relay_target: record.relay_target ?? null,
		relay_latency_ms: record.relay_latency_ms ?? null,
		tokens_in: record.tokens_in,
		tokens_out: record.tokens_out,
		tokens_cache_read: record.tokens_cache_read ?? null,
		tokens_cache_write: record.tokens_cache_write ?? null,
		cost_usd: record.cost_usd ?? null,
		cost_breakdown: record.cost_breakdown ? JSON.stringify(record.cost_breakdown) : null,
		status: record.status,
		created_at: record.created_at,
		modified_at: record.created_at,
		deleted: 0,
	};
	insertRow(db, "api_usage", row, siteId);
	return id;
}

/**
 * Record context debug metadata for a turn. When `siteId` is provided the
 * update replicates via the outbox so the context-debug panel shows the
 * full turn history on any host, even when a thread bounced between hosts
 * mid-run. Without `siteId` the update stays local (tests / utilities).
 */
export function recordContextDebug(
	db: Database,
	turnId: string,
	debug: ContextDebugInfo,
	siteId?: string,
): void {
	const serialized = JSON.stringify(debug);
	if (siteId) {
		updateRow(db, "turns", turnId, { context_debug: serialized }, siteId);
	} else {
		dangerouslyExecuteRawWrite(db, {
			sql: "UPDATE turns SET context_debug = ? WHERE id = ?",
			params: [serialized, turnId],
			reason: "no siteId provided: local-only context_debug for tests and utility scripts",
		});
	}
}

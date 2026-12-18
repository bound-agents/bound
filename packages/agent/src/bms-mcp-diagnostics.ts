/**
 * Host-local start-up diagnostics for BMS-jailed MCP servers (#467).
 *
 * A BMS server that dies during `initialize` (a missing runtime, a crash, a
 * bad entry point) only ever closes its stdout, so the MCP SDK reports a bare
 * "Connection closed" and the client is never added to the client map. These
 * records keep what the guest said and how it ended, keyed by server name, so
 * `bms-mcp inspect` and `bms-mcp list` can show why a server is disconnected.
 * In-memory and per host: each host runs its own guest.
 */

/** Most stderr lines kept per server. */
const BMS_MCP_STDERR_TAIL_LINES = 20;
/** Longest stderr line kept, in characters. */
const MAX_LINE_CHARS = 500;

export interface BmsMcpDiagnostics {
	/** The last connect or start-up failure, null once a connect succeeds. */
	last_error: string | null;
	last_error_at: string | null;
	/** How the most recent guest program ended, if it has. */
	last_exit: { kind: string; exit_code: number | null } | null;
	/** The latest stderr lines, oldest first. */
	stderr_tail: string[];
	connected_at: string | null;
}

type DiagnosticRecord = BmsMcpDiagnostics & { connectFailureBase?: string };
const records = new Map<string, DiagnosticRecord>();

/** Each transport owns one record; callbacks cannot mutate a newer spawn's record. */
export function beginBmsMcpSpawn(name: string) {
	const previous = records.get(name);
	const record: DiagnosticRecord = {
		// Keep the previous error visible during retries, without attaching the
		// new spawn's stderr or exit until that spawn itself fails to connect.
		last_error: previous?.last_error ?? null,
		last_error_at: previous?.last_error_at ?? null,
		connected_at: previous?.connected_at ?? null,
		last_exit: null,
		stderr_tail: [],
	};
	records.set(name, record);
	return {
		stderr(line: string): void {
			const tail = record.stderr_tail;
			tail.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);
			if (tail.length > BMS_MCP_STDERR_TAIL_LINES) tail.shift();
			refreshConnectError(record);
		},
		exit(kind: string, exitCode: number | null): void {
			record.last_exit = { kind, exit_code: exitCode };
			refreshConnectError(record);
		},
		connectFailed(error: unknown): string {
			record.connectFailureBase = error instanceof Error ? error.message : String(error);
			record.last_error_at = new Date().toISOString();
			return refreshConnectError(record) ?? record.connectFailureBase;
		},
		connected(): void {
			delete record.connectFailureBase;
			record.last_error = null;
			record.last_error_at = null;
			record.connected_at = new Date().toISOString();
		},
	};
}

/** A copy of the server's record, or null when nothing was recorded. */
export function getBmsMcpDiagnostics(name: string): BmsMcpDiagnostics | null {
	const record = records.get(name);
	if (!record) return null;
	return {
		last_error: record.last_error,
		last_error_at: record.last_error_at,
		connected_at: record.connected_at,
		last_exit: record.last_exit ? { ...record.last_exit } : null,
		stderr_tail: [...record.stderr_tail],
	};
}

/** Forget one server (after a removal), or every server when no name is given. */
export function resetBmsMcpDiagnostics(name?: string): void {
	if (name === undefined) records.clear();
	else records.delete(name);
}

function refreshConnectError(record: DiagnosticRecord): string | undefined {
	const base = record.connectFailureBase;
	if (base === undefined) return;
	const exit = record.last_exit;
	const last = record.stderr_tail.at(-1);
	const how = exit && (exit.exit_code !== null ? `exit ${exit.exit_code}` : exit.kind);
	const message = how
		? `${base}: server program ended (${how})${last ? `; stderr: ${last}` : ""}`
		: base;
	record.last_error = message;
	return message;
}

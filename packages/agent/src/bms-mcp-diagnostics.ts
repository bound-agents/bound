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

const records = new Map<string, BmsMcpDiagnostics>();

function recordFor(name: string): BmsMcpDiagnostics {
	let record = records.get(name);
	if (!record) {
		record = {
			last_error: null,
			last_error_at: null,
			last_exit: null,
			stderr_tail: [],
			connected_at: null,
		};
		records.set(name, record);
	}
	return record;
}

export function recordBmsMcpStderr(name: string, line: string): void {
	const tail = recordFor(name).stderr_tail;
	tail.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);
	if (tail.length > BMS_MCP_STDERR_TAIL_LINES)
		tail.splice(0, tail.length - BMS_MCP_STDERR_TAIL_LINES);
}

export function recordBmsMcpExit(name: string, kind: string, exitCode: number | null): void {
	recordFor(name).last_exit = { kind, exit_code: exitCode };
}

/** A fresh spawn: the previous program's exit no longer describes this one. */
export function recordBmsMcpSpawn(name: string): void {
	const record = recordFor(name);
	record.last_exit = null;
	record.stderr_tail = [];
}

export function recordBmsMcpConnectFailure(name: string, message: string): void {
	const record = recordFor(name);
	record.last_error = message;
	record.last_error_at = new Date().toISOString();
}

export function recordBmsMcpConnected(name: string): void {
	const record = recordFor(name);
	record.last_error = null;
	record.last_error_at = null;
	record.connected_at = new Date().toISOString();
}

/** A copy of the server's record, or null when nothing was recorded. */
export function getBmsMcpDiagnostics(name: string): BmsMcpDiagnostics | null {
	const record = records.get(name);
	if (!record) return null;
	return {
		...record,
		last_exit: record.last_exit ? { ...record.last_exit } : null,
		stderr_tail: [...record.stderr_tail],
	};
}

/** Forget one server (after a removal), or every server when no name is given. */
export function resetBmsMcpDiagnostics(name?: string): void {
	if (name === undefined) records.clear();
	else records.delete(name);
}

/**
 * The connect error to report for a BMS server whose program already ended:
 * "Connection closed" plus how it exited and its last stderr line.
 */
export function describeBmsMcpConnectFailure(name: string, error: unknown): string {
	const base = error instanceof Error ? error.message : String(error);
	const record = records.get(name);
	const exit = record?.last_exit;
	if (!exit) return base;
	const how = exit.exit_code !== null ? `exit ${exit.exit_code}` : exit.kind;
	const last = record.stderr_tail.at(-1);
	return `${base}: server program ended (${how})${last ? `; stderr: ${last}` : ""}`;
}

import {
	type DetailedProcessEntry,
	readDetailedProcessTable,
	SessionProcessTracker,
} from "./process-tree";
import { formatProvenance } from "./provenance";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

const KILL_SIGNALS = ["SIGTERM", "SIGKILL", "SIGINT"] as const;
type KillSignal = (typeof KILL_SIGNALS)[number];

const DEFAULT_LIMIT = 200;

export interface ProcessesToolDeps {
	readTable?: () => DetailedProcessEntry[] | null;
	kill?: (pid: number, signal: KillSignal) => void;
	/** Current user's uid; undefined when the platform has none. */
	uid?: number;
	platform?: NodeJS.Platform;
	selfPid?: number;
	now?: () => number;
}

/** One `list` row. Field names are the tool's wire contract. */
export interface ProcessRow {
	pid: number;
	ppid: number;
	pgid: number;
	uid: number;
	elapsed: string;
	elapsed_seconds: number;
	command: string;
	args: string;
	is_session_descendant: boolean;
}

/**
 * `boundless_processes`: read-only listing of the current user's processes and
 * a guarded `kill` that only signals descendants of this session's shell
 * commands. It runs in the boundless client process, outside the shell
 * sandbox, so it can read the process table the sandbox hides (seatbelt denies
 * `ps`/`pgrep` their sysctl/proc reads).
 */
export function createProcessesTool(
	hostname: string,
	tracker: SessionProcessTracker,
	deps: ProcessesToolDeps = {},
): ToolHandler {
	const readTable = deps.readTable ?? readDetailedProcessTable;
	const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
	const platform = deps.platform ?? process.platform;
	const selfPid = deps.selfPid ?? process.pid;
	const now = deps.now ?? Date.now;
	const uid = "uid" in deps ? deps.uid : process.getuid?.();

	return async (args, _signal, cwd) => {
		const provenance = formatProvenance(hostname, cwd, TOOL_NAMES.processes);
		const fail = (text: string): ToolResult => ({
			content: [provenance, { type: "text", text: `Error: ${text}` }],
			isError: true,
		});
		const ok = (text: string): ToolResult => ({ content: [provenance, { type: "text", text }] });

		if (platform === "win32") {
			return fail(
				"boundless_processes is unsupported on Windows (no POSIX process table or process groups); use boundless_shell with Get-Process / Stop-Process for processes you started.",
			);
		}

		const action = args.action ?? "list";
		if (action !== "list" && action !== "kill") {
			return fail(`unknown action ${JSON.stringify(action)}; expected "list" or "kill"`);
		}

		const table = readTable();
		if (!table) return fail("could not read the host process table (`ps` failed)");
		const snapshot = tracker.observe(table, now());

		if (action === "kill") {
			const pid = args.pid;
			if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
				return fail("kill requires a positive integer pid");
			}
			const signal = (args.signal ?? "SIGTERM") as string;
			if (!(KILL_SIGNALS as readonly string[]).includes(signal)) {
				return fail(
					`unsupported signal ${JSON.stringify(signal)}; use one of ${KILL_SIGNALS.join(", ")}`,
				);
			}
			if (pid === selfPid) return fail("refusing to signal boundless itself");
			if (snapshot.recycled.has(pid)) {
				return fail(
					`refusing to signal pid ${pid}: it was a session descendant, but its process group or start time changed, so the pid now belongs to a different process`,
				);
			}
			const entry = table.find((e) => e.pid === pid);
			if (!entry) return fail(`no process with pid ${pid}`);
			if (!snapshot.descendants.has(pid)) {
				return fail(
					`refusing to signal pid ${pid} (${entry.command}): it is not a descendant of a command this boundless session started. Only session descendants (is_session_descendant: true in list) can be killed.`,
				);
			}
			if (uid !== undefined && entry.uid !== uid) {
				return fail(`refusing to signal pid ${pid}: owned by uid ${entry.uid}, not ${uid}`);
			}
			try {
				kill(pid, signal as KillSignal);
			} catch (err) {
				const code = (err as { code?: string }).code;
				return fail(
					`kill(${pid}, ${signal}) failed${code ? ` (${code})` : ""}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			return ok(`Sent ${signal} to pid ${pid} (${entry.command}).`);
		}

		// list
		const name = typeof args.name === "string" && args.name !== "" ? args.name : undefined;
		const pattern =
			typeof args.pattern === "string" && args.pattern !== "" ? args.pattern : undefined;
		const descendantsOnly = args.descendants_only === true;
		const limit =
			typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
				? args.limit
				: DEFAULT_LIMIT;
		let matcher: ((s: string) => boolean) | undefined;
		if (pattern !== undefined) {
			try {
				const re = new RegExp(pattern);
				matcher = (s) => re.test(s);
			} catch {
				matcher = (s) => s.includes(pattern);
			}
		}

		const rows: ProcessRow[] = [];
		for (const e of table) {
			if (uid !== undefined && e.uid !== uid) continue;
			// Our own `ps` probes are noise.
			if (e.ppid === selfPid && e.command === "ps") continue;
			const isDescendant = snapshot.descendants.has(e.pid);
			if (descendantsOnly && !isDescendant) continue;
			if (name !== undefined) {
				const argv0 = e.args.split(/\s+/)[0] ?? "";
				const argv0Base = argv0.slice(argv0.lastIndexOf("/") + 1);
				if (e.command !== name && argv0Base !== name) continue;
			}
			if (matcher && !matcher(e.args || e.command)) continue;
			rows.push({
				pid: e.pid,
				ppid: e.ppid,
				pgid: e.pgid,
				uid: e.uid,
				elapsed: e.elapsed,
				elapsed_seconds: e.elapsedSeconds,
				command: e.command,
				args: e.args,
				is_session_descendant: isDescendant,
			});
		}
		const shown = rows.slice(0, limit);
		const body = {
			total: rows.length,
			truncated: rows.length > shown.length,
			session_roots: tracker.trackedRoots(),
			processes: shown,
		};
		return ok(JSON.stringify(body, null, 1));
	};
}

export { SessionProcessTracker };

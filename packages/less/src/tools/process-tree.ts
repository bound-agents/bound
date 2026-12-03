/**
 * Kill a spawned command together with everything it started.
 *
 * Signalling only the direct child is not enough on POSIX hosts: a shell's
 * descendants can sit in other process groups, and survivors that ignore
 * SIGHUP (a node started by a test installs a SIGHUP hot-reload handler)
 * outlive the tool call indefinitely. The unsandboxed bash path depends on
 * this killer entirely. On the mxc path, 1.1.0's native `MxcProcess.kill()`
 * already reaps the sandbox's tree; this killer runs first as a host-side
 * fallback (under mxc 0.7.0 a sandboxed process could only signal itself, so
 * this was the only reaper).
 *
 * The killer walks the host process table from the root pid, collects every
 * descendant and every process group they lead or belong to, and signals each
 * group and each pid. Groups are remembered across calls, so the SIGKILL that
 * follows a SIGTERM still reaches descendants that were reparented to init
 * after the wrapper died (they keep their process group).
 */

export interface ProcessEntry {
	pid: number;
	ppid: number;
	pgid: number;
}

export interface TreeKillDeps {
	/** Snapshot of the host process table, or null when it can't be read. */
	readTable: () => ProcessEntry[] | null;
	kill: (pid: number, signal: NodeJS.Signals | number) => void;
	selfPid: number;
}

/** Parse `ps -A -o pid=,ppid=,pgid=` output. Malformed lines are skipped. */
export function parseProcessTable(text: string): ProcessEntry[] {
	const out: ProcessEntry[] = [];
	for (const line of text.split("\n")) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const [pid, ppid, pgid] = parts.map((p) => Number.parseInt(p, 10));
		if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
		out.push({ pid, ppid, pgid });
	}
	return out;
}

/** Read the host process table with `ps`; null on Windows or when `ps` fails. */
export function readHostProcessTable(): ProcessEntry[] | null {
	if (process.platform === "win32") return null;
	try {
		const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,pgid="], {
			stdout: "pipe",
			stderr: "ignore",
		});
		if (result.exitCode !== 0) return null;
		return parseProcessTable(result.stdout.toString());
	} catch {
		return null;
	}
}

/**
 * Every descendant of `rootPid` (root included) and the process groups they
 * belong to, excluding the caller's own group and groups 0/1.
 */
export function collectTree(
	table: ProcessEntry[],
	rootPid: number,
	selfPid: number,
): { pids: number[]; pgids: number[] } {
	const children = new Map<number, number[]>();
	for (const e of table) {
		const list = children.get(e.ppid);
		if (list) list.push(e.pid);
		else children.set(e.ppid, [e.pid]);
	}
	const byPid = new Map(table.map((e) => [e.pid, e]));
	const ownPgid = byPid.get(selfPid)?.pgid;
	const pids: number[] = [];
	const seen = new Set<number>();
	const queue = [rootPid];
	while (queue.length > 0) {
		const pid = queue.shift() as number;
		if (seen.has(pid)) continue;
		seen.add(pid);
		if (byPid.has(pid)) pids.push(pid);
		for (const c of children.get(pid) ?? []) queue.push(c);
	}
	const pgids = new Set<number>();
	for (const pid of pids) {
		const pgid = byPid.get(pid)?.pgid;
		if (pgid !== undefined && pgid > 1 && pgid !== ownPgid) pgids.add(pgid);
	}
	return { pids: pids.filter((p) => p !== selfPid), pgids: [...pgids] };
}

/**
 * Returns a `kill(signal)` for the tree rooted at `rootPid`. Each call takes a
 * fresh snapshot, unions it with every group seen before, and signals the
 * groups first, then the individual pids. When the process table is
 * unreadable it falls back to signalling the root alone.
 */
export function createTreeKiller(
	rootPid: number,
	deps: TreeKillDeps = {
		readTable: readHostProcessTable,
		kill: (pid, signal) => process.kill(pid, signal),
		selfPid: process.pid,
	},
): (signal?: NodeJS.Signals | number) => void {
	// pid -> pgid as first observed. A remembered pid or group is only signalled
	// again while the fresh table still shows it with that same group, so a pid
	// recycled by an unrelated process between SIGTERM and SIGKILL is left alone.
	const known = new Map<number, number>();
	return (signal = "SIGTERM") => {
		const table = deps.readTable();
		const attempt = (target: number) => {
			try {
				deps.kill(target, signal);
			} catch {
				// Already gone, or not ours to signal.
			}
		};
		if (!table) {
			attempt(rootPid);
			return;
		}
		const byPid = new Map(table.map((e) => [e.pid, e]));
		const { pids } = collectTree(table, rootPid, deps.selfPid);
		for (const pid of pids) {
			const pgid = byPid.get(pid)?.pgid;
			if (pgid !== undefined && !known.has(pid)) known.set(pid, pgid);
		}
		const ownPgid = byPid.get(deps.selfPid)?.pgid;
		const live = [...known].filter(([pid, pgid]) => byPid.get(pid)?.pgid === pgid);
		const groups = new Set<number>();
		for (const [, pgid] of known) {
			if (pgid <= 1 || pgid === ownPgid) continue;
			if (table.some((e) => e.pgid === pgid)) groups.add(pgid);
		}
		for (const g of groups) attempt(-g);
		for (const [pid] of live) if (pid !== deps.selfPid) attempt(pid);
		if (!known.has(rootPid)) attempt(rootPid);
	};
}

// ---------------------------------------------------------------------------
// Detailed process table + session descendant tracking (boundless_processes)
// ---------------------------------------------------------------------------

/** One row of the detailed host process table. */
export interface DetailedProcessEntry extends ProcessEntry {
	uid: number;
	/** `ps` elapsed time, `[[dd-]hh:]mm:ss`. */
	elapsed: string;
	elapsedSeconds: number;
	/** Executable name: basename of `ps -o comm`, else of argv[0]. */
	command: string;
	/** Full command line (may contain spaces; may be empty). */
	args: string;
}

/**
 * Columns read by {@link readDetailedProcessTable}. `etime` is the only start
 * signal with the same format on macOS (BSD ps) and Linux (procps); `lstart`
 * is locale-formatted and `etimes` is procps-only. `args` sits last so its
 * spaces survive; `comm` (which also may contain spaces) is read in a second
 * `ps` call where it is the last column too, then joined by pid.
 */
const DETAILED_PS_ARGS = ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,etime=,args="] as const;
const COMM_PS_ARGS = ["-A", "-ww", "-o", "pid=,comm="] as const;

const DETAIL_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+((?:\d+-)?(?:\d+:)?\d+:\d+)(?:\s+(.*))?$/;

/** Parse a `ps` etime value (`[[dd-]hh:]mm:ss`) into seconds; null when malformed. */
export function parseElapsed(text: string): number | null {
	const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
	if (!m) return null;
	const [, d, h, min, s] = m;
	const sec = Number(s);
	const mins = Number(min);
	if (sec > 59 || (h !== undefined && mins > 59)) return null;
	return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + mins * 60 + sec;
}

function basename(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	const slash = trimmed.lastIndexOf("/");
	return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/** Parse `ps -o pid=,comm=` output into pid -> executable name. */
function parseCommTable(text: string): Map<number, string> {
	const out = new Map<number, string>();
	for (const line of text.split("\n")) {
		const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(line);
		if (!m || m[2] === "") continue;
		out.set(Number(m[1]), basename(m[2]));
	}
	return out;
}

/**
 * Parse `ps -A -ww -o pid=,ppid=,pgid=,uid=,etime=,args=` output, joining the
 * optional `pid=,comm=` table for executable names. Malformed lines skip.
 */
export function parseDetailedProcessTable(text: string, commText?: string): DetailedProcessEntry[] {
	const comm = commText === undefined ? new Map<number, string>() : parseCommTable(commText);
	const out: DetailedProcessEntry[] = [];
	for (const line of text.split("\n")) {
		const m = DETAIL_LINE.exec(line.replace(/\r$/, ""));
		if (!m) continue;
		const elapsedSeconds = parseElapsed(m[5]);
		if (elapsedSeconds === null) continue;
		const pid = Number(m[1]);
		const args = (m[6] ?? "").trimEnd();
		const argv0 = args.split(/\s+/)[0] ?? "";
		out.push({
			pid,
			ppid: Number(m[2]),
			pgid: Number(m[3]),
			uid: Number(m[4]),
			elapsed: m[5],
			elapsedSeconds,
			command: comm.get(pid) ?? basename(argv0),
			args,
		});
	}
	return out;
}

/** Read the detailed host process table; null on Windows or when `ps` fails. */
export function readDetailedProcessTable(): DetailedProcessEntry[] | null {
	if (process.platform === "win32") return null;
	try {
		const main = Bun.spawnSync(["ps", ...DETAILED_PS_ARGS], { stdout: "pipe", stderr: "ignore" });
		if (main.exitCode !== 0) return null;
		const comm = Bun.spawnSync(["ps", ...COMM_PS_ARGS], { stdout: "pipe", stderr: "ignore" });
		const table = parseDetailedProcessTable(
			main.stdout.toString(),
			comm.exitCode === 0 ? comm.stdout.toString() : undefined,
		);
		return table.length > 0 ? table : null;
	} catch {
		return null;
	}
}

/** Process identity used to detect pid reuse: group plus derived start time. */
export interface ProcessIdentity {
	pgid: number;
	/** Start time in epoch seconds, derived from `now - etime` (±1 s jitter). */
	startSec: number;
}

export interface DescendantSnapshot {
	/** Session descendants in this snapshot, with their current identity. */
	descendants: Map<number, ProcessIdentity>;
	/** Pids remembered as descendants whose pgid/start no longer match (reused). */
	recycled: Set<number>;
}

export interface SessionProcessTrackerOptions {
	now?: () => number;
	selfPid?: number;
	/** Table source for background sampling; omit to disable sampling. */
	readTable?: () => DetailedProcessEntry[] | null;
	/** Sampling interval while a tracked root is alive; 0 disables. */
	pollIntervalMs?: number;
}

/** etime has 1 s resolution and two snapshots are taken at different instants. */
const START_TOLERANCE_SEC = 2;

/**
 * Remembers the root pids this boundless session's shell commands spawned and
 * classifies a process table snapshot into session descendants.
 *
 * A process is a session descendant when any of these hold:
 * 1. it descends (by ppid) from a tracked root whose start time matches the
 *    moment it was spawned (so a recycled root pid is rejected);
 * 2. an earlier snapshot saw it as a descendant and its pgid and start time are
 *    unchanged (survives reparenting to init after the shell exits);
 * 3. it belongs to a process group a descendant was seen in (other than
 *    boundless's own group), started no earlier than that group was seen, and
 *    the group still holds a process verified by rule 1 or 2;
 * 4. it sits in boundless's own process group, is not reachable from boundless
 *    by ppid, and started after the first tracked command: an orphan of an
 *    unsandboxed `cmd &`, which inherits boundless's group because a
 *    non-interactive shell does no job control.
 *
 * boundless itself and its ancestors are never descendants. Background
 * sampling (while a root is alive) lets rules 2–3 learn descendants that a
 * shell orphans before the agent next lists processes.
 */
export class SessionProcessTracker {
	private readonly now: () => number;
	private readonly selfPid: number;
	private readonly readTable?: () => DetailedProcessEntry[] | null;
	private readonly pollIntervalMs: number;
	private readonly roots = new Map<number, { spawnedAtSec: number; identity?: ProcessIdentity }>();
	private readonly known = new Map<number, ProcessIdentity>();
	private readonly groups = new Map<number, number>();
	private firstRootSec: number | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(options: SessionProcessTrackerOptions = {}) {
		this.now = options.now ?? Date.now;
		this.selfPid = options.selfPid ?? process.pid;
		this.readTable = options.readTable;
		this.pollIntervalMs = options.pollIntervalMs ?? 0;
	}

	/** Record a root pid spawned by a shell command now. Ignores non-positive pids. */
	track(pid: number): void {
		if (!Number.isInteger(pid) || pid <= 0 || pid === this.selfPid) return;
		const spawnedAtSec = this.now() / 1000;
		this.roots.set(pid, { spawnedAtSec });
		if (this.firstRootSec === null) this.firstRootSec = spawnedAtSec;
		this.startSampling();
	}

	/** Tracked root pids that are still believed alive. */
	trackedRoots(): number[] {
		return [...this.roots.keys()];
	}

	/** Stop background sampling. */
	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	private startSampling(): void {
		if (this.timer || !this.readTable || this.pollIntervalMs <= 0) return;
		const read = this.readTable;
		this.timer = setInterval(() => {
			const table = read();
			if (table) this.observe(table);
			if (!table || this.roots.size === 0) this.dispose();
		}, this.pollIntervalMs);
		(this.timer as { unref?: () => void }).unref?.();
	}

	/** Classify `table` and update what the tracker remembers. */
	observe(table: DetailedProcessEntry[], nowMs: number = this.now()): DescendantSnapshot {
		const nowSec = nowMs / 1000;
		const startOf = (e: DetailedProcessEntry) => nowSec - e.elapsedSeconds;
		const sameStart = (a: number, b: number) => Math.abs(a - b) <= START_TOLERANCE_SEC;
		const matches = (e: DetailedProcessEntry, id: ProcessIdentity) =>
			e.pgid === id.pgid && sameStart(startOf(e), id.startSec);

		const byPid = new Map(table.map((e) => [e.pid, e]));
		const children = new Map<number, number[]>();
		for (const e of table) {
			const list = children.get(e.ppid);
			if (list) list.push(e.pid);
			else children.set(e.ppid, [e.pid]);
		}
		const self = byPid.get(this.selfPid);
		const selfPgid = self?.pgid;

		// boundless and its ancestors are never candidates.
		const excluded = new Set<number>([this.selfPid]);
		for (let p = self?.ppid; p !== undefined && p > 0 && !excluded.has(p); p = byPid.get(p)?.ppid)
			excluded.add(p);

		const found = new Map<number, DetailedProcessEntry>();
		const add = (e: DetailedProcessEntry) => {
			if (!excluded.has(e.pid)) found.set(e.pid, e);
		};

		// Rule 1: ancestry from a validated root.
		const queue: number[] = [];
		for (const [pid, root] of this.roots) {
			const e = byPid.get(pid);
			const valid = e
				? root.identity
					? matches(e, root.identity)
					: startOf(e) <= root.spawnedAtSec + START_TOLERANCE_SEC &&
						startOf(e) >= root.spawnedAtSec - START_TOLERANCE_SEC - 1
				: false;
			if (!valid) {
				// Gone or recycled. A root never seen alive gets a short grace period
				// in case the snapshot predates its exec.
				if (e || root.identity || nowSec - root.spawnedAtSec > 5) this.roots.delete(pid);
				continue;
			}
			if (e && !root.identity) root.identity = { pgid: e.pgid, startSec: startOf(e) };
			queue.push(pid);
		}
		const seen = new Set<number>();
		while (queue.length > 0) {
			const pid = queue.shift() as number;
			if (seen.has(pid)) continue;
			seen.add(pid);
			const e = byPid.get(pid);
			if (e) add(e);
			for (const c of children.get(pid) ?? []) queue.push(c);
		}

		// Rule 2: remembered identity.
		const recycled = new Set<number>();
		for (const [pid, id] of this.known) {
			const e = byPid.get(pid);
			if (!e) {
				this.known.delete(pid);
				continue;
			}
			if (matches(e, id)) add(e);
			else if (!found.has(pid)) {
				recycled.add(pid);
				this.known.delete(pid);
			}
		}

		// Rule 3: groups descendants were seen in.
		for (const e of found.values()) {
			if (e.pgid <= 1 || e.pgid === selfPgid) continue;
			const prev = this.groups.get(e.pgid);
			const start = startOf(e);
			if (prev === undefined || start < prev) this.groups.set(e.pgid, start);
		}
		// A group only counts while a process with a verified identity still sits
		// in it; otherwise the pgid may have been recycled by an unrelated leader.
		const liveGroups = new Set([...found.values()].map((e) => e.pgid));
		for (const [pgid] of this.groups) if (!liveGroups.has(pgid)) this.groups.delete(pgid);
		for (const e of table) {
			const groupStart = this.groups.get(e.pgid);
			if (groupStart !== undefined && startOf(e) >= groupStart - START_TOLERANCE_SEC) add(e);
		}

		// Rule 4: orphans in boundless's own group.
		if (selfPgid !== undefined && selfPgid > 1 && this.firstRootSec !== null) {
			const reachesSelf = (pid: number): boolean => {
				const visited = new Set<number>();
				for (let p: number | undefined = pid; p !== undefined && p > 0; p = byPid.get(p)?.ppid) {
					if (p === this.selfPid) return true;
					if (visited.has(p)) return false;
					visited.add(p);
				}
				return false;
			};
			for (const e of table) {
				if (e.pgid !== selfPgid || found.has(e.pid)) continue;
				if (startOf(e) < this.firstRootSec - START_TOLERANCE_SEC) continue;
				if (!reachesSelf(e.pid)) add(e);
			}
		}

		const descendants = new Map<number, ProcessIdentity>();
		for (const [pid, e] of found) {
			const id = { pgid: e.pgid, startSec: startOf(e) };
			descendants.set(pid, id);
			const prev = this.known.get(pid);
			// Keep the first-seen start so jitter cannot drift the identity.
			this.known.set(pid, prev && prev.pgid === id.pgid ? prev : id);
			recycled.delete(pid);
		}
		return { descendants, recycled };
	}
}

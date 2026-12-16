// `<data_dir>/supervisor.json`: what `bound supervise` is doing right now, read
// by `bound service restart` (and `status`). A local file, never a DB row.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SupervisorEventKind = "start" | "restart" | "crash" | "stop" | "restart-storm";

/**
 * What a supervisor can do beyond respawning (#751). Supervisors built before
 * #751 write no list, so readers treat a missing one as "none of these".
 *
 * - `env-reread`: reads service.env again before every respawn (#654).
 * - `reexec`: replaces itself with the installed binary when
 *   `<data_dir>/supervisor.reexec` appears: execve with the same pid on POSIX;
 *   on Windows an exit that bound-service.exe relaunches (#764), advertised
 *   only when the helper set `BOUND_SERVICE_RELAUNCH`.
 */
export type SupervisorCapability = "env-reread" | "reexec";

export interface SupervisorState {
	supervisorPid: number;
	childPid: number | null;
	binary: string;
	commit: string;
	startedAt: string;
	restartCount: number;
	lastEvent: {
		kind: SupervisorEventKind;
		at: string;
		exitCode: number | null;
		signal: string | null;
	};
	capabilities?: SupervisorCapability[];
}

/** True when `state` advertises `capability`; a pre-#751 supervisor advertises nothing. */
export function supervisorCan(
	state: Pick<SupervisorState, "capabilities"> | null,
	capability: SupervisorCapability,
): boolean {
	return state?.capabilities?.includes(capability) ?? false;
}

const EVENT_KINDS: ReadonlySet<string> = new Set([
	"start",
	"restart",
	"crash",
	"stop",
	"restart-storm",
]);

function isIntegerAtLeast(v: unknown, minimum: number): v is number {
	return typeof v === "number" && Number.isSafeInteger(v) && v >= minimum;
}

function isSupervisorState(v: unknown): v is SupervisorState {
	if (typeof v !== "object" || v === null) return false;
	const s = v as Record<string, unknown>;
	const e = s.lastEvent as Record<string, unknown> | null | undefined;
	return (
		isIntegerAtLeast(s.supervisorPid, 1) &&
		(s.childPid === null || isIntegerAtLeast(s.childPid, 1)) &&
		typeof s.binary === "string" &&
		typeof s.commit === "string" &&
		typeof s.startedAt === "string" &&
		isIntegerAtLeast(s.restartCount, 0) &&
		typeof e === "object" &&
		e !== null &&
		typeof e.kind === "string" &&
		EVENT_KINDS.has(e.kind) &&
		typeof e.at === "string" &&
		(e.exitCode === null || (typeof e.exitCode === "number" && Number.isSafeInteger(e.exitCode))) &&
		(e.signal === null || typeof e.signal === "string") &&
		(s.capabilities === undefined ||
			(Array.isArray(s.capabilities) && s.capabilities.every((c) => typeof c === "string")))
	);
}

/** The recorded state, or null when the file is missing, unparseable, or the wrong shape. */
export function readSupervisorState(path: string): SupervisorState | null {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
		return isSupervisorState(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Atomically replaces the state file (tmp + rename in the same directory). */
export function writeSupervisorState(path: string, state: SupervisorState): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(state, null, "\t")}\n`);
	renameSync(tmp, path);
}

/**
 * The build's commit hash. Imported lazily, like everything in `supervise`'s
 * path, so the supervisor never evaluates a module that materializes the pino
 * root (and its cwd-relative `logs/bound.log`).
 */
export async function resolveCommitHash(): Promise<string> {
	const { getBuildInfo, loadBuildInfo } = await import("@bound/shared");
	await loadBuildInfo();
	return getBuildInfo().commitHash;
}

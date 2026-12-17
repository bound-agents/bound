// Daemon control (#532): a supervised daemon restarting itself or rolling a
// local build into its installed binaries. The daemon runs outside the
// `boundless` OS sandbox, so a sandboxed session asks it to do these through
// the `daemon` agent tool or the loopback-only `/api/daemon` routes instead of
// signalling the daemon or writing into its data dir and install dir itself.

/** Whether this daemon can restart or roll over, and why not when it cannot. */
export interface DaemonControlStatus {
	/** True when `bound supervise` launched this daemon and is still alive. */
	readonly supervised: boolean;
	/** Why restart/rollover are refused; null when both are available. */
	readonly reason: string | null;
	readonly pid: number;
	/** This daemon's build commit. */
	readonly commit: string;
	/** The installed `bound` binary the supervisor runs. */
	readonly binary: string;
	/** The supervisor's own record (#751); null without a readable supervisor.json. */
	readonly supervisor: DaemonSupervisorInfo | null;
	/** The last local-build rollover outcome, if one was recorded. */
	readonly lastRollover: DaemonRolloverOutcome | null;
	/** Whether the last `service_env` change reached the respawned daemon (#751). */
	readonly lastServiceEnv: DaemonServiceEnvCheck | null;
}

/** `bound supervise` as supervisor.json records it (#751). */
export interface DaemonSupervisorInfo {
	readonly pid: number;
	readonly startedAt: string;
	readonly commit: string;
	/** What it can do beyond respawning (`env-reread`, `reexec`); empty for a pre-#751 supervisor. */
	readonly capabilities: readonly string[];
	/** True when the supervisor's commit differs from this daemon's. */
	readonly stale: boolean;
}

/**
 * A `service_env` change checked against the respawned daemon's own
 * environment (#751). Key names only; values never appear.
 */
export interface DaemonServiceEnvCheck {
	readonly requested_at: string;
	/** `pending` until a respawned daemon checks it. */
	readonly status: "pending" | "applied" | "mismatch";
	readonly keys: readonly string[];
	/** Keys whose value (or absence) in the respawned daemon differs from the request. */
	readonly mismatched: readonly string[];
	readonly checked_at: string | null;
	readonly checked_pid: number | null;
}

/** What a finished `bound service upgrade --local` recorded (its `--outcome-file`). */
export interface DaemonRolloverOutcome {
	readonly version: string;
	readonly ok: boolean;
	readonly error: string | null;
	readonly finished_at: string;
}

/**
 * Who asked for a rollover (#577). Recorded beside the rollover handoff so the
 * daemon that comes up afterwards can wake that thread with the outcome.
 */
export interface DaemonRolloverCaller {
	readonly threadId: string;
	readonly userId: string | null;
}

/**
 * The non-secret operational variables a daemon may change in its own
 * `<data_dir>/service.env` (#654), through the `daemon` tool's `service_env`
 * action. Everything else (API keys, tokens, ports) stays with
 * `bound service install --env`.
 */
export const SERVICE_ENV_OPERATIONAL_KEYS = [
	"BOUND_HEAP_SNAPSHOT_DIR",
	"BOUND_HEAP_SNAPSHOT_RSS_MB",
	"BOUND_LOG_MAX_SIZE",
	"BOUND_MEMORY_LOG_MS",
] as const;

export type ServiceEnvOperationalKey = (typeof SERVICE_ENV_OPERATIONAL_KEYS)[number];

/** A `service_env` request: `KEY=VALUE` entries to write and keys to remove. */
export interface DaemonServiceEnvChange {
	readonly set: readonly string[];
	readonly unset: readonly string[];
}

export type DaemonControlResult =
	| { readonly ok: true; readonly message: string }
	| {
			readonly ok: false;
			/** `refused`: a guardrail said no; `invalid`: the request itself is wrong; `failed`: it broke. */
			readonly kind: "refused" | "invalid" | "failed";
			readonly error: string;
	  };

export interface DaemonControl {
	status(): DaemonControlStatus;
	/** Requests a drained supervised restart (#530) of this daemon. */
	restart(): Promise<DaemonControlResult>;
	/**
	 * Validates `path` (a build directory such as `<repo>/dist`, or one `bound`
	 * binary) as a compiled bound build that passes `service preflight`, then
	 * starts the local-build upgrade (#531): swap, drained restart, stability
	 * watch, rollback.
	 */
	/**
	 * With `caller`, the daemon that comes up afterwards (the new one, or the old
	 * one after a rollback) wakes `caller.threadId` once with the outcome (#577).
	 */
	rollover(path: string, caller?: DaemonRolloverCaller): Promise<DaemonControlResult>;
	/**
	 * Writes allowlisted operational variables ({@link SERVICE_ENV_OPERATIONAL_KEYS})
	 * into `<data_dir>/service.env` (0600), then requests a drained supervised
	 * restart so the supervisor respawns the daemon with them (#654). Existing
	 * values are never returned.
	 */
	setServiceEnv(change: DaemonServiceEnvChange): Promise<DaemonControlResult>;
	/**
	 * Re-renders this host's launchd plist or systemd user unit for the daemon's
	 * own installed binary and config dir, refusing an older build than the one
	 * the unit runs (#776), then asks the supervisor to drain and re-exec into
	 * that binary (#654). An optional `change` applies the same allowlisted
	 * `service.env` update as {@link setServiceEnv}, validated before anything is
	 * written, so both land in one drain. Refused on Windows, where SCM
	 * registration needs elevation.
	 */
	reinstallService(change?: DaemonServiceEnvChange): Promise<DaemonControlResult>;
}

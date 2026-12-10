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
	/** The installed `bound` binary the supervisor runs. */
	readonly binary: string;
	/** The last local-build rollover outcome, if one was recorded. */
	readonly lastRollover: DaemonRolloverOutcome | null;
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
}

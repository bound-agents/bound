/** Daemon exit code meaning "supervisor: respawn me now". EX_TEMPFAIL. */
export const RESTART_EXIT_CODE = 75;

/** Env var the supervisor sets on its child; gates the daemon's SIGUSR2 restart handler. */
export const SUPERVISED_ENV = "BOUND_SUPERVISED";

/**
 * Supervisor exit code meaning "bound-service.exe: start me again" (#764).
 * A Windows supervisor has no execve, so on `supervisor.reexec` it drains the
 * daemon and exits with this code; the helper relaunches `--exec ... supervise`
 * in the same service process and job. Must match `kRelaunchExitCode` in
 * `packages/cli/src/native/bound-service.cpp`.
 */
export const SUPERVISOR_RELAUNCH_EXIT_CODE = 76;

/**
 * Env var bound-service.exe sets on the supervisor it starts when it relaunches
 * on {@link SUPERVISOR_RELAUNCH_EXIT_CODE}. A Windows supervisor advertises
 * `reexec` only when it is present, so an older helper never gets asked.
 */
export const SERVICE_RELAUNCH_ENV = "BOUND_SERVICE_RELAUNCH";

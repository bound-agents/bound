/** Daemon exit code meaning "supervisor: respawn me now". EX_TEMPFAIL. */
export const RESTART_EXIT_CODE = 75;

/** Env var the supervisor sets on its child; gates the daemon's SIGUSR2 restart handler. */
export const SUPERVISED_ENV = "BOUND_SUPERVISED";

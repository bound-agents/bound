/**
 * Structured `application.log` entries for boundless startup readiness (#607).
 *
 * Startup can exit before the TUI mounts (daemon unreachable, wait timeout,
 * thread lookup failure, lock contention). These helpers record each
 * milestone and failure so a silent exit still leaves a trail.
 */

import type { AppLogger } from "../logging";
import { DaemonWaitError, type DaemonWaitStatus, type ProbeOutcome } from "./daemon-readiness";

type StartupLogger = Pick<AppLogger, "info" | "warn" | "error">;

/** Record the warm-start fast-path probe outcome. */
export function logFastProbeOutcome(
	logger: StartupLogger,
	url: string,
	outcome: ProbeOutcome,
): void {
	if (outcome.kind === "ready") {
		logger.info("startup.fast_probe", { url, outcome: "ready" });
	} else if (outcome.kind === "transient") {
		logger.info("startup.fast_probe", { url, outcome: "transient", status: outcome.status });
	} else {
		logger.error("startup.fast_probe", { url, outcome: "fatal", message: outcome.message });
	}
}

/**
 * Wrap an `onStatus` callback so each phase or transient-status change is
 * logged once; repeated identical statuses from the backoff loop are skipped.
 */
export function createStartupStatusLogger(
	logger: StartupLogger,
	url: string,
	forward?: (status: DaemonWaitStatus) => void,
): (status: DaemonWaitStatus) => void {
	let lastKey: string | null = null;
	return (status) => {
		const key = status.phase === "waiting" ? `waiting:${status.lastStatus}` : "connecting";
		if (key !== lastKey) {
			lastKey = key;
			if (status.phase === "waiting") {
				logger.warn("startup.daemon_status", {
					url,
					phase: status.phase,
					lastStatus: status.lastStatus,
					elapsedMs: Math.round(status.elapsedMs),
				});
			} else {
				logger.info("startup.daemon_status", {
					url,
					phase: status.phase,
					elapsedMs: Math.round(status.elapsedMs),
				});
			}
		}
		forward?.(status);
	};
}

/** Record a `waitForDaemon` (or fast-probe) failure with its classification. */
export function logDaemonWaitFailure(logger: StartupLogger, url: string, error: unknown): void {
	if (error instanceof DaemonWaitError) {
		const fields = {
			url,
			failure: error.failure,
			message: error.message,
			lastStatus: error.lastStatus,
		};
		if (error.failure === "cancelled") logger.info("startup.daemon_wait_failed", fields);
		else logger.error("startup.daemon_wait_failed", fields);
		return;
	}
	logger.error("startup.daemon_wait_failed", {
		url,
		failure: "unexpected",
		message: error instanceof Error ? error.message : String(error),
	});
}

/** Record a failed startup stage after the daemon is reachable. */
export function logStartupStageFailure(
	logger: StartupLogger,
	stage: "resolve_thread" | "acquire_lock",
	fields: Record<string, unknown>,
	error: unknown,
): void {
	logger.error(`startup.${stage}_failed`, {
		...fields,
		message: error instanceof Error ? error.message : String(error),
	});
}

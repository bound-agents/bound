/**
 * Graceful-restart drain (#530). On a restart request the daemon pauses new
 * work intake, then waits (bounded) for in-flight agent turns, scheduler
 * tasks, and served relay inference to settle before the hard teardown in
 * `NodeHandle.stop()`. Work that arrives while draining stays durable and is
 * dispatched by the respawned daemon.
 */

import type { OptionalConfigMap } from "@bound/core";
import { DEFAULT_DRAIN_TIMEOUT_MS } from "@bound/shared";

export interface InFlightCounts {
	/** Threads holding the ThreadExecutor lock (interactive and background aux turns). */
	turns: number;
	/** Scheduler tasks this host claimed and is still running. */
	tasks: number;
	/** Inference streams this host is serving for a peer requester. */
	relay: number;
}

export interface DrainSources {
	/** Stop claiming new work. Called once, before the wait. */
	pauseIntake(): void;
	inFlight(): InFlightCounts;
}

export interface DrainOptions {
	timeoutMs: number;
	pollMs?: number;
	/** Aborting ends the wait early (a second shutdown signal). */
	signal?: AbortSignal;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	log?: (message: string) => void;
}

export interface DrainOutcome {
	drained: boolean;
	aborted: boolean;
	elapsedMs: number;
	remaining: InFlightCounts;
}

const DEFAULT_POLL_MS = 100;

function total(counts: InFlightCounts): number {
	return counts.turns + counts.tasks + counts.relay;
}

function describe(counts: InFlightCounts): string {
	return `${counts.turns} turn(s), ${counts.tasks} task(s), ${counts.relay} relay stream(s)`;
}

export async function drainNode(
	sources: DrainSources,
	options: DrainOptions,
): Promise<DrainOutcome> {
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	const log = options.log ?? (() => {});
	const started = now();

	sources.pauseIntake();
	let remaining = sources.inFlight();
	if (total(remaining) === 0) {
		return { drained: true, aborted: false, elapsedMs: 0, remaining };
	}
	log(`Draining ${describe(remaining)} (up to ${options.timeoutMs}ms)...`);

	while (true) {
		const elapsedMs = now() - started;
		if (options.signal?.aborted) {
			log(`Drain interrupted with ${describe(remaining)} still running`);
			return { drained: false, aborted: true, elapsedMs, remaining };
		}
		if (elapsedMs >= options.timeoutMs) {
			log(`Drain timed out after ${elapsedMs}ms with ${describe(remaining)} still running`);
			return { drained: false, aborted: false, elapsedMs, remaining };
		}
		await sleep(Math.min(pollMs, options.timeoutMs - elapsedMs));
		remaining = sources.inFlight();
		if (total(remaining) === 0) {
			const drainedMs = now() - started;
			log(`Drained in ${drainedMs}ms`);
			return { drained: true, aborted: false, elapsedMs: drainedMs, remaining };
		}
	}
}

/** `service.drain_timeout_ms`, or the default when the section is absent or invalid. */
export function resolveDrainTimeoutMs(optionalConfig: OptionalConfigMap): number {
	const service = optionalConfig.service;
	return service?.ok ? service.value.drain_timeout_ms : DEFAULT_DRAIN_TIMEOUT_MS;
}

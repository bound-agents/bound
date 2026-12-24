import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
	emitDurableWorkWritten,
	insertDurableWork,
	listActiveChecks,
	updateRow,
} from "@bound/core";
import {
	type Check,
	counter,
	histogram,
	MAX_CHECK_TIMEOUT_SECONDS,
	MIN_CHECK_INTERVAL_SECONDS,
	PASSIVE_INTAKE_TTL_MS,
	type TypedEventEmitter,
} from "@bound/shared";
import { SpanStatusCode, trace } from "@opentelemetry/api";

/**
 * Leader-gated zero-LLM scheduled pre-check runner.
 *
 * The scheduled sibling of the RSS poller: on each check's cadence it runs the
 * check's `command` through the injected sandbox executor (the unkernel guest
 * in production — never a host shell), evaluates the check's trigger mode, and
 * only when the check fires writes one passive `check_intake` durable-work row
 * and emits `connector:event` with `trigger_key: check:<name>`. The scheduler
 * then wakes the bound event task and folds the result into its wakeup via
 * `buildEventWakeupContent`. A quiet check costs a sandbox run and no
 * inference.
 *
 * Runs on exactly one host: gated by `PlatformLeaderElection` under
 * `platform_leader:check` (packages/cli/src/commands/start/server.ts). The
 * cadence anchor (`checks.last_run_at`) and the on_change cursor
 * (`checks.last_output_hash`) live on the synced row, so a failed-over leader
 * neither re-runs a slot early nor re-seeds a cursor. The per-run idempotency
 * key (`check-<name>-<slot>`) fences a slot that two leaders raced on.
 */

/** Result of one sandbox command execution. */
export interface CheckExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	timedOut: boolean;
}

/**
 * Runs `command` in the sandbox. `threadId` is the check's delivery thread so
 * bridged MCP commands see a loop context. Throws on infrastructure failure
 * (sandbox unavailable, VM boot failure) — distinct from a non-zero exit.
 */
export type CheckExec = (
	command: string,
	options: { timeoutMs: number; threadId: string; signal?: AbortSignal },
) => Promise<CheckExecResult>;

/** Outcome of one check run, returned to manual test-run callers. */
export interface CheckRunResult {
	check: string;
	ran_at: string;
	exit_code: number | null;
	timed_out: boolean;
	stdout: string;
	stderr: string;
	stdout_truncated: boolean;
	stderr_truncated: boolean;
	output_hash: string | null;
	/** Whether the trigger mode tripped for this run. */
	fired: boolean;
	/** Whether an intake row was written and the task woken (false on dry runs and seeds). */
	delivered: boolean;
	/** on_change first run: cursor stored, no wakeup. */
	seeded: boolean;
	/** Infrastructure failure message; the command did not run. */
	error: string | null;
}

/** Cap captured stdout/stderr so a chatty probe can't bloat the wakeup or the row. */
export const MAX_CHECK_OUTPUT_CHARS = 16 * 1024;

/** How often the runner scans for due checks. */
const TICK_INTERVAL_MS = 15_000;

const checkRunCounter = counter("bound.platform.check.runs", {
	description: "Scheduled pre-check run outcomes",
});
const checkRunDuration = histogram("bound.platform.check.run.duration", {
	description: "Scheduled pre-check run duration",
	unit: "ms",
});

interface RunnerLogger {
	info: (msg: string, meta?: Record<string, unknown>) => void;
	warn: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface CheckRunnerDeps {
	db: Database;
	siteId: string;
	/** Sandbox executor; null when this host has no usable sandbox. */
	exec: CheckExec | null;
	eventBus?: TypedEventEmitter;
	logger?: RunnerLogger;
	/** Injectable clock for tests. */
	now?: () => number;
	/** Injectable only for durable failure-path tests. */
	insertDurableWork?: typeof insertDurableWork;
}

function capOutput(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_CHECK_OUTPUT_CHARS) return { text, truncated: false };
	return { text: `${text.slice(0, MAX_CHECK_OUTPUT_CHARS)}…`, truncated: true };
}

export function hashCheckOutput(stdout: string): string {
	return createHash("sha256").update(stdout).digest("hex");
}

function checkIntervalMs(check: Pick<Check, "interval_seconds">): number {
	return Math.max(check.interval_seconds, MIN_CHECK_INTERVAL_SECONDS) * 1000;
}

/** Whether `check` is due at `nowMs`, anchored on the synced `last_run_at`. */
export function isCheckDue(check: Pick<Check, "interval_seconds" | "last_run_at">, nowMs: number) {
	if (!check.last_run_at) return true;
	const last = Date.parse(check.last_run_at);
	if (Number.isNaN(last)) return true;
	return nowMs - last >= checkIntervalMs(check);
}

/**
 * Pure trigger evaluation. Returns `fire` for a tripped condition and `seed`
 * for an on_change run with no prior cursor.
 */
export function evaluateCheckTrigger(
	check: Pick<Check, "trigger_mode" | "last_output_hash">,
	result: CheckExecResult,
	outputHash: string,
): { fire: boolean; seed: boolean } {
	switch (check.trigger_mode) {
		case "on_nonzero":
			return { fire: result.exitCode !== 0 || result.timedOut, seed: false };
		case "on_nonempty":
			return { fire: result.stdout.trim().length > 0, seed: false };
		case "on_change":
			if (check.last_output_hash === null) return { fire: false, seed: true };
			return { fire: check.last_output_hash !== outputHash, seed: false };
		default:
			return { fire: false, seed: false };
	}
}

export class CheckRunner {
	private timer: ReturnType<typeof setInterval> | null = null;
	// Each controller identifies one leadership generation. Manual runs don't
	// belong to a leadership generation, but share the per-check overlap guard.
	private connection = new AbortController();
	private tickingSignal: AbortSignal | null = null;
	private running = new Map<string, AbortSignal | undefined>();

	constructor(private readonly deps: CheckRunnerDeps) {}

	/** PlatformLeaderElection connector-shape adapter: called on leadership gain. */
	async connect(): Promise<void> {
		if (this.timer) return;
		this.deps.logger?.info("[check-runner] Leadership gained — starting check loop");
		this.timer = setInterval(() => void this.tick(), TICK_INTERVAL_MS);
		void this.tick();
	}

	/** PlatformLeaderElection connector-shape adapter: called on leadership loss/shutdown. */
	async disconnect(): Promise<void> {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
		const previous = this.connection;
		this.connection = new AbortController();
		previous.abort();
		this.deps.logger?.info("[check-runner] Stopped");
	}

	/** One scan over all live checks, running those past their cadence. */
	async tick(): Promise<void> {
		const { signal } = this.connection;
		if (this.tickingSignal === signal) return;
		this.tickingSignal = signal;
		try {
			const nowMs = (this.deps.now ?? Date.now)();
			for (const check of listActiveChecks(this.deps.db)) {
				if (signal.aborted) return;
				// Paused checks (#491) stay defined but never run on cadence; a
				// manual test run (runCheck) still works.
				if (check.paused === 1 || !isCheckDue(check, nowMs)) continue;
				try {
					await this.executeCheck(check, false, signal);
				} catch (error) {
					this.deps.logger?.warn("[check-runner] Check run threw", {
						check: check.name,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		} finally {
			if (this.tickingSignal === signal) this.tickingSignal = null;
		}
	}

	/**
	 * Run one check now. `dryRun` executes the command and evaluates the trigger
	 * without touching the row or waking the task — the operator's test-run.
	 */
	runCheck(check: Check, options: { dryRun?: boolean } = {}): Promise<CheckRunResult> {
		return this.executeCheck(check, options.dryRun === true);
	}

	private async executeCheck(
		check: Check,
		dryRun: boolean,
		signal?: AbortSignal,
	): Promise<CheckRunResult> {
		const nowMs = (this.deps.now ?? Date.now)();
		const ranAt = new Date(nowMs).toISOString();
		const base: CheckRunResult = {
			check: check.name,
			ran_at: ranAt,
			exit_code: null,
			timed_out: false,
			stdout: "",
			stderr: "",
			stdout_truncated: false,
			stderr_truncated: false,
			output_hash: null,
			fired: false,
			delivered: false,
			seeded: false,
			error: null,
		};

		const cancelled = { ...base, error: "check leadership lost" };
		if (signal?.aborted) return cancelled;
		if (this.running.has(check.id) && !this.running.get(check.id)?.aborted) {
			return { ...base, error: "check is already running" };
		}
		this.running.set(check.id, signal);
		const span = trace.getTracer("bound.platforms").startSpan("check.run");
		const startedAt = performance.now();
		let outcome = "error";
		try {
			if (!this.deps.exec) {
				outcome = "unavailable";
				const result = { ...base, error: "sandbox execution not available on this host" };
				if (!dryRun && !signal?.aborted) this.recordInfraFailure(check, ranAt, result.error);
				return result;
			}

			const timeoutSeconds = Math.min(
				Math.max(check.timeout_seconds, 1),
				MAX_CHECK_TIMEOUT_SECONDS,
			);
			let execResult: CheckExecResult;
			try {
				execResult = await this.deps.exec(check.command, {
					timeoutMs: timeoutSeconds * 1000,
					threadId: check.thread_id,
					...(signal && { signal }),
				});
			} catch (error) {
				if (signal?.aborted) {
					outcome = "leadership_lost";
					return cancelled;
				}
				outcome = "infra_error";
				const message = error instanceof Error ? error.message : String(error);
				this.deps.logger?.warn("[check-runner] Sandbox execution failed", {
					check: check.name,
					error: message,
				});
				if (!dryRun && !signal?.aborted) this.recordInfraFailure(check, ranAt, message);
				return { ...base, error: message };
			}
			if (signal?.aborted) {
				outcome = "leadership_lost";
				return cancelled;
			}

			const outputHash = hashCheckOutput(execResult.stdout);
			const stdout = capOutput(execResult.stdout);
			const stderr = capOutput(execResult.stderr);
			const { fire, seed } = evaluateCheckTrigger(check, execResult, outputHash);
			const result: CheckRunResult = {
				...base,
				exit_code: execResult.exitCode,
				timed_out: execResult.timedOut,
				stdout: stdout.text,
				stderr: stderr.text,
				stdout_truncated: stdout.truncated,
				stderr_truncated: stderr.truncated,
				output_hash: outputHash,
				fired: fire,
				seeded: seed,
			};

			if (dryRun) {
				outcome = "dry_run";
				span.setStatus({ code: SpanStatusCode.OK });
				return result;
			}

			result.delivered = this.persistRun(check, result, nowMs, signal);
			outcome = result.delivered ? "fired" : seed ? "seeded" : "quiet";
			span.setStatus({ code: SpanStatusCode.OK });
			if (seed) {
				this.deps.logger?.info(
					"[check-runner] Seeded on_change cursor (first run wakes nothing by design)",
					{ check: check.name },
				);
			}
			if (result.delivered) {
				this.deps.logger?.info("[check-runner] Check fired", {
					check: check.name,
					exit_code: result.exit_code,
				});
				this.deps.eventBus?.emit("connector:event", {
					trigger_key: `check:${check.name}`,
					handle_id: check.id,
					task_id: check.task_id,
					batch_size: 1,
				});
			}
			return result;
		} catch (error) {
			const exception = error instanceof Error ? error : new Error(String(error));
			span.recordException(exception);
			span.setStatus({ code: SpanStatusCode.ERROR, message: exception.message });
			throw error;
		} finally {
			if (this.running.get(check.id) === signal) this.running.delete(check.id);
			checkRunCounter.add(1, { outcome });
			checkRunDuration.record(performance.now() - startedAt, { outcome });
			span.end();
		}
	}

	/**
	 * Persists the run state and, when fired, the intake row in one
	 * transaction; `durable_work:written` is flushed after COMMIT (invariant #6).
	 * Returns whether an intake row was newly inserted.
	 */
	private persistRun(
		check: Check,
		result: CheckRunResult,
		nowMs: number,
		signal?: AbortSignal,
	): boolean {
		const durableWritten: Array<{ id: string; target_site_id: string }> = [];
		const persistDurable = this.deps.insertDurableWork ?? insertDurableWork;
		const slot = Math.floor(nowMs / checkIntervalMs(check));
		let delivered = false;
		if (signal?.aborted) return false;
		this.deps.db.transaction(() => {
			if (result.fired) {
				const id = randomUUID();
				const payload = JSON.stringify({
					check: check.name,
					command: check.command,
					trigger_mode: check.trigger_mode,
					exit_code: result.exit_code,
					timed_out: result.timed_out,
					stdout: result.stdout,
					stderr: result.stderr,
					stdout_truncated: result.stdout_truncated,
					stderr_truncated: result.stderr_truncated,
					previous_output_hash: check.last_output_hash,
					output_hash: result.output_hash,
					ran_at: result.ran_at,
				});
				const inserted = persistDurable(this.deps.db, {
					id,
					target_site_id: this.deps.siteId,
					kind: "check_intake",
					payload,
					idempotency_key: `check-${check.name}-${slot}`,
					expires_at: new Date(nowMs + PASSIVE_INTAKE_TTL_MS).toISOString(),
					ref_id: check.thread_id,
					source_site: this.deps.siteId,
					received_at: result.ran_at,
				});
				if (inserted) {
					delivered = true;
					durableWritten.push({ id, target_site_id: this.deps.siteId });
				}
			}
			const update: Record<string, unknown> = {
				last_run_at: result.ran_at,
				last_exit_code: result.exit_code,
				last_error: null,
			};
			if (check.trigger_mode === "on_change") update.last_output_hash = result.output_hash;
			if (delivered) update.last_fired_at = result.ran_at;
			updateRow(this.deps.db, "checks", check.id, update, this.deps.siteId);
		})();
		if (durableWritten.length > 0) emitDurableWorkWritten(durableWritten);
		return delivered;
	}

	/** Stamp the cadence anchor on an infrastructure failure so the check doesn't spin. */
	private recordInfraFailure(check: Check, ranAt: string, message: string): void {
		updateRow(
			this.deps.db,
			"checks",
			check.id,
			{ last_run_at: ranAt, last_exit_code: null, last_error: message.slice(0, 1024) },
			this.deps.siteId,
		);
	}
}

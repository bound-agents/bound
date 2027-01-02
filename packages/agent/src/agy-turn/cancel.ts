/**
 * Cancelling an external turn and killing what it started
 * (2026-12-29-antigravity-external-turns.md R-ET160 to R-ET164).
 *
 * {@link cancelAgyTurn} sends `session/cancel` at once and every
 * {@link AGY_CANCEL_INTERVAL_MS} until the prompt settles; at
 * {@link AGY_CANCEL_KILL_AFTER_MS} it stops sending and kills the harness and
 * its descendants (R-ET160). A prompt that rejects (the harness exited)
 * counts as settled.
 *
 * {@link AgyKillGate} ends a turn: a completed turn leaves its commands running
 * (R-ET162); a cancelled or failed one has every process it started killed and
 * confirmed gone (R-ET161). When that cannot be confirmed, the thread's
 * namespace is tainted, so no harness starts for it, and the guest restarts
 * once no prompt is open in it; a successful restart lifts the taints it
 * covered (R-ET164). A failed restart keeps them and is tried again at the
 * next `promptClosed` or, if no prompt opens or closes, on a retry timer that
 * starts at {@link AGY_RESTART_RETRY_MS} and doubles up to
 * {@link AGY_RESTART_RETRY_MAX_MS}.
 */
import { type AgyTimers, realAgyTimers } from "../agy-guest/memory";

export const AGY_CANCEL_INTERVAL_MS = 250;
export const AGY_CANCEL_KILL_AFTER_MS = 5_000;
export const AGY_RESTART_RETRY_MS = 1_000;
export const AGY_RESTART_RETRY_MAX_MS = 30_000;

export interface AgyCancelOptions {
	timers?: AgyTimers;
	/** Settles when the prompt resolves (or rejects). */
	resolved: Promise<unknown>;
	/** Sends one `session/cancel`; failures are ignored. */
	sendCancel: () => void | Promise<void>;
	/** Kills the harness and its descendants. */
	killHarness: () => Promise<void>;
}

export function cancelAgyTurn(options: AgyCancelOptions): Promise<"resolved" | "killed"> {
	const timers = options.timers ?? realAgyTimers;
	const started = timers.now();
	return new Promise((resolve, reject) => {
		let done = false;
		let tick: unknown = null;
		let kill: unknown = null;
		const stop = () => {
			done = true;
			if (tick !== null) timers.clearTimeout(tick);
			if (kill !== null) timers.clearTimeout(kill);
			tick = kill = null;
		};
		const send = () => {
			tick = null;
			if (done || timers.now() - started >= AGY_CANCEL_KILL_AFTER_MS) return;
			try {
				void Promise.resolve(options.sendCancel()).catch(() => {});
			} catch {
				// A cancel that fails to send changes nothing; the next one follows.
			}
			tick = timers.setTimeout(send, AGY_CANCEL_INTERVAL_MS);
		};
		void options.resolved.then(
			() => {
				if (done) return;
				stop();
				resolve("resolved");
			},
			() => {
				if (done) return;
				stop();
				resolve("resolved");
			},
		);
		kill = timers.setTimeout(() => {
			kill = null;
			if (done) return;
			stop();
			options.killHarness().then(() => resolve("killed"), reject);
		}, AGY_CANCEL_KILL_AFTER_MS);
		send();
	});
}

/** A harness start refused for a thread whose processes were not confirmed gone (R-ET164). */
export class AgyNamespaceTaintedError extends Error {
	override readonly name = "AgyNamespaceTaintedError";
	constructor(readonly runId: string) {
		super(`harness ${runId} cannot start until the harness guest restarts`);
	}
}

/** The processes a turn started. */
export interface AgyTurnProcesses {
	kill(): Promise<void>;
	/** True once every process is confirmed gone. */
	confirmGone(): Promise<boolean>;
}

export type AgyTurnEnd = "completed" | "cancelled" | "failed";

export interface AgyKillGateOptions {
	/** Prompts open in the guest now. */
	openPrompts: () => number;
	restartGuest: () => Promise<void>;
	timers?: AgyTimers;
	/** First delay before retrying a failed restart; doubles up to {@link AGY_RESTART_RETRY_MAX_MS}. */
	retryDelayMs?: number;
}

export class AgyKillGate {
	private readonly tainted = new Set<string>();
	private pending = false;
	private restarting = false;
	private readonly timers: AgyTimers;
	private readonly firstRetryMs: number;
	private retryMs: number;
	private retry: unknown = null;

	constructor(private readonly options: AgyKillGateOptions) {
		this.timers = options.timers ?? realAgyTimers;
		this.firstRetryMs = options.retryDelayMs ?? AGY_RESTART_RETRY_MS;
		this.retryMs = this.firstRetryMs;
	}

	/** Clears an armed restart retry. */
	dispose(): void {
		this.clearRetry();
	}

	isTainted(runId: string): boolean {
		return this.tainted.has(runId);
	}

	/** The guest must restart before the tainted threads may start a harness. */
	get guestRestartPending(): boolean {
		return this.pending || this.restarting;
	}

	assertMayStart(runId: string): void {
		if (this.tainted.has(runId)) throw new AgyNamespaceTaintedError(runId);
	}

	async endTurn(
		runId: string,
		end: AgyTurnEnd,
		procs: AgyTurnProcesses,
	): Promise<{ killed: boolean; confirmed: boolean }> {
		if (end === "completed") return { killed: false, confirmed: true };
		let confirmed = false;
		try {
			await procs.kill();
			confirmed = (await procs.confirmGone()) === true;
		} catch {
			confirmed = false;
		}
		if (!confirmed) {
			this.tainted.add(runId);
			this.pending = true;
			await this.maybeRestart();
		}
		return { killed: true, confirmed };
	}

	/** A prompt in the guest closed: a pending restart may run now. */
	promptClosed(): Promise<void> {
		return this.maybeRestart();
	}

	private clearRetry(): void {
		if (this.retry !== null) this.timers.clearTimeout(this.retry);
		this.retry = null;
	}

	private armRetry(): void {
		this.clearRetry();
		const delay = this.retryMs;
		this.retryMs = Math.min(delay * 2, AGY_RESTART_RETRY_MAX_MS);
		this.retry = this.timers.setTimeout(() => {
			this.retry = null;
			void this.maybeRestart();
		}, delay);
	}

	private async maybeRestart(): Promise<void> {
		if (!this.pending || this.restarting || this.options.openPrompts() > 0) return;
		this.clearRetry();
		this.restarting = true;
		this.pending = false;
		const covered = new Set(this.tainted);
		let ok = false;
		try {
			await this.options.restartGuest();
			ok = true;
		} catch {
			this.pending = true;
		} finally {
			this.restarting = false;
		}
		if (!ok) {
			this.armRetry();
			return;
		}
		this.retryMs = this.firstRetryMs;
		for (const runId of covered) this.tainted.delete(runId);
		await this.maybeRestart();
	}
}

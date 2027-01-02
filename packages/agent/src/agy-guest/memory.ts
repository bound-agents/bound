/**
 * Harness memory in the harness guest
 * (2026-12-29-antigravity-external-turns.md R-ET52, R-ET54, R-ET55, R-ET56).
 *
 * Every starting, running, or stopping harness holds {@link AGY_HARNESS_MEMORY_MIB}.
 * The guest's memory less its overhead is the only limit on their number. When
 * a new harness does not fit, harnesses without an open prompt are stopped,
 * longest idle first and those with a running command last; a stopped
 * harness keeps its memory until it has stopped. When no harness can be
 * stopped, the start waits until one stops or becomes stoppable, and fails
 * after 60 seconds.
 */
import { AGY_GUEST_OVERHEAD_MIB, AGY_HARNESS_MEMORY_MIB, AGY_MEMORY_WAIT_MS } from "./constants";

/** A start that found no guest memory in time: fails before the prompt, no route backoff (R-ET56). */
export class AgyGuestMemoryError extends Error {
	readonly reason = "guest_memory" as const;
	readonly backoff = false;
	constructor(waitedMs: number) {
		super(`the Antigravity harness guest had no memory for another harness after ${waitedMs} ms`);
		this.name = "AgyGuestMemoryError";
	}
}

export interface AgyTimers {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const realAgyTimers: AgyTimers = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => {
		const handle = setTimeout(fn, ms);
		(handle as { unref?: () => void }).unref?.();
		return handle;
	},
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Holding {
	/** `stopping`: evicted, memory still in use until the harness has stopped. */
	state: "starting" | "running" | "stopping";
	openPrompts: number;
	commands: number;
	/** When it last had neither an open prompt nor a running command. */
	idleSince: number;
	/** A stopping harness has stopped; its memory is freed once its eviction finishes. */
	released?: boolean;
}

export interface AgyReserveOptions {
	/** Stop the harness and its commands; resolves once it has stopped. */
	evict: (runId: string) => Promise<void>;
	/** Called once when the start has to wait (R-ET56). */
	onWaiting?: () => void;
	/** Stops the wait; the reservation then rejects and holds nothing. */
	signal?: AbortSignal;
}

export interface AgyMemoryLedgerOptions {
	guestMemoryMiB: number;
	overheadMiB?: number;
	harnessMiB?: number;
	waitMs?: number;
	timers?: AgyTimers;
}

export class AgyMemoryLedger {
	readonly capacity: number;
	private readonly holdings = new Map<string, Holding>();
	private readonly waiters = new Set<() => void>();
	private readonly waitMs: number;
	private readonly timers: AgyTimers;

	constructor(options: AgyMemoryLedgerOptions) {
		const overhead = options.overheadMiB ?? AGY_GUEST_OVERHEAD_MIB;
		const per = options.harnessMiB ?? AGY_HARNESS_MEMORY_MIB;
		this.capacity = Math.max(0, Math.floor((options.guestMemoryMiB - overhead) / per));
		this.waitMs = options.waitMs ?? AGY_MEMORY_WAIT_MS;
		this.timers = options.timers ?? realAgyTimers;
	}

	get reserved(): number {
		return this.holdings.size;
	}

	has(runId: string): boolean {
		return this.holdings.has(runId);
	}

	/** Whether any harness has an open prompt or a running command (R-ET50). */
	get busy(): boolean {
		for (const h of this.holdings.values()) if (h.openPrompts > 0 || h.commands > 0) return true;
		return false;
	}

	/** Prompts open across every harness; running commands do not count (R-ET162, R-ET164). */
	get openPrompts(): number {
		let n = 0;
		for (const h of this.holdings.values()) n += h.openPrompts;
		return n;
	}

	isIdle(runId: string): boolean {
		const h = this.holdings.get(runId);
		return h !== undefined && h.state === "running" && h.openPrompts === 0 && h.commands === 0;
	}

	/** Reserve one harness's memory for `runId`, stopping idle harnesses or waiting (R-ET54–R-ET56). */
	async reserve(runId: string, options: AgyReserveOptions): Promise<void> {
		if (this.holdings.has(runId)) throw new Error(`harness ${runId} already holds guest memory`);
		const deadline = this.timers.now() + this.waitMs;
		let announced = false;
		for (;;) {
			if (options.signal?.aborted)
				throw new Error(`harness ${runId} stopped waiting for guest memory`);
			if (this.holdings.size < this.capacity) {
				this.holdings.set(runId, {
					state: "starting",
					openPrompts: 0,
					commands: 0,
					idleSince: this.timers.now(),
				});
				return;
			}
			const victim = this.evictionCandidate();
			if (victim) {
				await this.evict(victim, options);
				continue;
			}
			const left = deadline - this.timers.now();
			if (left <= 0) throw new AgyGuestMemoryError(this.waitMs);
			if (!announced) {
				announced = true;
				options.onWaiting?.();
			}
			await this.waitForChange(left, options.signal);
		}
	}

	/**
	 * Stop `victim`, keeping its memory counted until the stop has finished, so
	 * no other start takes it first; restore the holding when the stop fails.
	 */
	private async evict(victim: string, options: AgyReserveOptions): Promise<void> {
		const holding = this.holdings.get(victim);
		if (!holding) return;
		holding.state = "stopping";
		try {
			await options.evict(victim);
		} catch (error) {
			if (this.holdings.get(victim) === holding) {
				if (holding.released) this.release(victim, true);
				else {
					holding.state = "running";
					this.wake();
				}
			}
			throw error;
		}
		// The caller claims the freed memory next, before any waiter wakes.
		if (this.holdings.get(victim) === holding) this.holdings.delete(victim);
	}

	/** The harness to stop first: no open prompt, not starting; no commands before commands, then longest idle. */
	private evictionCandidate(): string | null {
		let best: [string, Holding] | null = null;
		for (const entry of this.holdings) {
			const h = entry[1];
			if (h.state !== "running" || h.openPrompts > 0) continue;
			if (!best) {
				best = entry;
				continue;
			}
			const b = best[1];
			const hasCmd = h.commands > 0 ? 1 : 0;
			const bestCmd = b.commands > 0 ? 1 : 0;
			if (hasCmd < bestCmd || (hasCmd === bestCmd && h.idleSince < b.idleSince)) best = entry;
		}
		return best ? best[0] : null;
	}

	private waitForChange(ms: number, signal?: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				this.timers.clearTimeout(handle);
				this.waiters.delete(done);
				signal?.removeEventListener("abort", done);
				resolve();
			};
			const handle = this.timers.setTimeout(done, ms);
			this.waiters.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	}

	/** Let waiting starts look again: memory was freed or a harness became stoppable. */
	private wake(): void {
		for (const wake of [...this.waiters]) wake();
	}

	markRunning(runId: string): void {
		const h = this.holdings.get(runId);
		if (h?.state !== "starting") return;
		h.state = "running";
		h.idleSince = this.timers.now();
		if (h.openPrompts === 0) this.wake();
	}

	/**
	 * Free the memory of a harness that stopped, waking waiting starts. A
	 * harness being evicted keeps its memory until its eviction has finished.
	 */
	release(runId: string, force = false): void {
		const h = this.holdings.get(runId);
		if (!h) return;
		if (h.state === "stopping" && !force) {
			h.released = true;
			return;
		}
		this.holdings.delete(runId);
		this.wake();
	}

	adjust(runId: string, delta: { prompts?: number; commands?: number }): void {
		const h = this.holdings.get(runId);
		if (!h) return;
		const hadPrompt = h.openPrompts > 0;
		const wasActive = hadPrompt || h.commands > 0;
		h.openPrompts = Math.max(0, h.openPrompts + (delta.prompts ?? 0));
		h.commands = Math.max(0, h.commands + (delta.commands ?? 0));
		if (wasActive && h.openPrompts === 0 && h.commands === 0) h.idleSince = this.timers.now();
		if (hadPrompt && h.openPrompts === 0 && h.state === "running") this.wake();
	}
}

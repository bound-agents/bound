/**
 * Keyed cache for agent turn state that must survive MainAgentLoop teardown
 * (e.g. across client-tool defer/wakeup cycles) while staying bounded in
 * lifetime to match the upstream prompt-cache TTL. Generic so @bound/core
 * stays free of agent-internal types.
 */
export interface TurnStateStore<T = unknown> {
	get(threadId: string): T | undefined;
	set(threadId: string, state: T): void;
	delete(threadId: string): void;
}

interface Entry<T> {
	state: T;
	storedAt: number;
}

/** Handle for a scheduled idle sweep. */
export interface TurnStateSweepHandle {
	cancel(): void;
}

export interface InMemoryTurnStateStoreOptions {
	/** Clock in epoch milliseconds. Defaults to `Date.now`. */
	now?: () => number;
	/**
	 * Schedules the idle sweep. Defaults to an unref'd `setTimeout`, so a
	 * pending sweep never keeps the process alive.
	 */
	schedule?: (fn: () => void, delayMs: number) => TurnStateSweepHandle;
}

function defaultSchedule(fn: () => void, delayMs: number): TurnStateSweepHandle {
	const timer = setTimeout(fn, delayMs);
	(timer as { unref?: () => void }).unref?.();
	return { cancel: () => clearTimeout(timer) };
}

/**
 * In-memory TurnStateStore with TTL-based eviction.
 *
 * Entries are kept in the Map in write order: `set` deletes and re-inserts
 * the key, so the head of the Map is always the oldest write. Expired entries
 * are reclaimed from the head on every `set`/`get` (amortized O(1), never a
 * full scan) and by a single idle sweep timer armed for the oldest entry's
 * expiry, so threads that are never read again still release their state.
 *
 * TTL should be set SHORTER than the upstream prompt-cache TTL. Anthropic's
 * 5-minute cache refreshes on each read so practical lifetime exceeds 5m,
 * but we can't rely on that — if our store reports warm but the upstream
 * cache has evicted, we pay cache_write premiums for nothing. Conservative
 * defaults: 4 minutes for the 5m tier, 55 minutes for the 1h tier.
 */
export class InMemoryTurnStateStore<T> implements TurnStateStore<T> {
	private readonly entries = new Map<string, Entry<T>>();
	private readonly ttlMs: number;
	private readonly now: () => number;
	private readonly schedule: (fn: () => void, delayMs: number) => TurnStateSweepHandle;
	private sweepHandle: TurnStateSweepHandle | null = null;

	constructor(ttlMs = 4 * 60 * 1000, options: InMemoryTurnStateStoreOptions = {}) {
		this.ttlMs = ttlMs;
		this.now = options.now ?? Date.now;
		this.schedule = options.schedule ?? defaultSchedule;
	}

	get(threadId: string): T | undefined {
		const now = this.now();
		this.evictExpired(now);
		const entry = this.entries.get(threadId);
		if (!entry) return undefined;
		if (this.isExpired(entry, now)) {
			// Out-of-order clocks can leave an expired entry behind the head.
			this.entries.delete(threadId);
			this.rearm();
			return undefined;
		}
		return entry.state;
	}

	set(threadId: string, state: T): void {
		const now = this.now();
		this.evictExpired(now);
		// Re-insert so the Map's iteration order stays oldest-write-first.
		this.entries.delete(threadId);
		this.entries.set(threadId, { state, storedAt: now });
		this.rearm();
	}

	delete(threadId: string): void {
		this.entries.delete(threadId);
		if (this.entries.size === 0) this.cancelSweep();
	}

	/** Reclaims every expired entry at the head of the store. */
	sweep(): void {
		this.evictExpired(this.now());
		this.rearm();
	}

	/** Test/debug helper — number of retained entries. */
	size(): number {
		return this.entries.size;
	}

	private isExpired(entry: Entry<T>, now: number): boolean {
		return now - entry.storedAt > this.ttlMs;
	}

	private evictExpired(now: number): void {
		for (const [key, entry] of this.entries) {
			if (!this.isExpired(entry, now)) break;
			this.entries.delete(key);
		}
	}

	/** Keeps exactly one sweep armed while the store holds entries. */
	private rearm(): void {
		if (this.entries.size === 0) {
			this.cancelSweep();
			return;
		}
		if (this.sweepHandle) return;
		const oldest = this.entries.values().next().value as Entry<T>;
		const delayMs = Math.max(0, oldest.storedAt + this.ttlMs - this.now() + 1);
		this.sweepHandle = this.schedule(() => {
			this.sweepHandle = null;
			this.sweep();
		}, delayMs);
	}

	private cancelSweep(): void {
		this.sweepHandle?.cancel();
		this.sweepHandle = null;
	}
}

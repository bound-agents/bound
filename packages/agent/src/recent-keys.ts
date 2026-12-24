/**
 * A bounded set of recently seen keys, each live until its own expiry.
 *
 * Entries leave when they expire or, past `maxEntries`, oldest-inserted first.
 * Re-adding a key refreshes both its expiry and its insertion position. Expired
 * entries are pruned from the oldest end on every access, so the set never
 * holds more than `maxEntries` keys and an expired key never reports present.
 */
export class RecentKeys {
	private readonly entries = new Map<string, number>();

	constructor(
		private readonly maxEntries: number,
		private readonly now: () => number = Date.now,
	) {
		if (!Number.isInteger(maxEntries) || maxEntries < 1) {
			throw new RangeError(`RecentKeys maxEntries must be a positive integer, got ${maxEntries}`);
		}
	}

	/** True while `key` was added and its expiry has not passed. */
	has(key: string): boolean {
		this.prune();
		const expiresAt = this.entries.get(key);
		return expiresAt !== undefined && expiresAt > this.now();
	}

	/** Remember `key` until `expiresAtMs` (epoch milliseconds). */
	add(key: string, expiresAtMs: number): void {
		this.entries.delete(key);
		this.entries.set(key, expiresAtMs);
		this.prune();
	}

	get size(): number {
		return this.entries.size;
	}

	private prune(): void {
		const now = this.now();
		for (const [key, expiresAt] of this.entries) {
			if (this.entries.size <= this.maxEntries && expiresAt > now) break;
			this.entries.delete(key);
		}
	}
}

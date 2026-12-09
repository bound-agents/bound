/**
 * Lightweight stale-while-revalidate (SWR) client cache for web UI views.
 *
 * Views read `peekCache(key)` synchronously at initialization so revisiting a
 * tab renders the last known snapshot immediately with no loading-skeleton
 * flash, then call `fetchCached(key, fetcher)` on mount:
 *
 * - **Fresh** (`age < staleTimeMs`): returns the cached value without issuing
 *   a network request.
 * - **Stale** (`age >= staleTimeMs`): serves the cached value via `peekCache`
 *   and performs a single deduplicated background revalidation.
 * - **In-flight deduplication**: concurrent callers for the same key (for
 *   example, `BoundarySchematic` and `McpServersView` mounting together) share
 *   one network request.
 * - **Mutations & polls**: pass `{ force: true }` to bypass the freshness window
 *   and refresh the cache immediately; failed refreshes preserve any prior
 *   cached value.
 */

const DEFAULT_STALE_TIME_MS = 15_000;

interface CacheEntry<T> {
	data: T;
	updatedAt: number;
}

export interface FetchCachedOptions {
	/** How long a cached entry is considered fresh before revalidating (ms). */
	staleTimeMs?: number;
	/** Bypass the freshness window and always hit the network. */
	force?: boolean;
}

const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();

/** Read a cached value synchronously (even if stale), or `undefined` on miss. */
export function peekCache<T>(key: string): T | undefined {
	const entry = cache.get(key);
	return entry ? (entry.data as T) : undefined;
}

/** True when `key` has a cached value younger than `staleTimeMs`. */
export function isCacheFresh(key: string, staleTimeMs = DEFAULT_STALE_TIME_MS): boolean {
	const entry = cache.get(key);
	if (!entry) return false;
	return Date.now() - entry.updatedAt < staleTimeMs;
}

/** Write or update a cache entry directly (e.g. after a local mutation). */
export function setCache<T>(key: string, data: T): T {
	// A local mutation supersedes any request already reading the old state.
	inflight.delete(key);
	cache.set(key, { data, updatedAt: Date.now() });
	return data;
}

/**
 * Drop one key or every key sharing a prefix (when `keyOrPrefix` ends with `":"`).
 * With no argument, clears the entire cache and in-flight table.
 */
export function invalidateCache(keyOrPrefix?: string): void {
	if (keyOrPrefix === undefined) {
		clearSwrCache();
		return;
	}
	if (keyOrPrefix.endsWith(":")) {
		for (const k of cache.keys()) {
			if (k.startsWith(keyOrPrefix)) cache.delete(k);
		}
		for (const k of inflight.keys()) {
			if (k.startsWith(keyOrPrefix)) inflight.delete(k);
		}
		return;
	}
	cache.delete(keyOrPrefix);
	inflight.delete(keyOrPrefix);
}

/** Clear all cached entries and in-flight promises (used by test harness teardown). */
export function clearSwrCache(): void {
	cache.clear();
	inflight.clear();
}

/**
 * Fetch `key` with stale-while-revalidate semantics and in-flight deduplication.
 *
 * When `force` is false and a fresh entry exists, resolves immediately from
 * cache without invoking `fetcher`. Otherwise invokes `fetcher` (reusing any
 * in-flight promise for the same key when not forced), writes the resolved
 * value into the cache only while the request still owns the key, and returns
 * it to its callers even if superseded. Errors leave existing data untouched.
 */
export async function fetchCached<T>(
	key: string,
	fetcher: () => Promise<T>,
	options: FetchCachedOptions = {},
): Promise<T> {
	const { staleTimeMs = DEFAULT_STALE_TIME_MS, force = false } = options;

	if (!force && isCacheFresh(key, staleTimeMs)) {
		return cache.get(key)?.data as T;
	}

	if (!force) {
		const pending = inflight.get(key);
		if (pending) return pending as Promise<T>;
	}

	// Wrap synchronous fetcher throws as rejections without delaying invocation.
	const load = async () => fetcher();
	const promise: Promise<T> = load().then((data) => {
		if (inflight.get(key) === promise) {
			cache.set(key, { data, updatedAt: Date.now() });
		}
		return data;
	});

	inflight.set(key, promise);
	const clear = () => {
		if (inflight.get(key) === promise) {
			inflight.delete(key);
		}
	};
	promise.then(clear, clear);
	return promise;
}

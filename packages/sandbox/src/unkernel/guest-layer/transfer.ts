/**
 * Moving guest root layer objects between hosts (#817).
 *
 * The origin answers byte ranges of objects named by a manifest it published
 * or holds ({@link readGuestLayerObject}); the receiver fetches every object a
 * manifest names through {@link GuestLayerStore.fetch}, which resumes partial
 * downloads and verifies each object's SHA-256 before it becomes visible
 * ({@link fetchGuestLayer}). {@link GuestLayerPrefetcher} runs that in the
 * background when the replicated row changes and retries with backoff while the
 * origin is offline. The transport (the relay) is injected as a
 * {@link GuestLayerRangeReader}.
 */

import { readdirSync, statfsSync } from "node:fs";
import { isObjectHash, manifestObjects, manifestTotals } from "./manifest";
import { loadManifest, readGuestLayerState, writeGuestLayerState } from "./state";
import {
	GUEST_LAYER_FETCH_SLICE_BYTES,
	GUEST_LAYER_MANIFEST_MAX_BYTES,
	GuestLayerIntegrityError,
	type GuestLayerStore,
} from "./store";
import { DEFAULT_GUEST_LAYER_LIMITS, type GuestLayerLimits } from "./tree";

/** One range of one object, as the origin answers it. */
export interface GuestLayerRange {
	/** Total size of the object. */
	size: number;
	data: Uint8Array;
}

/** Reads a range of object `hash` (of manifest `manifest`) from the origin. */
export type GuestLayerRangeReader = (request: {
	manifest: string;
	hash: string;
	offset: number;
	length: number;
}) => Promise<GuestLayerRange>;

/** The origin's build has no `guest_layer_read` handler. */
export class GuestLayerPeerUnsupportedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GuestLayerPeerUnsupportedError";
	}
}

/** The origin is offline, unknown, or did not answer in time. */
export class GuestLayerPeerUnavailableError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GuestLayerPeerUnavailableError";
	}
}

/** The origin refused the request (object not part of a manifest it holds). */
export class GuestLayerReadRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "GuestLayerReadRefusedError";
	}
}

// ---------------------------------------------------------------------------
// Origin side
// ---------------------------------------------------------------------------

/** Manifests this host's state files record (base, published, pending), across distros. */
export function heldGuestLayerManifests(store: GuestLayerStore): Set<string> {
	const held = new Set<string>();
	let names: string[];
	try {
		names = readdirSync(store.root);
	} catch {
		return held;
	}
	for (const name of names) {
		const m = /^state-([a-z0-9]+)\.json$/.exec(name);
		if (!m?.[1]) continue;
		const state = readGuestLayerState(store, m[1]);
		for (const hash of [state.base, state.published, ...state.pending]) {
			if (hash) held.add(hash);
		}
	}
	return held;
}

/** Object sets of recently served manifests; manifests are immutable, so entries never go stale. */
const OBJECT_SET_CACHE = new Map<string, ReadonlySet<string>>();
const OBJECT_SET_CACHE_LIMIT = 8;

function objectsOf(store: GuestLayerStore, manifest: string): ReadonlySet<string> | null {
	const cached = OBJECT_SET_CACHE.get(manifest);
	if (cached) return cached;
	const parsed = loadManifest(store, manifest);
	if (!parsed) return null;
	const set = new Set(manifestObjects(parsed).keys());
	if (OBJECT_SET_CACHE.size >= OBJECT_SET_CACHE_LIMIT) {
		const oldest = OBJECT_SET_CACHE.keys().next().value;
		if (oldest !== undefined) OBJECT_SET_CACHE.delete(oldest);
	}
	OBJECT_SET_CACHE.set(manifest, set);
	return set;
}

/**
 * Answer one range request. Only objects of a manifest in `held` (the
 * manifest itself included) are served, by hash; anything else is refused
 * with {@link GuestLayerReadRefusedError}. Never touches a path a request
 * names: the only path is the store's own `objects/<sha256>`.
 */
export function readGuestLayerObject(
	store: GuestLayerStore,
	held: ReadonlySet<string>,
	request: { manifest: string; hash: string; offset: number; length: number },
): GuestLayerRange {
	const { manifest, hash, offset, length } = request;
	if (!isObjectHash(manifest) || !isObjectHash(hash)) {
		throw new GuestLayerReadRefusedError("guest layer read names an invalid hash");
	}
	if (!held.has(manifest) || !store.has(manifest)) {
		throw new GuestLayerReadRefusedError(`guest layer manifest ${manifest} is not held here`);
	}
	if (hash !== manifest && !objectsOf(store, manifest)?.has(hash)) {
		throw new GuestLayerReadRefusedError(
			`object ${hash} is not part of guest layer manifest ${manifest}`,
		);
	}
	if (!store.has(hash)) {
		throw new GuestLayerReadRefusedError(`object ${hash} is not in the store here`);
	}
	const size = store.size(hash);
	const capped = Math.min(length, GUEST_LAYER_FETCH_SLICE_BYTES);
	return { size, data: offset >= size ? new Uint8Array(0) : store.readSlice(hash, offset, capped) };
}

// ---------------------------------------------------------------------------
// Receiver side
// ---------------------------------------------------------------------------

/** Defaults: two objects in flight and 8 MiB/s, so a layer never crowds out inference relays. */
const GUEST_LAYER_FETCH_CONCURRENCY = 2;
const GUEST_LAYER_FETCH_BYTES_PER_SECOND = 8 * 1024 * 1024;

type GuestLayerFetchState = "complete" | "unsupported" | "offline" | "failed";

export interface GuestLayerFetchStatus {
	state: GuestLayerFetchState;
	manifest: string;
	/** Objects the manifest names (the manifest itself not counted). */
	objects: number;
	/** Objects still missing locally. */
	missing: number;
	/** Bytes received in this run. */
	bytes: number;
	/** Operator-facing reason when not complete. */
	error?: string;
}

/** Paces transfers. `now` is elapsed time, so a wall-clock step cannot stall them. */
interface Clock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: Clock = {
	now: () => performance.now(),
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Paces received bytes to a rate shared by every concurrent worker. */
class RateLimiter {
	private nextFreeMs = 0;
	constructor(
		private readonly bytesPerSecond: number,
		private readonly clock: Clock,
	) {}

	async take(bytes: number): Promise<void> {
		if (!(this.bytesPerSecond > 0) || !Number.isFinite(this.bytesPerSecond)) return;
		const now = this.clock.now();
		const start = Math.max(now, this.nextFreeMs);
		this.nextFreeMs = start + (bytes / this.bytesPerSecond) * 1000;
		if (start > now) await this.clock.sleep(start - now);
	}
}

export interface FetchGuestLayerOptions {
	store: GuestLayerStore;
	manifest: string;
	read: GuestLayerRangeReader;
	/** Totals the replicated row states; a manifest that disagrees is refused before any object is fetched. */
	expect?: { files: number; bytes: number };
	limits?: Partial<GuestLayerLimits>;
	/** Free bytes on the store's filesystem (tests inject it); null when unknown. */
	freeBytes?: (dir: string) => number | null;
	concurrency?: number;
	bytesPerSecond?: number;
	sliceBytes?: number;
	signal?: AbortSignal;
	clock?: Clock;
}

function realFreeBytes(dir: string): number | null {
	try {
		const s = statfsSync(dir);
		return Number(s.bavail) * Number(s.bsize);
	} catch {
		return null;
	}
}

function classify(error: unknown): { state: GuestLayerFetchState; error: string } {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof GuestLayerPeerUnsupportedError)
		return { state: "unsupported", error: message };
	if (error instanceof GuestLayerPeerUnavailableError) return { state: "offline", error: message };
	return { state: "failed", error: message };
}

/**
 * Fetch manifest `manifest` and every object it names that the store lacks.
 * Partial downloads resume; every object is verified against its hash. Never
 * throws: the outcome is a status the caller reports or retries on.
 */
export async function fetchGuestLayer(
	options: FetchGuestLayerOptions,
): Promise<GuestLayerFetchStatus> {
	const { store, manifest, read } = options;
	const clock = options.clock ?? REAL_CLOCK;
	const sliceBytes = Math.min(
		options.sliceBytes ?? GUEST_LAYER_FETCH_SLICE_BYTES,
		GUEST_LAYER_FETCH_SLICE_BYTES,
	);
	const limiter = new RateLimiter(
		options.bytesPerSecond ?? GUEST_LAYER_FETCH_BYTES_PER_SECOND,
		clock,
	);
	let bytes = 0;
	const status = (
		state: GuestLayerFetchState,
		objects: number,
		missing: number,
		error?: string,
	) => ({
		state,
		manifest,
		objects,
		missing,
		bytes,
		...(error ? { error } : {}),
	});

	const reader = (hash: string) => async (_h: string, offset: number, length: number) => {
		if (options.signal?.aborted)
			throw new GuestLayerPeerUnavailableError("guest layer fetch was stopped");
		await limiter.take(length);
		const range = await read({ manifest, hash, offset, length });
		bytes += range.data.length;
		return range.data;
	};

	const limits = { ...DEFAULT_GUEST_LAYER_LIMITS, ...options.limits };
	try {
		if (!store.has(manifest)) {
			// The manifest's size is unknown until the origin answers once.
			const first = await read({ manifest, hash: manifest, offset: 0, length: 1 });
			if (
				!Number.isSafeInteger(first.size) ||
				first.size < 0 ||
				first.size > GUEST_LAYER_MANIFEST_MAX_BYTES
			) {
				return status(
					"failed",
					0,
					1,
					`guest layer manifest ${manifest}: origin reports ${first.size} bytes, over the ${GUEST_LAYER_MANIFEST_MAX_BYTES}-byte manifest limit`,
				);
			}
			await store.fetch(manifest, first.size, reader(manifest), sliceBytes);
		}
	} catch (error) {
		const c = classify(error);
		return status(c.state, 0, 1, `guest layer manifest ${manifest}: ${c.error}`);
	}
	const parsed = loadManifest(store, manifest);
	if (!parsed)
		return status("failed", 0, 0, `guest layer manifest ${manifest} is not a valid manifest`);
	const objects = manifestObjects(parsed);
	const totals = manifestTotals(parsed);
	const refuse = (why: string) =>
		status("failed", objects.size, objects.size, `guest layer manifest ${manifest}: ${why}`);
	if (parsed.entries.length > limits.maxEntries) {
		return refuse(`${parsed.entries.length} entries, over the entry limit of ${limits.maxEntries}`);
	}
	if (totals.bytes > limits.maxBytes) {
		return refuse(`${totals.bytes} bytes of files, over the layer limit of ${limits.maxBytes}`);
	}
	for (const [hash, size] of objects) {
		if (size > limits.maxFileBytes) {
			return refuse(
				`object ${hash} of ${size} bytes is over the per-file limit of ${limits.maxFileBytes}`,
			);
		}
	}
	if (
		options.expect &&
		(options.expect.files !== totals.files || options.expect.bytes !== totals.bytes)
	) {
		return refuse(
			`names ${totals.files} files / ${totals.bytes} bytes, but the replicated row says ${options.expect.files} / ${options.expect.bytes}`,
		);
	}
	const queue = [...objects].filter(([hash]) => !store.has(hash));
	const needed = queue.reduce((n, [, size]) => n + size, 0);
	const free = (options.freeBytes ?? realFreeBytes)(store.root);
	if (free !== null && needed > free) {
		return refuse(`needs ${needed} bytes but the store's disk has ${free} free`);
	}
	const failure: { first: { state: GuestLayerFetchState; error: string } | null } = { first: null };

	const worker = async () => {
		for (;;) {
			if (failure.first || options.signal?.aborted) return;
			const next = queue.shift();
			if (!next) return;
			const [hash, size] = next;
			try {
				await store.fetch(hash, size, reader(hash), sliceBytes);
			} catch (error) {
				// An integrity failure already deleted the part; any failure ends this run.
				if (error instanceof GuestLayerIntegrityError) {
					failure.first = { state: "failed", error: error.message };
				} else {
					failure.first ??= classify(error);
				}
			}
		}
	};
	const n = Math.max(1, Math.min(options.concurrency ?? GUEST_LAYER_FETCH_CONCURRENCY, 8));
	await Promise.all(Array.from({ length: n }, worker));
	const missing = [...objects.keys()].filter((h) => !store.has(h)).length;
	const firstError = failure.first;
	if (firstError) return status(firstError.state, objects.size, missing, firstError.error);
	if (missing > 0) return status("offline", objects.size, missing, "guest layer fetch was stopped");
	return status("complete", objects.size, 0);
}

// ---------------------------------------------------------------------------
// Background prefetch
// ---------------------------------------------------------------------------

/** First retry after an offline origin; doubles up to the cap. */
const GUEST_LAYER_RETRY_MIN_MS = 30_000;
const GUEST_LAYER_RETRY_MAX_MS = 30 * 60_000;

export interface GuestLayerPrefetchTarget {
	distro: string;
	manifest: string;
	/** Site id of the row's origin. */
	origin: string;
	/** File count and bytes the replicated row states; a manifest that disagrees is refused. */
	files: number;
	bytes: number;
}

export interface GuestLayerPrefetcherOptions {
	store: GuestLayerStore;
	/** Reader that relays to `origin`. */
	readerFor: (origin: string) => GuestLayerRangeReader;
	onStatus?: (target: GuestLayerPrefetchTarget, status: GuestLayerFetchStatus) => void;
	retryMinMs?: number;
	retryMaxMs?: number;
	concurrency?: number;
	bytesPerSecond?: number;
	sliceBytes?: number;
	/** Layer limits checked against a fetched manifest before any object is fetched. */
	limits?: Partial<GuestLayerLimits>;
	clock?: Clock;
	/** Timer used to schedule retries (tests inject a fake). */
	setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

const realTimer = (fn: () => void, ms: number) => {
	const t = setTimeout(fn, ms);
	(t as { unref?: () => void }).unref?.();
	return { cancel: () => clearTimeout(t) };
};

interface DistroJob {
	target: GuestLayerPrefetchTarget;
	running: Promise<void> | null;
	retry: { cancel(): void } | null;
	delayMs: number;
	status: GuestLayerFetchStatus | null;
	abort: AbortController;
}

/**
 * Fetches a distro's replicated layer in the background. {@link request} on a
 * row change records the manifest as a pending transfer (so collection keeps
 * its partial downloads) and starts a fetch; a newer request for the same
 * distro supersedes an older one. An offline, failed or unsupported origin is
 * retried with exponential backoff, one fetch per distro at a time, so it never
 * spins. The previous applied state is never touched here.
 */
export class GuestLayerPrefetcher {
	private readonly jobs = new Map<string, DistroJob>();
	private stopped = false;

	constructor(private readonly options: GuestLayerPrefetcherOptions) {}

	request(target: GuestLayerPrefetchTarget): void {
		if (this.stopped) return;
		const current = this.jobs.get(target.distro);
		if (
			current &&
			current.target.manifest === target.manifest &&
			current.target.origin === target.origin &&
			current.target.files === target.files &&
			current.target.bytes === target.bytes
		) {
			// Same target: a running fetch or a scheduled retry stands. Restarting
			// here would let every row event bypass the backoff against an offline
			// origin; the retry timer keeps its doubled delay.
			return;
		}
		if (current) {
			current.retry?.cancel();
			current.abort.abort();
		}
		const job: DistroJob = {
			target,
			running: null,
			retry: null,
			delayMs: this.options.retryMinMs ?? GUEST_LAYER_RETRY_MIN_MS,
			status: null,
			abort: new AbortController(),
		};
		this.jobs.set(target.distro, job);
		this.recordPending(target);
		this.start(job);
	}

	/** Latest outcome for a distro, or null before the first fetch finishes. */
	status(distro: string): GuestLayerFetchStatus | null {
		return this.jobs.get(distro)?.status ?? null;
	}

	/** Resolves when the distro's current fetch (if any) settles. */
	async idle(distro: string): Promise<void> {
		await this.jobs.get(distro)?.running;
	}

	stop(): void {
		this.stopped = true;
		for (const job of this.jobs.values()) {
			job.retry?.cancel();
			job.abort.abort();
		}
	}

	private recordPending(target: GuestLayerPrefetchTarget): void {
		const state = readGuestLayerState(this.options.store, target.distro);
		if (state.pending.includes(target.manifest) || state.base === target.manifest) return;
		state.pending = [...state.pending, target.manifest];
		writeGuestLayerState(this.options.store, state);
	}

	private start(job: DistroJob): void {
		const o = this.options;
		job.running = fetchGuestLayer({
			store: o.store,
			manifest: job.target.manifest,
			read: o.readerFor(job.target.origin),
			expect: { files: job.target.files, bytes: job.target.bytes },
			limits: o.limits,
			concurrency: o.concurrency,
			bytesPerSecond: o.bytesPerSecond,
			sliceBytes: o.sliceBytes,
			signal: job.abort.signal,
			clock: o.clock,
		}).then((status) => {
			job.running = null;
			if (this.jobs.get(job.target.distro) !== job) return;
			job.status = status;
			o.onStatus?.(job.target, status);
			if (status.state === "complete" || this.stopped) return;
			const delay = job.delayMs;
			job.delayMs = Math.min(delay * 2, o.retryMaxMs ?? GUEST_LAYER_RETRY_MAX_MS);
			job.retry = (o.setTimer ?? realTimer)(() => {
				job.retry = null;
				if (!this.stopped && this.jobs.get(job.target.distro) === job) this.start(job);
			}, delay);
		});
	}
}

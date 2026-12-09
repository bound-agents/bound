/**
 * Daemon readiness gate for boundless startup (#533).
 *
 * A cold `boundless` launched before the Bound daemon is listening used to
 * exit on the first `ECONNREFUSED` or after the WebSocket's 10s connect fuse.
 * {@link waitForDaemon} instead holds for a bounded window: it probes
 * `GET /api/status` over HTTP (which keeps the exact failure cause a
 * pre-open WebSocket error discards), and only once that answers 200 opens
 * the WebSocket inside the remaining budget.
 *
 * Hold and retry: connection refused/reset, `EAI_AGAIN`, per-attempt
 * timeouts, HTTP 502/503/504, and a WebSocket that closes before opening.
 * Fail fast: malformed URL, TLS/certificate errors, any other HTTP status
 * (401/403/404 mean wrong endpoint or rejected auth), unknown network errors,
 * and operator cancellation.
 */

/** Total hold window, measured on the monotonic clock. */
export const DAEMON_WAIT_WINDOW_MS = 120_000;
/** Per-attempt `/api/status` timeout. */
const PROBE_ATTEMPT_TIMEOUT_MS = 3_000;
export const PROBE_BACKOFF_INITIAL_MS = 250;
export const PROBE_BACKOFF_MAX_MS = 2_000;
/** First-probe budget that lets warm starts skip the loading screen entirely. */
export const WARM_START_PROBE_MS = 150;

export type ProbeOutcome =
	{ kind: "ready" } | { kind: "transient"; status: string } | { kind: "fatal"; message: string };

export type DaemonWaitFailure = "fatal" | "timeout" | "cancelled";

export class DaemonWaitError extends Error {
	readonly failure: DaemonWaitFailure;
	/** Last transient status seen before the window closed (timeout only). */
	readonly lastStatus: string | null;

	constructor(failure: DaemonWaitFailure, message: string, lastStatus: string | null = null) {
		super(message);
		this.name = "DaemonWaitError";
		this.failure = failure;
		this.lastStatus = lastStatus;
	}
}

export type DaemonWaitStatus =
	| { phase: "waiting"; elapsedMs: number; lastStatus: string }
	| { phase: "connecting"; elapsedMs: number };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Monotonic clock (ms); wall-clock jumps must not stretch or cut the window. */
export const monotonicNow = (): number => performance.now();

/** Parse the configured URL up front so a typo fails immediately instead of after 2 minutes. */
export function validateDaemonUrl(url: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new DaemonWaitError("fatal", `Invalid bound server URL: ${url}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new DaemonWaitError(
			"fatal",
			`Invalid bound server URL: ${url} (expected http:// or https://)`,
		);
	}
	return parsed;
}

const TRANSIENT_ERROR_STATUS: Record<string, string> = {
	ECONNREFUSED: "connection refused",
	ConnectionRefused: "connection refused",
	ECONNRESET: "connection reset",
	ConnectionClosed: "connection reset",
	ECONNABORTED: "connection reset",
	EPIPE: "connection reset",
	EAI_AGAIN: "DNS lookup failed (EAI_AGAIN)",
	ETIMEDOUT: "timed out",
};

const TRANSIENT_HTTP_STATUS = new Set([502, 503, 504]);

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string") return code;
	const cause = (error as { cause?: unknown }).cause;
	if (typeof cause === "object" && cause !== null) {
		const causeCode = (cause as { code?: unknown }).code;
		if (typeof causeCode === "string") return causeCode;
	}
	return undefined;
}

/** Classify a rejected probe `fetch`. Unknown failures (TLS, ENOTFOUND, ...) fail fast. */
export function classifyProbeError(error: unknown): ProbeOutcome {
	const name = (error as { name?: unknown } | null)?.name;
	if (name === "TimeoutError") return { kind: "transient", status: "timed out" };
	const code = errorCode(error);
	if (code !== undefined && code in TRANSIENT_ERROR_STATUS) {
		return { kind: "transient", status: TRANSIENT_ERROR_STATUS[code] as string };
	}
	const message = error instanceof Error ? error.message : String(error);
	return {
		kind: "fatal",
		message: code && !message.includes(code) ? `${code}: ${message}` : message,
	};
}

/** Classify a probe response by HTTP status. */
export function classifyProbeResponse(status: number): ProbeOutcome {
	if (status >= 200 && status < 300) return { kind: "ready" };
	if (TRANSIENT_HTTP_STATUS.has(status)) return { kind: "transient", status: `HTTP ${status}` };
	const hint =
		status === 401 || status === 403
			? " (authentication rejected)"
			: status === 404
				? " (is this a Bound server?)"
				: "";
	return { kind: "fatal", message: `HTTP ${status}${hint}` };
}

export interface ProbeOptions {
	timeoutMs: number;
	fetch?: FetchLike;
	signal?: AbortSignal;
}

/** One `GET /api/status` attempt. Never rejects except on caller cancellation. */
export async function probeDaemonStatus(
	baseUrl: string,
	opts: ProbeOptions,
): Promise<ProbeOutcome> {
	const doFetch = opts.fetch ?? fetch;
	const timeout = AbortSignal.timeout(Math.max(1, opts.timeoutMs));
	const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
	try {
		const res = await doFetch(`${baseUrl.replace(/\/+$/, "")}/api/status`, { signal });
		// Drain the body so the keep-alive socket is released.
		await res.body?.cancel().catch(() => {});
		return classifyProbeResponse(res.status);
	} catch (error) {
		if (opts.signal?.aborted) throw cancelledError();
		return classifyProbeError(error);
	}
}

function cancelledError(): DaemonWaitError {
	return new DaemonWaitError("cancelled", "Cancelled while waiting for the Bound daemon");
}

/** The `BoundClient` surface the gate drives. */
interface ConnectableClient {
	connect(): Promise<void>;
	disconnect(): void;
}

export interface WaitForDaemonOptions {
	url: string;
	client: ConnectableClient;
	signal?: AbortSignal;
	onStatus?: (status: DaemonWaitStatus) => void;
	windowMs?: number;
	attemptTimeoutMs?: number;
	/** Monotonic start of the window (defaults to now); lets a fast-path probe count against it. */
	startedAt?: number;
	/** Skip straight to the WebSocket when a prior probe already answered 200. */
	assumeReady?: boolean;
	fetch?: FetchLike;
	now?: () => number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(cancelledError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(cancelledError());
		};
		const timer = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** Open the WebSocket, bounded by the remaining window and caller cancellation. */
function connectWithin(
	client: ConnectableClient,
	budgetMs: number,
	signal?: AbortSignal,
): Promise<"open" | "failed"> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			fn();
		};
		const onAbort = () => finish(() => reject(cancelledError()));
		const timer = setTimeout(() => finish(() => resolve("failed")), Math.max(0, budgetMs));
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		client.connect().then(
			() => finish(() => resolve("open")),
			() => finish(() => resolve("failed")),
		);
	});
}

function formatWindow(ms: number): string {
	const seconds = Math.round(ms / 1000);
	return seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`;
}

/**
 * Hold until the daemon answers and the WebSocket opens, or throw a
 * {@link DaemonWaitError}. On success `client` is connected.
 */
export async function waitForDaemon(opts: WaitForDaemonOptions): Promise<void> {
	const now = opts.now ?? monotonicNow;
	const sleep = opts.sleep ?? abortableSleep;
	const windowMs = opts.windowMs ?? DAEMON_WAIT_WINDOW_MS;
	const attemptTimeoutMs = opts.attemptTimeoutMs ?? PROBE_ATTEMPT_TIMEOUT_MS;
	validateDaemonUrl(opts.url);
	const startedAt = opts.startedAt ?? now();
	const deadline = startedAt + windowMs;
	let delay = PROBE_BACKOFF_INITIAL_MS;
	let lastStatus: string | null = null;
	let assumeReady = opts.assumeReady ?? false;

	for (;;) {
		if (opts.signal?.aborted) throw cancelledError();
		const remaining = deadline - now();
		if (remaining <= 0) {
			throw new DaemonWaitError(
				"timeout",
				`Bound daemon at ${opts.url} did not come online within ${formatWindow(windowMs)}${
					lastStatus ? ` (last status: ${lastStatus})` : ""
				}`,
				lastStatus,
			);
		}

		let outcome: ProbeOutcome;
		if (assumeReady) {
			assumeReady = false;
			outcome = { kind: "ready" };
		} else {
			outcome = await probeDaemonStatus(opts.url, {
				timeoutMs: Math.min(attemptTimeoutMs, remaining),
				fetch: opts.fetch,
				signal: opts.signal,
			});
		}

		if (outcome.kind === "ready") {
			opts.onStatus?.({ phase: "connecting", elapsedMs: now() - startedAt });
			const connected = await connectWithin(
				opts.client,
				Math.max(0, deadline - now()),
				opts.signal,
			);
			if (connected === "open") return;
			// Stop the client's own reconnect loop before probing again; a
			// lingering half-open socket would make the next connect() a no-op.
			opts.client.disconnect();
			outcome = { kind: "transient", status: "WebSocket closed before open" };
		}

		if (outcome.kind === "fatal") {
			throw new DaemonWaitError(
				"fatal",
				`Could not reach bound server at ${opts.url}: ${outcome.message}`,
			);
		}

		lastStatus = outcome.status;
		opts.onStatus?.({ phase: "waiting", elapsedMs: now() - startedAt, lastStatus });
		await sleep(Math.min(delay, Math.max(0, deadline - now())), opts.signal);
		delay = Math.min(delay * 2, PROBE_BACKOFF_MAX_MS);
	}
}

/**
 * SSRF-safe outbound HTTP for server-side fetchers (the RSS poller, the
 * `web_fetch` and `web_search` agent tools).
 *
 * Every hop of a request — the initial URL and each redirect target — is
 * resolved through DNS, and the request is refused when any resolved address
 * is private, loopback, link-local, or otherwise not publicly routable. The
 * connection is then pinned to the address that passed the check, so a DNS
 * answer that changes between the check and the connect (DNS rebinding)
 * cannot reach an internal address. Redirects are followed manually so each
 * destination passes the same guard.
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isBlockedAddress, isIpAddress } from "@bound/shared";

/** Resolve a hostname to every address it answers with. */
export type ResolveHost = (hostname: string) => Promise<readonly string[]>;

/** Options for {@link fetchValidatedUrl}. */
export interface PinnedFetchOptions {
	/** Reject bodies larger than this many bytes (Content-Length or streamed). */
	maxBodyBytes: number;
	/** Prefix for error messages, e.g. `"RSS feed"`. */
	label?: string;
}

/**
 * Fetch a URL through a connection pinned to a previously validated address.
 * Injectable on callers so tests can assert the address reaching the
 * transport rather than merely the address returned by a DNS preflight.
 */
export type FetchValidatedUrl = (url: URL, address: string, init: RequestInit) => Promise<Response>;

/** HTTP status codes {@link safeFetch} treats as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Default redirect budget for {@link safeFetch}. */
export const SAFE_FETCH_MAX_REDIRECTS = 10;

/** Production DNS resolver: every address, in resolver order. */
export const resolvePublicHost: ResolveHost = async (hostname) =>
	(await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

function addressFamily(address: string): 4 | 6 {
	return address.includes(":") ? 6 : 4;
}

function bodyLimitError(label: string): Error {
	return new Error(`${label} body exceeds size limit`);
}

/**
 * Performs an HTTP request while supplying the already validated DNS result to
 * Node's connection lookup. The request URL remains hostname-based, which
 * preserves the Host header and TLS SNI/certificate validation.
 */
export function fetchValidatedUrl(
	url: URL,
	address: string,
	init: RequestInit,
	options: PinnedFetchOptions,
): Promise<Response> {
	const label = options.label ?? "Response";
	const maxBytes = options.maxBodyBytes;
	return new Promise((resolve, reject) => {
		const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
		const request = requestFn(
			url.href,
			{
				method: init.method ?? "GET",
				headers: Object.fromEntries(new Headers(init.headers).entries()),
				...(url.hostname === address
					? {}
					: {
							lookup: (_hostname: string, optionsOrCallback: unknown, maybeCallback?: unknown) => {
								const callback =
									typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
								if (typeof callback !== "function") return;
								const family = addressFamily(address);
								// `all: true` expects an array of {address, family}; answering it
								// with the scalar form leaves the address undefined (#300). Either
								// form only ever offers the validated address, keeping the SSRF pin.
								const wantsAll =
									typeof optionsOrCallback === "object" &&
									optionsOrCallback !== null &&
									(optionsOrCallback as { all?: unknown }).all === true;
								if (wantsAll) callback(null, [{ address, family }]);
								else callback(null, address, family);
							},
						}),
			},
			(response) => {
				const contentLength = Number(response.headers["content-length"]);
				if (Number.isFinite(contentLength) && contentLength > maxBytes) {
					const error = bodyLimitError(label);
					response.destroy(error);
					reject(error);
					return;
				}

				const chunks: Buffer[] = [];
				let bytes = 0;
				response.on("data", (chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes > maxBytes) {
						response.destroy(bodyLimitError(label));
						return;
					}
					chunks.push(chunk);
				});
				response.on("error", reject);
				response.on("end", () => {
					const headers = new Headers();
					for (const [name, value] of Object.entries(response.headers)) {
						if (Array.isArray(value)) {
							for (const entry of value) headers.append(name, entry);
						} else if (value !== undefined) {
							headers.set(name, String(value));
						}
					}
					const status = response.statusCode ?? 500;
					// Null-body statuses cannot carry a Response body.
					const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
					resolve(new Response(body, { status, headers }));
				});
			},
		);
		request.on("error", reject);
		const abort = () => request.destroy(init.signal?.reason);
		if (init.signal?.aborted) abort();
		else init.signal?.addEventListener("abort", abort, { once: true });
		const body = init.body;
		if (typeof body === "string") request.write(body);
		request.end();
	});
}

/** Read a response body into memory, failing once it passes `maxBytes`. */
export async function readBoundedBody(
	response: Response,
	maxBytes: number,
	label = "Response",
): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array();

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				const error = bodyLimitError(label);
				await reader.cancel(error);
				throw error;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	return new Uint8Array(Buffer.concat(chunks));
}

/** The `Location` of a redirect response, or null when `resp` is not a redirect. */
export function redirectLocation(resp: Response): string | null {
	return REDIRECT_STATUSES.has(resp.status) ? resp.headers.get("location") : null;
}

/**
 * Reject as soon as `signal` aborts, otherwise resolve with the wrapped promise.
 * A DNS lookup is not itself cancelable, but the caller no longer waits on it:
 * the deadline wins the race and the caller unwinds on schedule.
 */
export function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason ?? new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

/** A URL that passed the SSRF guard, plus the public address to pin it to. */
export interface ValidatedDestination {
	url: URL;
	address: string;
}

/**
 * Parse `rawUrl`, require http(s), resolve its host, and refuse it when any
 * resolved address is not publicly routable.
 */
export async function validatePublicDestination(
	rawUrl: string,
	options: { resolveHost?: ResolveHost; signal?: AbortSignal; label?: string } = {},
): Promise<ValidatedDestination> {
	const label = options.label ?? "URL";
	const url = new URL(rawUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`${label} URL must use http(s): ${url.protocol}`);
	}

	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	// Race DNS resolution against the caller's deadline: a hostname whose
	// authoritative nameserver never answers would otherwise hold the request
	// open past a whole-chain timeout that only guards the HTTP hops.
	const resolve = options.resolveHost ?? resolvePublicHost;
	const addresses = isIpAddress(hostname)
		? [hostname]
		: await raceAbort(resolve(hostname), options.signal);
	if (addresses.length === 0 || addresses.some(isBlockedAddress)) {
		throw new Error(`${label} destination is not publicly routable: ${hostname}`);
	}
	return { url, address: addresses[0] };
}

/** Options for {@link safeFetch}. */
export interface SafeFetchOptions {
	/** Whole-chain deadline covering DNS and every HTTP hop. */
	signal: AbortSignal;
	/** Body cap enforced by the pinned transport. */
	maxBodyBytes: number;
	headers?: Record<string, string>;
	/** HTTP method (default `GET`). Non-GET callers should pass `maxRedirects: 0`. */
	method?: "GET" | "POST";
	/** Request body for `POST`. */
	body?: string;
	/** Defaults to {@link SAFE_FETCH_MAX_REDIRECTS}. */
	maxRedirects?: number;
	/** Prefix for error messages, e.g. `"RSS feed"`. */
	label?: string;
	/**
	 * Extra per-hop check run on the initial URL and every redirect target
	 * before DNS; throw to refuse the hop (network allowlists, credential
	 * rejection).
	 */
	checkUrl?: (url: URL) => void;
	/** Test seam: DNS resolver. Every resolved address must be public. */
	resolveHost?: ResolveHost;
	/** Test seam: pinned transport. */
	fetchValidatedUrl?: FetchValidatedUrl;
	/** Test seam only: unpinned fetch. Production must use the pinned transport. */
	fetchImpl?: typeof fetch;
}

/** Final response of a {@link safeFetch} chain and the URL that produced it. */
export interface SafeFetchResult {
	response: Response;
	url: URL;
	redirects: number;
}

/**
 * GET `rawUrl`, following up to `maxRedirects` redirects by hand so every
 * destination passes {@link validatePublicDestination} and `checkUrl`.
 */
export async function safeFetch(
	rawUrl: string,
	options: SafeFetchOptions,
): Promise<SafeFetchResult> {
	const label = options.label ?? "URL";
	const maxRedirects = options.maxRedirects ?? SAFE_FETCH_MAX_REDIRECTS;
	const { signal } = options;
	let nextUrl = rawUrl;
	for (let redirects = 0; ; redirects++) {
		signal.throwIfAborted();
		const parsed = new URL(nextUrl);
		options.checkUrl?.(parsed);
		const { url, address } = await validatePublicDestination(parsed.href, {
			resolveHost: options.resolveHost,
			signal,
			label,
		});
		const init: RequestInit = {
			method: options.method ?? "GET",
			headers: options.headers ?? {},
			...(options.body !== undefined && { body: options.body }),
			redirect: "manual",
			signal,
		};
		let response: Response;
		if (options.fetchValidatedUrl) {
			response = await options.fetchValidatedUrl(url, address, init);
		} else if (options.fetchImpl) {
			response = await options.fetchImpl(url, init);
		} else {
			response = await fetchValidatedUrl(url, address, init, {
				maxBodyBytes: options.maxBodyBytes,
				label,
			});
		}
		const location = redirectLocation(response);
		if (!location) return { response, url, redirects };
		signal.throwIfAborted();
		if (redirects >= maxRedirects) throw new Error(`${label} exceeded redirect limit`);
		nextUrl = new URL(location, url).href;
	}
}

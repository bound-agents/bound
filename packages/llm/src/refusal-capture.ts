/**
 * Opt-in capture of the raw provider request body on a content refusal (#802).
 *
 * Two pieces cooperate:
 *
 * - {@link noteRequestBody} runs inside a driver's provider `fetch` (the logging
 *   fetch, or {@link tapRequestBodies} around a fetch override). Inside a
 *   capture scope it records the exact serialized request body of each
 *   physical request (overwriting the previous one), so the body held when a
 *   refusal surfaces is the body of the request that was refused. The body is
 *   read from `init.body`, or from a `Request` passed alone (the shape the
 *   SigV4, Copilot, and ChatGPT OAuth wrappers forward). Headers are never
 *   read. Outside a scope it does nothing.
 * - {@link withRefusalCapture} wraps an `LLMBackend`. Each `chat()` call runs in
 *   its own scope (one `AsyncLocalStorage` store per attempt, so concurrent
 *   calls never mix bodies). When the stream ends in a refusal (`done.declined`,
 *   `finish_reason: "content-filter"`, or a thrown `LLMRefusalError`), the held
 *   body is written byte-for-byte through the recorder's store. A router
 *   fallback to another backend runs in that backend's own scope, so its body
 *   is never written for the refused attempt.
 *
 * A capture failure is logged (without the body) and swallowed: the original
 * chunk or error still reaches the caller unchanged.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Logger } from "@bound/shared";
import { LLMRefusalError } from "./model-declined";
import type { ChatParams, LLMBackend, StreamChunk } from "./types";

interface CaptureScope {
	/** Bytes of the latest request body; a promise because a `Request` body is read asynchronously. */
	body: Promise<Uint8Array | null> | null;
}

const scopeStorage = new AsyncLocalStorage<CaptureScope>();

function bodyBytes(body: unknown): Uint8Array | null {
	if (typeof body === "string") return new TextEncoder().encode(body);
	if (body instanceof Uint8Array) return new Uint8Array(body);
	if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0));
	if (ArrayBuffer.isView(body)) {
		return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
	}
	return null;
}
/**
 * Record the body of the request `fetch(input, init)` is about to send when
 * called inside a capture scope; a no-op otherwise. `init.body` wins (fetch
 * semantics); otherwise a `Request` input's body is read from a clone, so the
 * original stream still reaches the network untouched. A body that is not a
 * string or byte buffer clears the held body, so a stale body from an earlier
 * request is never saved for it.
 */
export function noteRequestBody(input: unknown, init?: RequestInit): void {
	const scope = scopeStorage.getStore();
	if (!scope) return;
	// Clear before attempting the clone: a failure must not retain an earlier body.
	scope.body = null;
	try {
		if (init?.body !== undefined) {
			scope.body = Promise.resolve(bodyBytes(init.body));
			return;
		}
		if (input instanceof Request && input.body !== null) {
			scope.body = input
				.clone()
				.arrayBuffer()
				.then(
					(buffer) => new Uint8Array(buffer),
					() => null,
				);
		}
	} catch {
		// Capturing is observational; fetch still receives the original request.
	}
}

/** Wrap `base` so requests made inside a capture scope record their body. */
export function tapRequestBodies(base: typeof fetch): typeof fetch {
	return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		noteRequestBody(input, init);
		return base(input, init);
	}) as typeof fetch;
}
/** Correlation metadata written beside each captured body. */
export interface RefusalCaptureMetadata {
	captured_at: string;
	attempt_id: string;
	provider: string;
	model: string;
	backend_id: string;
	route_id: string | null;
	/** Provider-native refusal reason (`refusal`, `content-filter`, …). */
	reason: string;
	body_bytes: number;
}

export interface RefusalCaptureStore {
	/** Atomically create the body and metadata; never overwrite an existing capture. */
	write(stem: string, body: Uint8Array, metadata: string): Promise<void>;
	/** Basenames only; listing must not load request bodies. */
	list(): Promise<string[]>;
	remove(names: string[]): Promise<void>;
}

export interface RefusalCaptureOptions {
	store: RefusalCaptureStore;
	retentionMs: number;
	maxFiles: number;
	logger?: Pick<Logger, "warn">;
	clock?: () => number;
}

const STEM = /^(\d{13})-([A-Za-z0-9-]+)\.(body|json)$/;
// A 1 MiB UTF-8 body expands at most 6x through frame JSON escaping.
// Binary bodies use files-row base64 (4/3 expansion). Both leave ample
// headroom for row/encryption overhead below Bun's 16 MiB frame cap.
const MAX_CAPTURE_BODY_BYTES = 1024 * 1024;
const MAX_CAPTURE_METADATA_BYTES = 64 * 1024;

/** Captures through an injected store, with bounded retention. */
export class RefusalCaptureRecorder {
	private readonly clock: () => number;
	private pending: Promise<unknown> = Promise.resolve();

	constructor(private readonly options: RefusalCaptureOptions) {
		this.clock = options.clock ?? Date.now;
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.pending.then(operation, operation);
		this.pending = next.catch(() => {});
		return next;
	}

	/**
	 * Write `body` and its metadata. Returns the file stem
	 * (`<epoch-ms>-<attempt-id>`); the body is `<stem>.body`, the metadata
	 * `<stem>.json`. The store owns access control and durable publication.
	 */
	async capture(
		body: Uint8Array,
		meta: Omit<RefusalCaptureMetadata, "captured_at" | "body_bytes">,
	): Promise<string | undefined> {
		return this.serialize(async () => {
			if (body.byteLength > MAX_CAPTURE_BODY_BYTES) {
				this.warn("[llm] refusal capture skipped: body exceeds byte limit", {
					bytes: body.byteLength,
					limit: MAX_CAPTURE_BODY_BYTES,
				});
				return undefined;
			}
			const now = this.clock();
			if (!/^[A-Za-z0-9-]{1,128}$/.test(meta.attempt_id))
				throw new Error("Invalid capture attempt ID");
			const stem = `${String(now).padStart(13, "0")}-${meta.attempt_id}`;
			const metadata: RefusalCaptureMetadata = {
				captured_at: new Date(now).toISOString(),
				...meta,
				body_bytes: body.byteLength,
			};
			const serializedMetadata = `${JSON.stringify(metadata, null, 2)}\n`;
			if (Buffer.byteLength(serializedMetadata) > MAX_CAPTURE_METADATA_BYTES) {
				this.warn("[llm] refusal capture skipped: metadata exceeds byte limit", {
					limit: MAX_CAPTURE_METADATA_BYTES,
				});
				return undefined;
			}
			await this.options.store.write(stem, body, serializedMetadata);
			await this.pruneStored();
			return stem;
		});
	}

	/** Delete captures past retention and beyond the newest `maxFiles`. */
	prune(): Promise<void> {
		return this.serialize(() => this.pruneStored());
	}

	private async pruneStored(): Promise<void> {
		const names = await this.options.store.list();
		const stems = new Map<string, { at: number; files: string[] }>();
		for (const name of names) {
			const match = STEM.exec(name);
			if (!match) continue;
			const stem = `${match[1]}-${match[2]}`;
			const entry = stems.get(stem) ?? { at: Number(match[1]), files: [] };
			entry.files.push(name);
			stems.set(stem, entry);
		}
		const now = this.clock();
		// Future-dated entries are invalid locally, not the newest captures. Remove
		// them before counting retained captures so clock skew cannot evict real ones.
		for (const [stem, entry] of stems) {
			if (entry.at <= now) continue;
			await this.options.store.remove(entry.files);
			stems.delete(stem);
		}
		const ordered = [...stems.entries()].sort(
			(a, b) => b[1].at - a[1].at || (a[0] < b[0] ? 1 : -1),
		);
		for (const [index, [, entry]] of ordered.entries()) {
			if (index < this.options.maxFiles && now - entry.at <= this.options.retentionMs) continue;
			await this.options.store.remove(entry.files);
		}
	}

	warn(message: string, fields: Record<string, unknown>): void {
		try {
			this.options.logger?.warn(message, fields);
		} catch {
			// Diagnostics must never replace a provider outcome.
		}
	}
}

/** Route identity recorded in each capture's metadata. */
export interface RefusalCaptureRoute {
	provider: string;
	model: string;
	backendId: string;
	routeId: string | null;
}

function refusalReason(chunk: StreamChunk): string | null {
	if (chunk.type !== "done") return null;
	if (chunk.declined) return chunk.declined.raw_reason;
	return chunk.finish_reason === "content-filter" ? "content-filter" : null;
}

/**
 * Wrap `backend` so a refused `chat()` attempt writes its request body through
 * `recorder`. Every other property and method forwards to `backend` unchanged
 * (the wrapper is a Proxy, so `instanceof` and driver-specific members keep
 * working).
 */
export function withRefusalCapture(
	backend: LLMBackend,
	recorder: RefusalCaptureRecorder,
	route: RefusalCaptureRoute,
): LLMBackend {
	const chat = (params: ChatParams): AsyncIterable<StreamChunk> =>
		(async function* (): AsyncIterable<StreamChunk> {
			const scope: CaptureScope = { body: null };
			const attemptId = randomUUID();
			let saved = false;
			const save = async (reason: string): Promise<void> => {
				const pending = scope.body;
				if (saved || pending === null) return;
				saved = true;
				try {
					const body = await pending;
					if (body === null) return;
					await recorder.capture(body, {
						attempt_id: attemptId,
						provider: route.provider,
						model: params.model ?? route.model,
						backend_id: route.backendId,
						route_id: route.routeId,
						reason,
					});
				} catch {
					recorder.warn("[llm] refusal capture failed", {
						backend: route.backendId,
						attemptId,
					});
				}
			};
			const iterator = scopeStorage.run(scope, () => backend.chat(params)[Symbol.asyncIterator]());
			let finished = false;
			try {
				for (;;) {
					let next: IteratorResult<StreamChunk>;
					try {
						next = await scopeStorage.run(scope, () => iterator.next());
					} catch (error) {
						finished = true;
						if (error instanceof LLMRefusalError) await save(error.outcome.raw_reason);
						throw error;
					}
					if (next.done) {
						finished = true;
						return;
					}
					const reason = refusalReason(next.value);
					if (reason !== null) await save(reason);
					yield next.value;
				}
			} finally {
				if (!finished) await scopeStorage.run(scope, () => iterator.return?.());
			}
		})();
	return new Proxy(backend, {
		get(target, prop) {
			if (prop === "chat") return chat;
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

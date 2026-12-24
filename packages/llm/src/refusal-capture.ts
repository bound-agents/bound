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
 *   body is written byte-for-byte to the recorder's directory. A router
 *   fallback to another backend runs in that backend's own scope, so its body
 *   is never written for the refused attempt.
 *
 * A capture failure is logged (without the body) and swallowed: the original
 * chunk or error still reaches the caller unchanged.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
		return;
	}
	scope.body = null;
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

export interface RefusalCaptureOptions {
	/** Host-local directory for captures. Created owner-only (0700). */
	dir: string;
	/** Captures older than this are deleted on the next write or prune. */
	retentionMs: number;
	/** Newest captures kept; older ones are deleted. */
	maxFiles: number;
	logger?: Pick<Logger, "warn">;
	clock?: () => number;
}

const STEM = /^(\d{13})-([A-Za-z0-9-]+)\.(body|json)$/;

/** Writes refusal captures to a host-local directory with bounded retention. */
export class RefusalCaptureRecorder {
	private readonly clock: () => number;

	constructor(private readonly options: RefusalCaptureOptions) {
		this.clock = options.clock ?? Date.now;
	}

	get dir(): string {
		return this.options.dir;
	}

	/**
	 * Write `body` and its metadata. Returns the file stem
	 * (`<epoch-ms>-<attempt-id>`); the body is `<stem>.body`, the metadata
	 * `<stem>.json`. Files are created owner-only (0600) and never overwritten.
	 */
	async capture(
		body: Uint8Array,
		meta: Omit<RefusalCaptureMetadata, "captured_at" | "body_bytes">,
	): Promise<string> {
		const now = this.clock();
		const dir = this.options.dir;
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(dir, 0o700);
		const stem = `${String(now).padStart(13, "0")}-${meta.attempt_id}`;
		await writeFile(join(dir, `${stem}.body`), body, { mode: 0o600, flag: "wx" });
		const metadata: RefusalCaptureMetadata = {
			captured_at: new Date(now).toISOString(),
			...meta,
			body_bytes: body.byteLength,
		};
		await writeFile(join(dir, `${stem}.json`), `${JSON.stringify(metadata, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		await this.prune();
		return stem;
	}

	/** Delete captures past retention and beyond the newest `maxFiles`. */
	async prune(): Promise<void> {
		let names: string[];
		try {
			names = await readdir(this.options.dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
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
		const ordered = [...stems.entries()].sort(
			(a, b) => b[1].at - a[1].at || (a[0] < b[0] ? 1 : -1),
		);
		for (const [index, [, entry]] of ordered.entries()) {
			if (index < this.options.maxFiles && now - entry.at <= this.options.retentionMs) continue;
			for (const file of entry.files) {
				await rm(join(this.options.dir, file), { force: true });
			}
		}
	}

	warn(message: string, fields: Record<string, unknown>): void {
		this.options.logger?.warn(message, fields);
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
				} catch (error) {
					recorder.warn("[llm] refusal capture failed", {
						backend: route.backendId,
						attemptId,
						error: error instanceof Error ? error.message : String(error),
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

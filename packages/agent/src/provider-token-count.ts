/**
 * Bounded provider token counting (#383).
 *
 * Drivers with a free counting endpoint (Anthropic direct, Claude on Bedrock)
 * expose `LLMBackend.countTokens`. The agent loop asks for an exact count right
 * before a local model call, but the count is advisory: it must never delay a
 * turn by more than a short bound or fail one. `countTokensBounded` resolves
 * `null` whenever the backend has no `countTokens`, the count resolves `null`,
 * throws, the parent signal is already aborted, or the deadline passes. The
 * caller then keeps its local estimate.
 */

import type { ChatParams, LLMBackend } from "@bound/llm";

/** Default deadline for a provider token count before falling back. */
const PROVIDER_TOKEN_COUNT_TIMEOUT_MS = 2_500;

export interface CountTokensBoundedOptions {
	timeoutMs?: number;
	/** Parent signal (turn abort); aborting it cancels the count. */
	signal?: AbortSignal;
}

export async function countTokensBounded(
	backend: Pick<LLMBackend, "countTokens">,
	params: ChatParams,
	options: CountTokensBoundedOptions = {},
): Promise<number | null> {
	if (typeof backend.countTokens !== "function") return null;
	if (options.signal?.aborted) return null;
	const timeoutMs = options.timeoutMs ?? PROVIDER_TOKEN_COUNT_TIMEOUT_MS;
	const controller = new AbortController();
	const onParentAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onParentAbort, { once: true });
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(null);
		}, timeoutMs);
	});
	try {
		const count = backend.countTokens(params, { signal: controller.signal }).then(
			(n) => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null),
			() => null,
		);
		return await Promise.race([count, deadline]);
	} catch {
		// A synchronous throw from countTokens.
		return null;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		options.signal?.removeEventListener("abort", onParentAbort);
	}
}

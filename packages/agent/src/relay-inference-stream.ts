import type { InferenceRequestPayload, StreamChunk } from "@bound/llm";

import type { EligibleHost } from "./relay-router";
import { createRelayStream$, type RelayMetadataRef, type RelayStreamDeps } from "./relay-stream$";
import { observableToAsyncIterable } from "./rx-async-iterable";
import { fromAbortSignal } from "./rx-utils";

/**
 * Wraps `createRelayStream$` (Observable) as an async generator, so callers
 * that don't use rxjs directly (e.g. the web `/api/inference` route) can
 * consume relay inference as a plain async iterable. `relayMetadataRef` reports
 * which host served and which failed first.
 */
export async function* createRelayInferenceStream(
	deps: RelayStreamDeps,
	payload: InferenceRequestPayload,
	hosts: EligibleHost[],
	signal?: AbortSignal,
	relayMetadataRef?: RelayMetadataRef,
): AsyncGenerator<StreamChunk, void, unknown> {
	if (hosts.length === 0) return;
	const stream$ = createRelayStream$(
		deps,
		payload,
		hosts,
		fromAbortSignal(signal),
		relayMetadataRef,
	);

	yield* observableToAsyncIterable(stream$);
}

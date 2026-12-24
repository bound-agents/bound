export const eventLoopOperations = {
	"sqlite.write": 1,
	query: 2,
	"query.snapshot": 3,
	"json.parse": 4,
} as const;

type Operation = keyof typeof eventLoopOperations;
const threadPrefix = /^[0-9a-f]{8}(?:-|$)/i;
let activeLabel: BigInt64Array | undefined;

/** Install the process watchdog's label slot. No tracking outside the daemon. */
export function attachEventLoopLabel(slot: BigInt64Array): () => void {
	activeLabel = slot;
	return () => {
		if (activeLabel === slot) activeLabel = undefined;
	};
}

/** Bracket synchronous work only. Keep the operation and thread prefix in one atomic word. */
export function withEventLoopLabel<T>(operation: Operation, fn: () => T, threadId?: string): T {
	const slot = activeLabel;
	if (!slot) return fn();
	const previous = Atomics.load(slot, 0);
	// Zero is reserved for no prefix. With no explicit ID, inherit the enclosing
	// synchronous scope's prefix; never keep a label across an async boundary.
	const prefix =
		threadId === undefined
			? previous & 0x1ffffffffn
			: threadPrefix.test(threadId)
				? BigInt(`0x${threadId.slice(0, 8)}`) + 1n
				: 0n;
	Atomics.store(slot, 0, (BigInt(eventLoopOperations[operation]) << 33n) | prefix);
	try {
		return fn();
	} finally {
		Atomics.store(slot, 0, previous);
	}
}

/** Only mark parses large enough to matter; preserve JSON.parse's error and result. */
export function parseDiagnosticJson(json: string, threadId?: string): unknown {
	if (json.length < 64 * 1024 || !activeLabel) return JSON.parse(json);
	return withEventLoopLabel("json.parse", () => JSON.parse(json), threadId);
}

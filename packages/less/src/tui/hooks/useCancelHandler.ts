import { type BoundClient, cancelIncomplete, describeCancelResult } from "@bound/client";
import { useApp, useInput } from "ink";
import { useCallback, useEffect, useRef } from "react";
import { CancelStateMachine, RETRY_CANCEL_HINT } from "../../session/cancel";

/** A cancel notice takes longer to read than a key hint. */
const CANCEL_NOTICE_MS = 10_000;

/** Shown while the daemon asks the other hosts that may run the turn (#1077). */
export const STOP_SENT_HINT = "Stop sent. Waiting for the hosts to answer…";

export interface UseCancelHandlerOptions {
	client: BoundClient | null;
	threadId: string;
	abortAll: () => void;
	dismissModal: () => boolean;
	showHint: (message: string, durationMs?: number) => void;
	/** Shows a failed cancel. Like the other callbacks, only the first render's is used. */
	showError: (message: string) => void;
	onGracefulExit?: () => Promise<void>;
}

export interface UseCancelHandlerResult {
	/** The state machine instance, for external state updates (turnActive, modalOpen, etc.) */
	stateMachine: CancelStateMachine;
}

/**
 * Hook that wires Ctrl-C to the CancelStateMachine and tracks turn-active state
 * via thread:status events from the BoundClient.
 */
export function useCancelHandler({
	client,
	threadId,
	abortAll,
	dismissModal,
	showHint,
	showError,
	onGracefulExit,
}: UseCancelHandlerOptions): UseCancelHandlerResult {
	const { exit } = useApp();

	const smRef = useRef<CancelStateMachine | null>(null);

	if (!smRef.current) {
		smRef.current = new CancelStateMachine(threadId, {
			cancelThread: async (tid: string) => {
				if (!client) return true;
				// The host may wait up to 15 s for other hosts to answer (#1077).
				showHint(STOP_SENT_HINT, CANCEL_NOTICE_MS);
				const result = await client.cancelThread(tid);
				const notice = describeCancelResult(result, RETRY_CANCEL_HINT);
				if (notice) showHint(notice, CANCEL_NOTICE_MS);
				return !cancelIncomplete(result);
			},
			abortInFlightTools: abortAll,
			gracefulExit: async () => {
				if (onGracefulExit) {
					await onGracefulExit();
				}
				exit();
			},
			dismissModal,
			showHint,
			showError,
		});
	}

	// Keep threadId in sync
	useEffect(() => {
		smRef.current?.setThreadId(threadId);
	}, [threadId]);

	// Track turn-active state via thread:status events
	useEffect(() => {
		if (!client) return;

		const handler = (data: { thread_id: string; active: boolean }) => {
			if (!smRef.current) return;
			if (data.thread_id === threadId) {
				if (data.active) {
					smRef.current.turnStarted();
				} else {
					smRef.current.resetTurn();
				}
			}
		};

		client.on("thread:status", handler);
		return () => {
			client.off("thread:status", handler);
		};
	}, [client, threadId]);

	// Ctrl-C handler
	const handleCtrlC = useCallback(() => {
		smRef.current?.onCtrlC();
	}, []);

	useInput((input, key) => {
		if (key.ctrl && input === "c") {
			handleCtrlC();
		}
	});

	// biome-ignore lint/style/noNonNullAssertion: smRef.current is always set by the time we return
	return { stateMachine: smRef.current! };
}

/**
 * Extracted, testable core of the message:created handler's local-run path.
 *
 * This module contains the AbortController setup, timeout, agent:cancel wiring,
 * and cleanup so the behaviour can be verified in unit tests without starting
 * the full web server.
 */
import type {
	AgentLoopConfig,
	AgentLoopResult,
	ExternalTurnHook,
	HandleMessageTracker,
	MainAgentLoop,
} from "@bound/agent";
import { resolveEffectiveModelHint, WATCHED_TURN_INACTIVITY_TIMEOUT_MS } from "@bound/core";
import type { PlatformRegisteredTool } from "@bound/platforms";
import type { NumberedMessage, TypedEventEmitter } from "@bound/shared";

interface TimeoutScheduler {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(timeoutId: unknown): void;
}

const realTimeoutScheduler: TimeoutScheduler = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (timeoutId) => clearTimeout(timeoutId as ReturnType<typeof setTimeout>),
};

export interface RunLocalLoopParams {
	eventBus: TypedEventEmitter;
	threadId: string;
	userId: string;
	modelId: string;
	activeLoopAbortControllers: Map<string, AbortController>;
	agentLoopFactory: (config: AgentLoopConfig) => MainAgentLoop;
	/** Override for the 5-minute LLM timeout (milliseconds). Defaults to 300_000. */
	timeoutMs?: number;
	/** Scheduler for the inactivity timer; injectable for deterministic tests. */
	timeoutScheduler?: TimeoutScheduler;
	/** Cooperative cancellation: checked at yield points in the agent loop. */
	shouldYield?: () => boolean;
	/** Cancellation requested by the owning ThreadExecutor. */
	abortSignal?: AbortSignal;
	/** Platform identifier for platform-scoped threads (e.g. "discord"). */
	platform?: string;
	/** Client tools from WS connections subscribed to this thread. */
	clientTools?: AgentLoopConfig["clientTools"];
	/** Connection ID for the WS connection that provided client tools. */
	connectionId?: string;
	/** Optional system prompt addition from the WebSocket connection. */
	systemPromptAddition?: string;
	/** Platform MCP tools with execute closures (e.g., discord_send_message). */
	platformTools?: PlatformRegisteredTool[];
	/** Connector-authored server instructions for connector-bound threads. */
	platformInstructions?: string;
	/**
	 * Cross-handler-invocation span tracker. Forwarded into AgentLoopConfig
	 * so client tool dispatches open `tool.dispatch` spans on it.
	 */
	handleMessageTracker?: HandleMessageTracker;
	/** Suppress all tools for this turn (see AgentLoopConfig.noTools). */
	noTools?: boolean;
	/** Hard cap on output tokens for this turn (see AgentLoopConfig.maxOutputTokens). */
	maxOutputTokens?: number;
	/**
	 * The client messages of the executor turn this loop runs, read when it emits output, so
	 * that its stream chunks and alerts name their run (#1002). Undefined: they name none.
	 */
	turnMessages?: () => NumberedMessage[] | undefined;
	/**
	 * #1085 S5g: builds the turn's external-turn hook, handed the inactivity watchdog's reset so
	 * it can feed it on real progress during an external wait. Absent: the loop gets no hook.
	 */
	externalTurn?: (onActivity: () => void) => ExternalTurnHook;
}

export interface RunLocalLoopResult {
	agentResult: AgentLoopResult;
	/** AbortSignal that was handed to the agent loop. */
	signal: AbortSignal;
}

/**
 * Runs a single agent loop locally with AbortController wiring for:
 * - agent:cancel events targeted at the thread
 * - a configurable LLM-response timeout
 *
 * Guarantees cleanup (clearTimeout, off("agent:cancel"), map.delete) even on
 * error via a finally block.
 */
/** Resolve the effective model for either task-bound or ordinary threads. */
export function resolveThreadModel(
	db: import("bun:sqlite").Database,
	threadId: string,
	nodeDefault: string,
	taskId?: string,
): string {
	return resolveEffectiveModelHint(db, threadId, nodeDefault, taskId);
}

export async function runLocalAgentLoop(params: RunLocalLoopParams): Promise<RunLocalLoopResult> {
	const {
		eventBus,
		threadId,
		userId,
		modelId,
		activeLoopAbortControllers,
		agentLoopFactory,
		// Outer inactivity timeout, shared with platform intake turns (#560).
		// Must be longer than the inner stream-level silence budget so the inner
		// retry logic gets a chance to recover before we tear down the request.
		// Fed only by real progress (#559): stream chunks, tool results, Yard
		// lifecycle events, nested aux turns, and client-tool relay progress.
		timeoutMs = WATCHED_TURN_INACTIVITY_TIMEOUT_MS,
		timeoutScheduler = realTimeoutScheduler,
		shouldYield,
		platform,
		clientTools,
		connectionId,
		systemPromptAddition,
		platformTools,
		platformInstructions,
		handleMessageTracker,
		noTools,
		maxOutputTokens,
		turnMessages,
		externalTurn,
		abortSignal: parentAbortSignal,
	} = params;

	const abortController = new AbortController();
	activeLoopAbortControllers.set(threadId, abortController);
	const abortFromParent = (): void => {
		abortController.abort(parentAbortSignal?.reason);
	};
	if (parentAbortSignal) {
		if (parentAbortSignal.aborted) {
			abortFromParent();
		} else {
			parentAbortSignal.addEventListener("abort", abortFromParent, { once: true });
		}
	}

	// Resettable inactivity timeout — restarted each time the loop signals
	// activity. This is the interactive turn's only stall guard: the owning
	// ThreadExecutor runs interactive turns without an absolute deadline, so a
	// long but active turn (e.g. a Yard with an hours-long budget) survives.
	// The reason keeps its "LLM response timeout" prefix: error classification
	// treats it as a genuine stall rather than a retryable transport error.
	const abortForInactivity = (): void => {
		abortController.abort(new Error(`LLM response timeout: no agent activity for ${timeoutMs}ms`));
	};
	let timeoutId = timeoutScheduler.setTimeout(abortForInactivity, timeoutMs);

	const resetTimeout = (): void => {
		timeoutScheduler.clearTimeout(timeoutId);
		timeoutId = timeoutScheduler.setTimeout(abortForInactivity, timeoutMs);
	};

	const onCancel = (payload: { thread_id: string }): void => {
		if (payload.thread_id === threadId) {
			abortController.abort();
		}
	};
	eventBus.on("agent:cancel", onCancel);

	try {
		const agentLoop = agentLoopFactory({
			threadId,
			userId,
			modelId,
			abortSignal: abortController.signal,
			onActivity: resetTimeout,
			onStreamChunk: (chunk) => {
				resetTimeout();
				const messages = turnMessages?.();
				eventBus.emit("stream:chunk", {
					thread_id: threadId,
					chunk,
					...(messages && { messages }),
				});
			},
			shouldYield,
			platform,
			clientTools,
			connectionId,
			systemPromptAddition,
			platformTools,
			platformInstructions,
			handleMessageTracker,
			noTools,
			maxOutputTokens,
			...(turnMessages && { turnMessages }),
			...(externalTurn && { externalTurn: externalTurn(resetTimeout) }),
		});
		const agentResult = await agentLoop.run();
		return { agentResult, signal: abortController.signal };
	} finally {
		timeoutScheduler.clearTimeout(timeoutId);
		eventBus.off("agent:cancel", onCancel);
		parentAbortSignal?.removeEventListener("abort", abortFromParent);
		activeLoopAbortControllers.delete(threadId);
	}
}

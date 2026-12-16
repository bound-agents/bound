/**
 * Thread transitions with lock management and rollback.
 */

import type { BoundClient } from "@bound/client";
import type { McpServerConfig } from "../config";
import { acquireLock as defaultAcquireLock, releaseLock as defaultReleaseLock } from "../lockfile";
import type { AppLogger } from "../logging";
import type { McpServerManager } from "../mcp/manager";
import type { ResolvedSandboxConfig } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";
import type { AttachParams } from "./attach";
import { type AttachResult, performAttach as defaultPerformAttach } from "./attach";

/** Injectable dependencies for testing without module mocks. */
export interface TransitionDeps {
	acquireLock: (configDir: string, threadId: string, cwd: string) => void;
	releaseLock: (configDir: string, threadId: string) => void;
	performAttach: (params: AttachParams) => Promise<AttachResult>;
}

const defaultDeps: TransitionDeps = {
	acquireLock: defaultAcquireLock,
	releaseLock: defaultReleaseLock,
	performAttach: defaultPerformAttach,
};

export interface TransitionParams {
	client: BoundClient;
	/** The thread being left; null when leaving a draft session (#541). */
	oldThreadId: string | null;
	/** The thread to attach; null for /clear, which returns to a draft session (#541). */
	newThreadId: string | null;
	configDir: string;
	cwd: string;
	hostname: string;
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	logger: AppLogger;
	inFlightTools: Map<string, AbortController>;
	confirmFn?: (toolName: string) => Promise<boolean>;
	model?: string | null;
	/** Resolved shell for the bash-family tool, threaded into re-attach. */
	shell: ResolvedShell;
	/** Resolved filesystem sandbox policy, threaded into re-attach. */
	sandbox: ResolvedSandboxConfig;
	/** Context files injected into the system prompt during re-attach. */
	injectContextFiles?: string[];
	/** Read-only observer session (#759): no thread locks, observer subscribe. */
	observe?: boolean;
	/** Override deps for testing (avoids mock.module leaks in bun). */
	deps?: Partial<TransitionDeps>;
}

export type TransitionResult =
	| { ok: true; attachResult: AttachResult; threadId: string }
	/** /clear: the session is back in draft; the thread is created on the next send. */
	| { ok: true; attachResult: null; threadId: null }
	| { ok: false; error: string; degraded: boolean };

/**
 * Transition to a new thread with ordered sequence and rollback.
 *
 * Sequence:
 * 1. Drain in-flight tools
 * 2. Unsubscribe old thread (skipped from a draft)
 * 3. Release old lock (skipped from a draft)
 * 4. /clear stops here: the session returns to draft, no thread is created (#541)
 * 5. Acquire new lock (rollback on failure)
 * 6. Verify thread exists (rollback on failure)
 * 7. Perform attach (rollback on failure)
 *
 * Rollback: Re-subscribe to old, re-acquire old lock (a draft has neither).
 * Rollback failure: Return degraded=true if old lock is gone.
 */
export async function transitionThread(params: TransitionParams): Promise<TransitionResult> {
	const {
		client,
		oldThreadId,
		newThreadId: _newThreadId,
		configDir,
		cwd,
		hostname,
		mcpManager,
		mcpConfigs,
		logger,
		inFlightTools,
		confirmFn,
		model,
		shell,
		sandbox,
		injectContextFiles,
		observe = false,
		deps: _deps,
	} = params;

	const deps = { ...defaultDeps, ..._deps };
	const { performAttach } = deps;
	// An observer never holds thread locks (#759), so it cannot block or be
	// blocked by the session that runs the thread's tools.
	const acquireLock = observe ? () => {} : deps.acquireLock;
	const releaseLock = observe ? () => {} : deps.releaseLock;

	const newThreadId = _newThreadId;

	logger.info("transition_start", {
		oldThreadId: oldThreadId ?? "draft",
		newThreadId: newThreadId ?? "draft",
		actionType: newThreadId ? "attach" : "clear",
	});

	logger.info("transition_drain_tools", {
		toolCount: inFlightTools.size,
	});

	const toolAborts = Array.from(inFlightTools.values()).map((controller) => {
		controller.abort();
		return controller;
	});

	if (toolAborts.length > 0) {
		// Wait up to 500ms for handlers to complete.
		// This is an intentional trade-off: we wait a fixed duration
		// rather than attempting to detect completion (which is unreliable with async handlers).
		// The 500ms window balances responsiveness with handler cleanup.
		await new Promise((resolve) => setTimeout(resolve, 500));
	}

	if (oldThreadId !== null) {
		logger.info("transition_unsubscribe_old", { oldThreadId });
		client.unsubscribe(oldThreadId);

		logger.info("transition_release_old_lock", { oldThreadId });
		releaseLock(configDir, oldThreadId);
	}

	// /clear returns to a draft session: the next send materializes a thread.
	if (!newThreadId) {
		logger.info("transition_complete", { newThreadId: "draft", model: model || null });
		return { ok: true, attachResult: null, threadId: null };
	}

	logger.info("transition_acquire_new_lock", { newThreadId });
	try {
		acquireLock(configDir, newThreadId, cwd);
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error);
		logger.error("transition_acquire_new_lock_failed", { error: errorMsg });
		return await rollback(
			client,
			oldThreadId,
			configDir,
			cwd,
			logger,
			errorMsg,
			acquireLock,
			observe,
		);
	}

	logger.info("transition_verify_thread", { newThreadId });
	try {
		await client.getThread(newThreadId);
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error);
		logger.error("transition_verify_thread_failed", { error: errorMsg });
		releaseLock(configDir, newThreadId);
		return await rollback(
			client,
			oldThreadId,
			configDir,
			cwd,
			logger,
			errorMsg,
			acquireLock,
			observe,
		);
	}

	logger.info("transition_attach", { newThreadId });
	try {
		const attachResult = await performAttach({
			client,
			threadId: newThreadId,
			mcpManager,
			mcpConfigs,
			cwd,
			hostname,
			logger,
			confirmFn,
			shell,
			sandbox,
			injectContextFiles,
			observe,
		});

		logger.info("transition_complete", {
			newThreadId,
			model: model || null,
		});

		return {
			ok: true,
			attachResult,
			threadId: newThreadId,
		};
	} catch (error) {
		const errorMsg = error instanceof Error ? error.message : String(error);
		logger.error("transition_attach_failed", { error: errorMsg });
		releaseLock(configDir, newThreadId);
		return await rollback(
			client,
			oldThreadId,
			configDir,
			cwd,
			logger,
			errorMsg,
			acquireLock,
			observe,
		);
	}
}

/**
 * Rollback helper: re-subscribe to old thread, re-acquire old lock.
 * If rollback fails, return degraded=true.
 */
async function rollback(
	client: BoundClient,
	oldThreadId: string | null,
	configDir: string,
	cwd: string,
	logger: AppLogger,
	originalError: string,
	acquireLock: (configDir: string, threadId: string, cwd: string) => void,
	observe = false,
): Promise<TransitionResult> {
	logger.info("transition_rollback_start", { oldThreadId: oldThreadId ?? "draft" });

	// A draft session held no subscription or lock: it stays a draft.
	if (oldThreadId === null) {
		return { ok: false, error: `Transition failed: ${originalError}`, degraded: false };
	}

	try {
		if (observe) client.subscribe(oldThreadId, { observe: true });
		else client.subscribe(oldThreadId);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		logger.error("transition_rollback_resubscribe_failed", { error: msg });
	}

	// Re-acquire old lock (if this fails, enter degraded mode)
	try {
		acquireLock(configDir, oldThreadId, cwd);
		logger.info("transition_rollback_complete", {
			error: originalError,
			degraded: false,
		});
		return {
			ok: false,
			error: `Transition failed: ${originalError}`,
			degraded: false,
		};
	} catch (error) {
		// Another process grabbed the old lock
		const msg = error instanceof Error ? error.message : String(error);
		logger.error("transition_rollback_failed", {
			error: msg,
			originalError,
		});
		return {
			ok: false,
			error: `Transition failed: ${originalError}. Rollback also failed: ${msg}. Entering degraded mode.`,
			degraded: true,
		};
	}
}

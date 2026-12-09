/**
 * Draft-session thread materialization (#541). A boundless launched without
 * `--attach` (or after `/clear`) holds no thread: the first sent message
 * creates one, takes its lock, records it in the session registry, and
 * subscribes. Tools are already configured on the client (`session:configure`
 * is per connection, and the daemon re-delivers it on `thread:subscribe`).
 */

import type { BoundClient } from "@bound/client";
import type { Thread } from "@bound/shared";
import { rememberLocalSession as defaultRememberLocalSession } from "../acp/session-registry";
import { acquireLock as defaultAcquireLock } from "../lockfile";
import type { AppLogger } from "../logging";

export interface MaterializeDeps {
	acquireLock: (configDir: string, threadId: string, cwd: string) => void;
	rememberLocalSession: (configDir: string, threadId: string, cwd: string) => void;
}

const defaultDeps: MaterializeDeps = {
	acquireLock: defaultAcquireLock,
	rememberLocalSession: defaultRememberLocalSession,
};

export interface MaterializeParams {
	client: BoundClient;
	configDir: string;
	cwd: string;
	logger: Pick<AppLogger, "info" | "error">;
	deps?: Partial<MaterializeDeps>;
}

export type MaterializeResult = { ok: true; thread: Thread } | { ok: false; error: string };

/**
 * The local key thread-scoped TUI state (views, sandbox overrides, event
 * filters) uses while a session is a draft. It never matches a server thread
 * id, and thread endpoints are never called with it.
 */
export const DRAFT_VIEW_THREAD_ID = "";

/**
 * Create the session's thread on first send. A failure leaves the session in
 * draft with no subscription or lock. A thread created before a lock failure
 * stays empty on the server; it is never retried here, so a second send does
 * not leave a second one behind.
 */
export async function materializeDraftThread(
	params: MaterializeParams,
): Promise<MaterializeResult> {
	const { client, configDir, cwd, logger } = params;
	const { acquireLock, rememberLocalSession } = { ...defaultDeps, ...params.deps };

	logger.info("materialize_thread_start", {});
	let thread: Thread;
	try {
		// Tag new threads as `boundless` so the daemon injects the right
		// platform context into the agent's volatile state.
		thread = await client.createThread({ interface: "boundless" });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error("materialize_thread_create_failed", { error: message });
		return { ok: false, error: `Could not create a thread: ${message}` };
	}

	try {
		acquireLock(configDir, thread.id, cwd);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error("materialize_thread_lock_failed", { threadId: thread.id, error: message });
		return { ok: false, error: message };
	}

	try {
		rememberLocalSession(configDir, thread.id, cwd);
	} catch (error) {
		// The registry only feeds ACP session import; a failed write must not
		// block the send.
		logger.error("materialize_thread_registry_failed", {
			threadId: thread.id,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	client.subscribe(thread.id);
	logger.info("materialize_thread_complete", { threadId: thread.id });
	return { ok: true, thread };
}

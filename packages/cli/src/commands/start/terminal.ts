/**
 * Terminal tab wiring (#613): the daemon's {@link TerminalSessionManager}
 * spawns each tab on its own unkernel PTY VM with `/home/user` synced to the
 * ClusterFs (and through the outbox to the cluster), never on the agent's
 * serialized `bms_bash` executor.
 */

import type { Database } from "bun:sqlite";
import {
	checkUnkernelSupport,
	createUnkernelPtySession,
	type IFileSystem,
	type UnkernelExecutor,
	type UnkernelPtySessionOptions,
} from "@bound/sandbox";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { type TerminalBackend, TerminalSessionManager } from "@bound/web";

export interface TerminalWiringDeps {
	clusterFs: IFileSystem | null;
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger: Pick<Logger, "info" | "warn">;
	/** The agent executor: a terminal boots the distro image it already resolved. */
	sandboxExecutor?: UnkernelExecutor | null;
	/** Session factory override (tests). */
	createSession?: typeof createUnkernelPtySession;
	support?: () => { supported: boolean };
}

/** The daemon's terminal manager, or null when this host cannot boot one. */
export function createTerminalSessions(deps: TerminalWiringDeps): TerminalSessionManager | null {
	const clusterFs = deps.clusterFs;
	if (!clusterFs) return null;
	if (!(deps.support ?? checkUnkernelSupport)().supported) return null;
	const createSession = deps.createSession ?? createUnkernelPtySession;
	return new TerminalSessionManager({
		logger: deps.logger,
		spawn: async ({ cols, rows }): Promise<TerminalBackend> => {
			const distroPath = deps.sandboxExecutor?.activeDistro?.path;
			const options: UnkernelPtySessionOptions = {
				clusterFs,
				persistence: { db: deps.db, siteId: deps.siteId },
				eventBus: deps.eventBus,
				cols,
				rows,
				...(distroPath && { distroPath }),
				onConflict: (paths) =>
					deps.logger.info("terminal flush overwrote concurrent edits (last writer wins)", {
						paths,
					}),
				onSyncError: (error) =>
					deps.logger.warn("terminal workspace sync failed", {
						error: error instanceof Error ? error.message : String(error),
					}),
			};
			const session = await createSession(options);
			return {
				output: session.output,
				write: (data) => session.write(data),
				resize: (c, r) => session.resize(c, r),
				close: () => session.close(),
				ended: session.ended,
			};
		},
	});
}

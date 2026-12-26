/**
 * Terminal tab wiring (#613): the daemon's {@link TerminalSessionManager}
 * spawns each tab on its own unkernel PTY VM with `/home/user` synced to the
 * ClusterFs (and through the outbox to the cluster), never on the agent's
 * serialized `bms_bash` executor.
 */

import type { Database } from "bun:sqlite";
import { describeHeldDeletions } from "@bound/agent";
import {
	checkUnkernelSupport,
	createUnkernelPtySession,
	type IFileSystem,
	type UnkernelExecutor,
	type UnkernelPtySessionOptions,
} from "@bound/sandbox";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { type TerminalBackend, TerminalSessionManager } from "@bound/web";
import { creditFileOwner } from "./agent-factory";

export interface TerminalWiringDeps {
	clusterFs: IFileSystem | null;
	db: Database;
	siteId: string;
	eventBus: TypedEventEmitter;
	logger: Pick<Logger, "info" | "warn">;
	/** The agent executor: a terminal boots the distro image it already resolved. */
	sandboxExecutor?: UnkernelExecutor | null;
	/**
	 * Host path of the terminals' shared persistent data disk (#828). The first
	 * open terminal on a distro image holds it; others boot without it.
	 */
	dataDiskPath?: string;
	/** Session factory override (tests). */
	createSession?: typeof createUnkernelPtySession;
	support?: () => { supported: boolean };
}

const quote = (path: string) => JSON.stringify(path.length > 120 ? `${path.slice(0, 120)}…` : path);

/** Up to three items, then a count of the rest. */
function list(items: string[]): string {
	const shown = items.slice(0, 3);
	if (items.length > shown.length) shown.push(`(+${items.length - shown.length} more)`);
	return shown.join(", ");
}

/** The daemon's terminal manager, or null when this host cannot boot one. */
export function createTerminalSessions(deps: TerminalWiringDeps): TerminalSessionManager | null {
	const clusterFs = deps.clusterFs;
	if (!clusterFs) return null;
	if (!(deps.support ?? checkUnkernelSupport)().supported) return null;
	const createSession = deps.createSession ?? createUnkernelPtySession;
	return new TerminalSessionManager({
		logger: deps.logger,
		spawn: async ({ cols, rows }, reportNotice): Promise<TerminalBackend> => {
			const distroPath = deps.sandboxExecutor?.activeDistro?.path;
			const options: UnkernelPtySessionOptions = {
				clusterFs,
				persistence: { db: deps.db, siteId: deps.siteId },
				eventBus: deps.eventBus,
				cols,
				rows,
				...(distroPath && { distroPath }),
				...(distroPath && deps.dataDiskPath && { dataDisk: { path: deps.dataDiskPath } }),
				onConflict: (paths) => {
					deps.logger.warn("terminal flush overwrote concurrent edits (last writer wins)", {
						paths,
					});
					reportNotice(`Terminal changes replaced concurrent edits: ${list(paths.map(quote))}`);
				},
				onSkippedConflict: (paths) =>
					deps.logger.warn("terminal flush skipped concurrent edits", { paths }),
				onUnsaved: (files) =>
					reportNotice(
						`Not saved, and lost if Bound restarts: ${list(files.map(({ path, detail }) => `${quote(path)} (${detail})`))}`,
					),
				onSavedLater: (paths) => reportNotice(`Now saved: ${list(paths.map(quote))}`),
				onHeldDeletions: (held) =>
					reportNotice(describeHeldDeletions(held, (paths) => list(paths.map(quote)))),
				onAbandonedDeletions: (paths) =>
					reportNotice(
						`Deletion abandoned, because the saved version changed while it waited; the newer file returns: ${list(paths.map(quote))}`,
					),
				onStoredForOwner: creditFileOwner(deps),
				warn: (message, context) => deps.logger.warn(`[workspace] ${message}`, context),
				onSyncError: (error) =>
					deps.logger.warn("terminal workspace sync failed", {
						error: error instanceof Error ? error.message : String(error),
					}),
			};
			const session = await createSession(options);
			if (options.dataDisk && !session.dataDisk) {
				deps.logger.info(
					"terminal booted without the persistent data disk: another terminal holds it, so root changes last until this one closes",
					{ path: options.dataDisk.path },
				);
			}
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

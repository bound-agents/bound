import { reconcileDeferredIndexAdvisory } from "@bound/agent";
import { type AppContext, buildDeferredIndexesOffThread, DEFERRED_INDEXES } from "@bound/core";

type DeferredIndexContext = Pick<
	AppContext,
	"db" | "siteId" | "hostName" | "eventBus" | "logger" | "pendingDeferredIndexes" | "dbPath"
>;

/**
 * #620: indexes the schema step deferred on a large table are built only after
 * the web server listens, in a Worker on its own SQLite connection: `CREATE
 * INDEX` is synchronous, so building it on this thread would freeze the event
 * loop and fail healthcheck probes for the whole build. #991: the worker skips
 * an index whose lock would outlast writes' busy timeout, and one advisory per
 * site points at `boundctl db build-indexes`. It resolves on a boot that finds
 * nothing missing, or once the worker skips nothing.
 *
 * Resolves once the build settles and the advisory is reconciled; never rejects.
 * Nothing is reconciled after `stack` runs its deferred cancel.
 */
export async function startDeferredIndexBuild(
	appContext: DeferredIndexContext,
	stack: { defer(fn: () => void): void },
	build: typeof buildDeferredIndexesOffThread = buildDeferredIndexesOffThread,
): Promise<void> {
	const { logger } = appContext;
	const pendingIndexes = appContext.pendingDeferredIndexes ?? [];
	const dbPath = appContext.dbPath;
	const reconcile = (missing: ReadonlyArray<{ name: string; reason: string }>) => {
		try {
			reconcileDeferredIndexAdvisory(appContext.db, {
				siteId: appContext.siteId,
				hostName: appContext.hostName,
				missing,
				eventBus: appContext.eventBus,
			});
		} catch (error) {
			logger.warn("Could not update the deferred index advisory", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	if (pendingIndexes.length === 0) {
		reconcile([]);
		return;
	}
	if (!dbPath || dbPath === ":memory:") return;
	const startedAt = performance.now();
	logger.info("Building deferred indexes off the main thread", { indexes: pendingIndexes });
	let stopped = false;
	try {
		const running = build(dbPath, {
			indexes: DEFERRED_INDEXES.filter((index) => pendingIndexes.includes(index.name)),
		});
		stack.defer(() => {
			stopped = true;
			running.cancel();
		});
		const { built, skipped, timings } = await running.done;
		if (stopped) return;
		logger.info("Deferred indexes ready", {
			indexes: built,
			timings,
			duration_ms: Math.round(performance.now() - startedAt),
		});
		for (const { name, reason } of skipped) {
			logger.warn(
				"Deferred index not built while running; run `boundctl db build-indexes` with Bound stopped",
				{ index: name, reason },
			);
		}
		reconcile(skipped);
	} catch (error) {
		if (stopped) return;
		logger.warn("Deferred index build failed; it retries on next boot", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

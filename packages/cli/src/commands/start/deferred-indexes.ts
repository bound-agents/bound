import { reconcileDeferredIndexAdvisory } from "@bound/agent";
import {
	type AppContext,
	buildDeferredIndexesOffThread,
	DEFERRED_INDEX_ESTIMATE_VERSION,
	DEFERRED_INDEXES,
	type DeferredIndexBuildResult,
	type DeferredIndexConditions,
	getDeferredIndexSkips,
	type RememberedIndexSkip,
	readDeferredIndexConditions,
	setDeferredIndexSkips,
} from "@bound/core";

/**
 * A remembered skip holds while the database has not shrunk by more than this
 * fraction, usable memory is unchanged, and the estimate is the same version
 * (#1050). Growth keeps it: a larger table only predicts a longer lock.
 */
const SHRINK_RECHECK_FRACTION = 0.1;

/** Whether `skip`, measured on an earlier boot, still predicts the same outcome. */
function stillHolds(skip: RememberedIndexSkip, now: DeferredIndexConditions): boolean {
	return (
		skip.estimateVersion === DEFERRED_INDEX_ESTIMATE_VERSION &&
		now.usableMemoryBytes === skip.usableMemoryBytes &&
		now.databaseBytes >= skip.databaseBytes * (1 - SHRINK_RECHECK_FRACTION)
	);
}

const tableOf = (name: string) => DEFERRED_INDEXES.find((index) => index.name === name)?.table;

/**
 * Skips worth remembering: those that read the table (a full read each boot is
 * the cost, #1050), and those left unread because another index on the same
 * table was. A skip that read nothing costs nothing to repeat, and a failed
 * read may not fail again.
 */
function toRemember(
	skipped: DeferredIndexBuildResult["skipped"],
	conditions: DeferredIndexConditions,
): RememberedIndexSkip[] {
	const remembered: RememberedIndexSkip[] = [];
	for (const { name, reason, readMs } of skipped) {
		const table = tableOf(name);
		if (!table) continue;
		if (readMs === null && !reason.startsWith("not timed:")) continue;
		remembered.push({
			name,
			table,
			reason,
			...conditions,
			estimateVersion: DEFERRED_INDEX_ESTIMATE_VERSION,
		});
	}
	return remembered;
}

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
 * #1050: a skip that read its table is remembered in `host_meta`, with the
 * database size and usable memory it was measured under. Later boots do not
 * read that table again while the skip still holds (see {@link stillHolds});
 * the remembered indexes stay in the advisory. Building them offline clears it.
 *
 * Resolves once the build settles and the advisory is reconciled; never rejects.
 * Nothing is reconciled after `stack` runs its deferred cancel.
 */
export async function startDeferredIndexBuild(
	appContext: DeferredIndexContext,
	stack: { defer(fn: () => void): void },
	build: typeof buildDeferredIndexesOffThread = buildDeferredIndexesOffThread,
	readConditions: (dbPath: string) => DeferredIndexConditions = readDeferredIndexConditions,
): Promise<void> {
	const { logger, db } = appContext;
	const pendingIndexes = appContext.pendingDeferredIndexes ?? [];
	const dbPath = appContext.dbPath;
	const reconcile = (missing: ReadonlyArray<{ name: string; reason: string }>) => {
		try {
			reconcileDeferredIndexAdvisory(db, {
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
	const remember = (skips: RememberedIndexSkip[]) => {
		try {
			setDeferredIndexSkips(db, skips);
		} catch (error) {
			logger.warn("Could not record the skipped deferred indexes", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	if (pendingIndexes.length === 0) {
		remember([]);
		reconcile([]);
		return;
	}
	if (!dbPath || dbPath === ":memory:") return;
	const conditions = readConditions(dbPath);
	// Only skips of indexes still missing, measured under conditions that still hold.
	const held = getDeferredIndexSkips(db).filter(
		(skip) => pendingIndexes.includes(skip.name) && stillHolds(skip, conditions),
	);
	const heldTables = new Set(held.map((skip) => skip.table));
	const carried = pendingIndexes
		.filter((name) => heldTables.has(tableOf(name) ?? ""))
		.map((name) => ({
			name,
			reason:
				(held.find((skip) => skip.name === name)?.reason ??
					`not timed: ${held.find((skip) => skip.table === tableOf(name))?.name} on the same table was skipped`) +
				" (measured on an earlier boot)",
		}));
	const carriedSkips = held.filter((skip) => carried.some(({ name }) => name === skip.name));
	const toBuild = DEFERRED_INDEXES.filter(
		(index) => pendingIndexes.includes(index.name) && !heldTables.has(index.table),
	);
	for (const { name, reason } of carried) {
		logger.warn(
			"Deferred index not built while running; run `boundctl db build-indexes` with Bound stopped",
			{ index: name, reason },
		);
	}
	if (toBuild.length === 0) {
		remember(carriedSkips);
		reconcile(carried);
		return;
	}
	const startedAt = performance.now();
	logger.info("Building deferred indexes off the main thread", {
		indexes: toBuild.map(({ name }) => name),
	});
	let stopped = false;
	try {
		const running = build(dbPath, { indexes: toBuild });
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
		remember([...carriedSkips, ...toRemember(skipped, conditions)]);
		reconcile([...carried, ...skipped]);
	} catch (error) {
		if (stopped) return;
		logger.warn("Deferred index build failed; it retries on next boot", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

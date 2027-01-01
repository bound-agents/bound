import type { Database } from "bun:sqlite";
import { type ExternalTurnHook, type ExternalTurnRunResult, runExternalTurn } from "@bound/agent";
import { findLatestExternalMessageWake, readExternalWakeSend } from "@bound/core";
import { watchProgress } from "./aux-external-turn.js";
import type { ExternalTurnDeps } from "./external-turn-deps.js";

type RunLogger = Parameters<typeof runExternalTurn>[0]["logger"];
type ReadScope = "all" | readonly string[] | null;

const UNSETTLED = new Set(["queued", "sending", "accepted", "uncertain"]);
/** The route host answered that it never started the wake, or it never left this host. */
const NEVER_RAN = new Set(["refused", "withdrawn", "stale"]);
/** The wake a user's cancel asks the route host to stop (thread_cancel, wake_id scope). */
interface MessageTurnStopScope {
	wakeId: string;
	targetSiteId: string;
}

export interface MessageExternalTurn {
	/** The turn's hook, fed the loop's inactivity watchdog (#559) on progress only. */
	hook(onActivity?: () => void): ExternalTurnHook;
	/** While this turn waits on a wake it sent: that wake and its route host. Else null. */
	stopScope(): MessageTurnStopScope | null;
	/**
	 * True once this turn queued a wake the route host may have run: from then on a released
	 * wait must not leave its claims for a restart to run it again (R-ET82). False while its
	 * newest wake was refused, withdrawn or found stale, which prove that turn never ran.
	 */
	sent(): boolean;
	/** A user's cancel forwarded a stop scoped to this wake (see {@link stopScope}). */
	markStopForwarded(wakeId: string): void;
	/**
	 * How the loop's last external attempt ended: `stale` a second time is a failure no route
	 * host reported, and `cancelled` an interruption that followed a forwarded user stop.
	 */
	endedAs(): "stale" | "cancelled" | null;
}

/**
 * #1085 S5g: the external-turn hook of one message turn. No owner and no limit (D9-2); the
 * waiter takes no stop (a user's cancel goes to the route host through the thread_cancel
 * forwarder, D9-6, scoped to the wake); drain and shutdown release it (D9-5). `forRun` is
 * called once, on the first attempt, so a native turn reads and allocates nothing here.
 */
export function createMessageExternalTurn(options: {
	deps: ExternalTurnDeps;
	db: Database;
	siteId: string;
	logger: RunLogger;
	threadId: string;
	ownerUserId: string;
	/** R-ET75: the claimed messages that started the turn. */
	triggerMessageIds: readonly string[];
	/** The native turn's read scope; a thunk is read only when a wake is built. */
	fileReadScope?: ReadScope | (() => ReadScope);
	/** Tests only: the waiter's poll interval. */
	pollMs?: number;
}): MessageExternalTurn {
	const { deps, db, siteId, threadId } = options;
	let run: ReturnType<ExternalTurnDeps["forRun"]> | null = null;
	/** The newest message wake on the thread before this turn sent one. */
	let before: string | null | undefined;
	let waiting = false;
	let last: ExternalTurnRunResult | null = null;
	const stopsForwarded = new Set<string>();
	/** Once found, the own wake is read by primary key: no per-poll sort of the thread's records. */
	let found: string | null = null;
	const ownWake = () => {
		if (before === undefined) return null;
		if (found !== null) {
			const row = readExternalWakeSend(db, found);
			// A settled wake may be followed by a rebuilt one: look for the newest again.
			if (row && UNSETTLED.has(row.state)) return row;
		}
		const wake = findLatestExternalMessageWake(db, threadId);
		const own = wake && wake.wake_id !== before ? wake : null;
		found = own?.wake_id ?? null;
		return own;
	};
	return {
		hook(onActivity) {
			const progress = onActivity ? watchProgress(db, ownWake, onActivity) : null;
			return {
				admits: () => deps.admits(),
				pathSupported: (routeSiteId) => deps.pathSupported(routeSiteId),
				run: async (input) => {
					if (!run) {
						before = findLatestExternalMessageWake(db, threadId)?.wake_id ?? null;
						run = deps.forRun({});
						if (progress) run.routeWatch = progress.watch(run.routeWatch);
					}
					waiting = true;
					try {
						last = await runExternalTurn({
							db,
							siteId,
							logger: options.logger,
							kind: "message",
							ownerId: null,
							gate: run.gate,
							releaseSignal: run.releaseSignal,
							requestStop: run.requestStop,
							routeWatch: run.routeWatch,
							...(options.pollMs !== undefined && { pollMs: options.pollMs }),
							assemble: () =>
								input.assemble({
									triggers: options.triggerMessageIds.map((id) => ({ message_id: id })),
									triggerCount: options.triggerMessageIds.length,
									ownerUserId: options.ownerUserId,
									fileReadScope: wakeReadScope(options.fileReadScope),
									thinkingLevel: "high",
								}),
							redirected: input.redirected,
							...(input.redirectedFrom !== undefined && { redirectedFrom: input.redirectedFrom }),
						});
						return last;
					} finally {
						waiting = false;
					}
				},
			};
		},
		stopScope() {
			if (!waiting) return null;
			const wake = ownWake();
			if (!wake || !UNSETTLED.has(wake.state) || !wake.route_site_id) return null;
			return { wakeId: wake.wake_id, targetSiteId: wake.route_site_id };
		},
		sent: () => {
			const wake = ownWake();
			return wake !== null && !NEVER_RAN.has(wake.state);
		},
		markStopForwarded: (wakeId) => {
			stopsForwarded.add(wakeId);
		},
		endedAs: () => {
			if (last?.kind === "failed" && last.reason === "stale") return "stale";
			if (last?.kind === "interrupted" && stopsForwarded.has(last.wakeId)) return "cancelled";
			return null;
		},
	};
}

function wakeReadScope(scope: ReadScope | (() => ReadScope) | undefined): "all" | string[] {
	const value = typeof scope === "function" ? scope() : scope;
	return value === "all" ? "all" : [...(value ?? [])];
}

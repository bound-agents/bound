import type { Database } from "bun:sqlite";
import {
	acknowledgeBatch,
	CLIENT_SESSION_HOST_STALE_MS,
	type DispatchEntry,
	emitDurableWorkWritten,
	enqueueMessage,
	enqueueNotification,
	findHostRoutingRowById,
	findLatestTurnHostForThread,
	findRunningExternalMessageTurnHost,
	findRunningTaskClaimForThread,
	isHostReachable,
	listClientSessionSiteIdsByThreadId,
	listReleasedHeldNotifications,
	listUndeliveredPeerDurableWorkByKind,
	takeUndeliveredDurableWork,
	withdrawExternalWake,
	withTx,
} from "@bound/core";
import { isExternalNotifyWakeup, RPC_REQUEST_TTL_MS, type TypedEventEmitter } from "@bound/shared";
import { resolveClientSessionHost } from "./delegation";
import { type EligibleHost, routeRelayRequest } from "./relay-router";
import type { TopologyRole } from "./topology";

/**
 * Route a notify/introspect wakeup to the host that should run the woken
 * loop (#91 regression under unified delegation).
 *
 * Dispatch (`durable_work` kind `dispatch_message`) is LOCAL-ONLY: enqueueing a notification wakes a loop on
 * whatever host the notify happened to run on. When the target thread's live
 * boundless session — and typically its active loop — is on ANOTHER host,
 * that local enqueue mints a second, detached loop for the same thread:
 * two hosts, two loops, one thread, no cross-host lock, and the detached
 * loop can't run the thread's client tools anyway.
 *
 * The pre-unified-delegation fix (71d67d12) solved this by delegating the
 * whole LOOP to the session host; unified delegation (R-UD1) removed
 * whole-loop delegation, which silently regressed this into the
 * two-loops-per-thread behavior. Under R-UD1 the correct primitive is to
 * route the WAKEUP, not the loop: ship the notification payload to the
 * session host over the relay (kind "notify_wakeup"); that host enqueues
 * into its own dispatch spool and wakes the thread beside its session.
 *
 * Routing, first match wins:
 *   0. the thread's external message turn may be running on a live REMOTE route
 *      host (R-ET74) → relay the wakeup there. This reads the starting host's own
 *      send record (`external_wake_sends`, host-local and unsynced: `sending`,
 *      `accepted` or `uncertain`), not the synced `turns` row, which the route host
 *      writes only once its turn has started and which may not have replicated yet.
 *   1. a task of the thread is running, claimed by a live REMOTE host → relay the
 *      wakeup there (#1094): a scheduled run's loop is on its claim host even while
 *      the thread's client session is on another host. Claimed here → enqueue locally.
 *   2. live session on a REMOTE host → relay the wakeup there.
 *   3. a session on THIS host → enqueue locally.
 *   4. the thread's loop host — the site that recorded its latest turn — is
 *      a live REMOTE host → relay the wakeup there (#818). Web and platform
 *      threads have no client session, so without this step a notify run on
 *      another host enqueued locally and that host's dispatcher started a
 *      second loop beside the live one. A loop records every turn under its
 *      own site id, including turns whose inference relayed elsewhere.
 *   5. otherwise → enqueue locally + emit notify:enqueued.
 *
 * On the receiving host the enqueue makes `hasPending` true, so a live loop
 * yields at its next tool boundary and the re-batched run injects the
 * notification: one loop, one reply.
 *
 * The receiving host enqueues UNCONDITIONALLY — it does not re-run this
 * router — so routing state churning mid-flight cannot ping-pong the wakeup
 * between hosts. A relay row whose target host goes stale before delivery is
 * pulled back and delivered locally by {@link rerouteStrandedNotifyWakeups}.
 */
export interface WakeupRoutingResult {
	delivery: "local" | "relayed";
	/** Set when delivery === "relayed". */
	targetSiteId?: string;
	targetHostName?: string;
}

/**
 * Relay payload for kind "notify_wakeup". It carries either a notification's
 * `payload`, or the `message_id` of a user message already stored in the thread,
 * which the receiver queues for its background aux (#970).
 */
export interface NotifyWakeupPayload {
	thread_id: string;
	payload?: Record<string, unknown>;
	/** A stored user message to wake a background aux for (#970). */
	message_id?: string;
	/** Stable producer-minted ID; absent when the sender carried no identity. */
	notification_id?: string;
	/** Sender-derived key, retained through the local dispatch fence. */
	idempotency_key?: string;
}

/**
 * How long a message wake waits for an offline aux owner before the expiry sweep
 * drops it. The message itself stays in the thread regardless.
 */
const AUX_MESSAGE_WAKE_TTL_MS = 30 * 24 * 60 * 60_000;

export function routeNotificationWakeup(
	db: Database,
	eventBus: TypedEventEmitter,
	localSiteId: string,
	threadId: string,
	payload: Record<string, unknown>,
	topologyRole?: TopologyRole,
): WakeupRoutingResult {
	const target = resolveWakeupHost(db, threadId, localSiteId);

	if (target) {
		// A sender without an identity stays unkeyed: each delivery gets a fresh
		// dispatch ID and duplicates are accepted.
		const notificationId =
			typeof payload.notification_id === "string" && payload.notification_id.length > 0
				? payload.notification_id
				: undefined;
		const idempotencyKey = notificationId ? `notify:${notificationId}` : undefined;
		const wire: NotifyWakeupPayload = {
			thread_id: threadId,
			payload,
			notification_id: notificationId,
			idempotency_key: idempotencyKey,
		};
		routeRelayRequest(db, {
			targetSiteId: target.site_id,
			sourceSiteId: localSiteId,
			kind: "notify_wakeup",
			payload: JSON.stringify(wire),
			timeoutMs: RPC_REQUEST_TTL_MS,
			// Verbatim key when the sender carried an identity (notify:<id>);
			// an unkeyed sender gets the minted row id.
			idempotencyKey,
			topologyRole,
		});
		return {
			delivery: "relayed",
			targetSiteId: target.site_id,
			targetHostName: target.host_name,
		};
	}

	enqueueNotification(db, threadId, payload);
	eventBus.emit("notify:enqueued", { thread_id: threadId });
	return { delivery: "local" };
}

/**
 * Send a notification claimed for a background aux on to the host that owns the
 * errand (#967), and acknowledge the claim in the same transaction: a crash between
 * the two could deliver it twice. False when that host is not up or cannot be
 * reached, or the payload is unreadable; the caller then keeps the notification here.
 *
 * The key is derived from the claimed entry, so repeating a forward adds nothing. It
 * has its own prefix because the entry's key may already be taken on this host: by
 * the relay row that brought the notification here, and by the local row being
 * claimed, which would swallow it if {@link rerouteStrandedNotifyWakeups} returned it.
 */
export function forwardNotificationToAuxOwner(
	db: Database,
	localSiteId: string,
	ownerSiteId: string,
	entry: DispatchEntry,
	topologyRole?: TopologyRole,
): boolean {
	if (!entry.event_payload || !liveHost(db, ownerSiteId, CLIENT_SESSION_HOST_STALE_MS))
		return false;
	let payload: Record<string, unknown>;
	try {
		payload = JSON.parse(entry.event_payload) as Record<string, unknown>;
	} catch {
		return false;
	}
	const idempotencyKey = `aux-owner:${entry.message_id}`;
	const wire: NotifyWakeupPayload = {
		thread_id: entry.thread_id,
		payload,
		idempotency_key: idempotencyKey,
	};
	const routed = withTx(db, () => {
		const result = routeRelayRequest(db, {
			targetSiteId: ownerSiteId,
			sourceSiteId: localSiteId,
			kind: "notify_wakeup",
			payload: JSON.stringify(wire),
			timeoutMs: RPC_REQUEST_TTL_MS,
			idempotencyKey,
			topologyRole,
		});
		if (result.path !== "error") acknowledgeBatch(db, [entry]);
		return result;
	});
	if (routed.path === "error") return false;
	// An insert inside a transaction does not announce itself.
	if (routed.inserted) emitDurableWorkWritten([{ id: routed.id, target_site_id: ownerSiteId }]);
	return true;
}

/**
 * Wake the host that owns a background aux for a user message stored on this host
 * (#970), and acknowledge the claim in the same transaction. Only the message's id
 * travels: the owner queues it once the row has replicated there, so the text is
 * stored once and keeps its sender. The wake is queued also when the owner is
 * offline, and transfers when it is back. Returns whether the owner is up now, or
 * false when no wake could be queued; the caller then keeps the message here.
 */
export function forwardMessageToAuxOwner(
	db: Database,
	localSiteId: string,
	ownerSiteId: string,
	entry: DispatchEntry,
	topologyRole?: TopologyRole,
): "online" | "offline" | false {
	const online = liveHost(db, ownerSiteId, CLIENT_SESSION_HOST_STALE_MS) !== null;
	const idempotencyKey = `aux-message:${entry.message_id}`;
	const wire: NotifyWakeupPayload = {
		thread_id: entry.thread_id,
		message_id: entry.message_id,
		idempotency_key: idempotencyKey,
	};
	const routed = withTx(db, () => {
		const result = routeRelayRequest(db, {
			targetSiteId: ownerSiteId,
			sourceSiteId: localSiteId,
			kind: "notify_wakeup",
			payload: JSON.stringify(wire),
			timeoutMs: AUX_MESSAGE_WAKE_TTL_MS,
			idempotencyKey,
			topologyRole,
		});
		if (result.path !== "error") acknowledgeBatch(db, [entry]);
		return result;
	});
	if (routed.path === "error") return false;
	if (routed.inserted) emitDurableWorkWritten([{ id: routed.id, target_site_id: ownerSiteId }]);
	return online ? "online" : "offline";
}

/** The remote host a wakeup must go to, or null to enqueue locally. */
function resolveWakeupHost(
	db: Database,
	threadId: string,
	localSiteId: string,
): EligibleHost | null {
	// Rule 0 (R-ET74): a message for a thread whose external message turn may be running
	// on its route host reaches that host first. Without such a record this is one read
	// on a partial index and every later rule gives today's answer.
	const routeSite = findRunningExternalMessageTurnHost(db, threadId);
	if (routeSite && routeSite !== localSiteId) {
		const routeHost = liveHost(db, routeSite, CLIENT_SESSION_HOST_STALE_MS);
		if (routeHost) return routeHost;
	}
	// #1094: a scheduled run of the thread is live on the host that claimed its task. Its
	// loop runs there whatever host holds the client session, so a session host that
	// enqueued the wakeup would start a second loop beside it. A claim host that is not
	// live falls through to the rules below, so the thread still resumes without it.
	const runClaim = findRunningTaskClaimForThread(db, threadId);
	if (runClaim) {
		if (runClaim.claimed_by === localSiteId) return null;
		const runHost = liveHost(db, runClaim.claimed_by, CLIENT_SESSION_HOST_STALE_MS);
		if (runHost) return runHost;
	}
	const sessionHost = resolveClientSessionHost(db, threadId, localSiteId);
	if (sessionHost) return sessionHost;
	const sessionSites = listClientSessionSiteIdsByThreadId(db, threadId);
	if (sessionSites.some((s) => s.site_id === localSiteId)) return null;
	// A session host the hub reports connected keeps its wakeups while its
	// heartbeat is behind in the changelog (#1042).
	for (const { site_id } of sessionSites) {
		const host = liveHost(db, site_id, CLIENT_SESSION_HOST_STALE_MS);
		if (host) return host;
	}
	const loopSite = findLatestTurnHostForThread(db, threadId);
	if (!loopSite || loopSite === localSiteId) return null;
	return liveHost(db, loopSite, CLIENT_SESSION_HOST_STALE_MS);
}

/**
 * The host row when it can be reached: its heartbeat is within `staleMs`, or the
 * hub reports it connected while its heartbeat is behind in the changelog
 * (#1042). Null for a host that is neither, which is really offline.
 */
function liveHost(
	db: Database,
	siteId: string,
	staleMs: number,
	nowMs = Date.now(),
): EligibleHost | null {
	const host = findHostRoutingRowById(db, siteId);
	if (!host || !isHostReachable(db, siteId, nowMs, staleMs)) return null;
	return host;
}

/**
 * Pull back `notify_wakeup` relay rows this host never handed off whose
 * target host is no longer reachable, and deliver them locally (#818).
 * Without this a wakeup routed to a loop host that then died would never run
 * anywhere.
 *
 * Rows the terminal expiry sweep already dead-lettered are recovered too. That
 * sweep runs on the sync transport's own timer, and a wakeup's TTL
 * ({@link RPC_REQUEST_TTL_MS}) equals the staleness window, so a wakeup routed
 * just before its host died typically expires before the host reads as stale.
 * A host that was live at routing time is stale no later than `staleMs` after
 * the row expires, so expiry dead letters stay eligible for `2 * staleMs`
 * after they were written; older ones are left alone.
 *
 * {@link takeUndeliveredDurableWork} makes the pull exclusive with a racing
 * transfer ack, the expiry sweep, and a second scan; a transfer the dead host
 * already accepted was durably enqueued there and runs when it returns.
 * Returns the number of wakeups delivered locally.
 */
export function rerouteStrandedNotifyWakeups(
	db: Database,
	eventBus: TypedEventEmitter,
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	nowMs = Date.now(),
): number {
	let delivered = 0;
	// On the hub this republishes connected peers before they are read, so a
	// freeze that held back the refresh timer cannot unlist a connected peer
	// here (#1042).
	eventBus.emit("connected_peers:refresh", {});
	const expiredSince = new Date(nowMs - 2 * staleMs).toISOString();
	const rows = listUndeliveredPeerDurableWorkByKind(db, "notify_wakeup", localSiteId, expiredSince);
	for (const row of rows) {
		if (liveHost(db, row.target_site_id, staleMs, nowMs)) continue;
		let wire: NotifyWakeupPayload;
		try {
			wire = JSON.parse(row.payload) as NotifyWakeupPayload;
		} catch {
			continue;
		}
		// An external wake runs only on its route's host, never here, whatever else it
		// carries. Its outcome comes from the sender's ledger: a queued wake is pulled
		// back as known not accepted, a sent one as uncertain. A wake without a ledger
		// entry is left alone.
		if (isExternalNotifyWakeup(wire)) {
			withdrawExternalWake(
				db,
				row.id,
				"rerouted: target host stale",
				new Date(nowMs).toISOString(),
			);
			continue;
		}
		// A message wake belongs to the aux's owner alone; it waits there (#970).
		if (typeof wire.thread_id !== "string" || !wire.payload || wire.message_id) continue;
		const now = new Date(nowMs).toISOString();
		if (!takeUndeliveredDurableWork(db, row.id, "rerouted: target host stale", now)) continue;
		deliverNotificationWakeup(db, eventBus, {
			...wire,
			idempotency_key: wire.idempotency_key ?? row.idempotency_key,
		});
		delivered++;
	}
	return delivered;
}

/**
 * Receiving-side delivery for a relayed "notify_wakeup": enqueue into THIS
 * host's dispatch spool and wake the thread. Unconditional by design — see
 * routeNotificationWakeup's no-ping-pong contract. A message wake queues the
 * stored message by its id, which the dispatch fence keeps to one run (#970).
 */
export function deliverNotificationWakeup(
	db: Database,
	eventBus: TypedEventEmitter,
	wire: NotifyWakeupPayload,
): void {
	if (wire.message_id) enqueueMessage(db, wire.message_id, wire.thread_id);
	else if (wire.payload)
		enqueueNotification(db, wire.thread_id, wire.payload, wire.idempotency_key);
	else return;
	eventBus.emit("notify:enqueued", { thread_id: wire.thread_id });
}

/**
 * Piece 13 (R-ET74, R-ET157): the notifications an external turn held on this host are
 * released when its link settles. Each is routed again as a fresh notification would be:
 * when the thread's session (rule 1) or loop host (rule 3) is a live remote host, the held
 * row is consumed and its payload relayed there in one transaction, so it runs in exactly
 * one place; otherwise it stays here as ordinary pending work and the thread is woken.
 * The relay key is derived from the held row (`released:<row id>`), so a repeated release
 * adds nothing here or on the receiver, which queues under that same key. It is its own
 * prefix because the original `notify:<id>` key may already be taken by the relay row that
 * first brought the notification. Returns how many were relayed.
 */
export function rerouteReleasedNotifications(
	db: Database,
	eventBus: TypedEventEmitter,
	localSiteId: string,
	wakeId: string,
	topologyRole?: TopologyRole,
): number {
	const localThreads = new Set<string>();
	let relayed = 0;
	for (const row of listReleasedHeldNotifications(db, wakeId)) {
		if (!row.thread_id) continue;
		const threadId = row.thread_id;
		const target = resolveWakeupHost(db, threadId, localSiteId);
		let payload: Record<string, unknown> | null = null;
		try {
			const parsed = JSON.parse(row.payload) as { event_payload?: string | null };
			payload = parsed.event_payload
				? (JSON.parse(parsed.event_payload) as Record<string, unknown>)
				: null;
		} catch {
			payload = null;
		}
		if (!target || !payload) {
			localThreads.add(threadId);
			continue;
		}
		const idempotencyKey = `released:${row.id}`;
		const wire: NotifyWakeupPayload = {
			thread_id: threadId,
			payload,
			idempotency_key: row.idempotency_key,
		};
		let routed: { id: string; inserted: boolean } | null = null;
		try {
			routed = withTx(db, () => {
				const taken = db.run(
					`UPDATE durable_work SET claim_state = 'consumed', consumed_at = ?, claim_token = NULL, claimed_at = NULL
					 WHERE id = ? AND claim_state = 'pending'`,
					[new Date().toISOString(), row.id],
				).changes;
				if (taken !== 1) return null;
				const result = routeRelayRequest(db, {
					targetSiteId: target.site_id,
					sourceSiteId: localSiteId,
					kind: "notify_wakeup",
					payload: JSON.stringify(wire),
					timeoutMs: RPC_REQUEST_TTL_MS,
					idempotencyKey,
					topologyRole,
				});
				// Rolls the consume back: the row stays here and runs locally.
				if (result.path === "error") throw new Error(result.reason);
				return result;
			});
		} catch {
			localThreads.add(threadId);
			continue;
		}
		if (!routed) continue;
		relayed++;
		// An insert inside a transaction does not announce itself.
		if (routed.inserted)
			emitDurableWorkWritten([{ id: routed.id, target_site_id: target.site_id }]);
	}
	for (const threadId of localThreads) eventBus.emit("notify:enqueued", { thread_id: threadId });
	return relayed;
}

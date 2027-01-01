import type { Database } from "bun:sqlite";
import {
	CLIENT_SESSION_HOST_STALE_MS,
	findHostRoutingRowById,
	findThreadWorkspaceBinding,
	hostReachability,
	isHostFresh,
	listLiveWorkspaceSessionAdvertisements,
	listRemoteWorkspaceSessionsForThreads,
	listSatelliteSessionsForThreads,
	listSatelliteSessionsForUser,
	type ThreadSatelliteSession,
} from "@bound/core";
import { isClientToolInterface } from "@bound/shared";
import type { EligibleHost } from "./relay-router";
import { resolveSatelliteUserIds } from "./satellite-principal";

/**
 * True when the thread has at least one live (non-deleted) client session on
 * ANY reachable host (fresh heartbeat, or listed by the hub, #1045) — i.e. the
 * thread's client tools can run *somewhere* in the cluster right now.
 *
 * This is the host-agnostic liveness predicate that {@link
 * getClientSessionDelegationTarget} and {@link hasLocalClientSession} answer
 * partial, routing-specific slices of. Used by the notify/introspect warning
 * (issue #96): a session-less or only-stale-session boundless thread cannot
 * run its client tools until it reconnects.
 */
export function isClientSessionLive(
	db: Database,
	threadId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
): boolean {
	const rows = db
		.query("SELECT site_id FROM client_sessions WHERE thread_id = ? AND deleted = 0")
		.all(threadId) as Array<{ site_id: string }>;
	if (rows.length === 0) return false;

	const reachable = hostReachability(db, Date.now(), staleMs);
	const seen = new Set<string>();
	for (const { site_id } of rows) {
		if (seen.has(site_id)) continue;
		seen.add(site_id);
		const host = db
			.query("SELECT modified_at, online_at FROM hosts WHERE site_id = ? AND deleted = 0")
			.get(site_id) as { modified_at: string | null; online_at: string | null } | null;
		if (host && reachable({ site_id, ...host })) return true;
	}
	return false;
}

/** A client (WS) session row joined to its holding host and live-ness verdict. */
export interface ClientSessionInfo {
	threadId: string;
	siteId: string;
	hostName: string;
	threadInterface: string | null;
	live: boolean;
}

/**
 * Returns one entry per distinct (thread_id, site_id) client session, joined to
 * its holding host and tagged with a `live` verdict (heartbeat fresh within the
 * staleness window, or host listed by the hub). Soft-deleted sessions are excluded. Powers the
 * `clusterinfo` tool's client-session surface (issue #96), letting the agent see
 * which threads have a live boundless session before notify/introspect.
 */
export function getClientSessions(
	db: Database,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	nowMs = Date.now(),
): ClientSessionInfo[] {
	const rows = db
		.query(
			`SELECT cs.thread_id, cs.site_id, h.host_name, h.modified_at, h.online_at, t.interface
			 FROM client_sessions cs
			 LEFT JOIN hosts h ON h.site_id = cs.site_id AND h.deleted = 0
			 LEFT JOIN threads t ON t.id = cs.thread_id AND t.deleted = 0
			 WHERE cs.deleted = 0`,
		)
		.all() as Array<{
		thread_id: string;
		site_id: string;
		host_name: string | null;
		modified_at: string | null;
		online_at: string | null;
		interface: string | null;
	}>;

	const reachable = hostReachability(db, nowMs, staleMs);
	const seen = new Set<string>();
	const out: ClientSessionInfo[] = [];
	for (const r of rows) {
		const dedupKey = `${r.thread_id}::${r.site_id}`;
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		const live = r.host_name !== null && reachable(r);
		out.push({
			threadId: r.thread_id,
			siteId: r.site_id,
			hostName: r.host_name ?? r.site_id,
			threadInterface: r.interface,
			live,
		});
	}
	return out;
}

/**
 * Shared non-fatal advisory for notify/introspect (issue #96).
 *
 * When the target thread is a client-tool surface (boundless) but has no live
 * client session anywhere, the wakeup still enqueues correctly and is delivered
 * when the client reconnects — but the woken loop cannot run client tools
 * (`boundless_*`) in the meantime. Returns a warning string to append to the
 * (non-fatal) tool result, or null when no warning applies: the target is not a
 * client-tool interface, or a live session already exists.
 *
 * Deliberately non-fatal: the enqueue is correct on its own terms (the message
 * is queued, not lost), and plenty of notifies to boundless threads are purely
 * informational and never touch client tools. The warning catches attention; it
 * does not gate the write.
 */
export function clientSessionWakeupWarning(
	db: Database,
	threadId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
): string | null {
	const thread = db
		.query("SELECT interface FROM threads WHERE id = ? AND deleted = 0")
		.get(threadId) as { interface: string | null } | null;
	if (!thread || !isClientToolInterface(thread.interface)) return null;
	if (isClientSessionLive(db, threadId, staleMs)) return null;
	return (
		"⚠ Target thread has no live boundless session — the message was enqueued and will be " +
		"processed when the client reconnects, but the woken loop cannot run client tools (boundless_*) " +
		"until then."
	);
}

/**
 * Resolve the live REMOTE host that holds the thread's WS (boundless/client)
 * session, for cross-host client-tool relay (R-UD5/R-UD8/R-UD12).
 *
 * Returns an {@link EligibleHost}-shaped value for the remote host holding a
 * live session for `threadId`, or `null` when:
 *   - the session is LOCAL (`site_id === localSiteId`) — the caller runs the
 *     tool itself via its own WS connection, no relay needed;
 *   - there is NO client session for the thread at all;
 *   - every session-holding host is offline (heartbeat older than `staleMs` and
 *     not listed by the hub);
 *   - this host holds a session too and no remote session host has a fresh
 *     heartbeat: a hub listing alone never takes a thread from a local session.
 *
 * This is the relay-routing analogue of {@link isClientSessionLive}: that
 * predicate answers "can the thread's client tools run *somewhere*?"; this
 * resolver answers "which live *remote* host should I relay the call to?".
 * site_ids are deduped and freshness uses `hosts.modified_at` (kept fresh by
 * heartbeat) falling back to `online_at`, mirroring relay-router's window. When
 * multiple live remote hosts hold a session, the freshest (most recently
 * heartbeated) wins.
 */
export function resolveClientSessionHost(
	db: Database,
	threadId: string,
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
): EligibleHost | null {
	const rows = db
		.query("SELECT site_id FROM client_sessions WHERE thread_id = ? AND deleted = 0")
		.all(threadId) as Array<{ site_id: string }>;
	if (rows.length === 0) return resolveWorkspaceSessionHost(db, threadId, localSiteId, staleMs);
	let hasLocalSession = false;

	const reachable = hostReachability(db, Date.now(), staleMs);
	const seen = new Set<string>();
	let best: EligibleHost | null = null;
	let bestTs = Number.NEGATIVE_INFINITY;
	for (const { site_id } of rows) {
		// A local session is never a relay target — the caller runs the tool
		// itself through its own connection.
		if (site_id === localSiteId) {
			hasLocalSession = true;
			continue;
		}
		if (seen.has(site_id)) continue;
		seen.add(site_id);

		const host = db
			.query(
				`SELECT site_id, host_name, sync_url, online_at, modified_at
				 FROM hosts WHERE site_id = ? AND deleted = 0`,
			)
			.get(site_id) as {
			site_id: string;
			host_name: string;
			sync_url: string | null;
			online_at: string | null;
			modified_at: string | null;
		} | null;
		if (!host) continue;

		if (!reachable(host)) continue; // Offline: stale heartbeat and not hub-listed.
		// Freshest heartbeat wins; a hub-listed host with a late heartbeat ranks
		// below any fresh one.
		const tsRaw = host.modified_at ?? host.online_at;
		const ts = tsRaw ? new Date(tsRaw).getTime() : Number.MIN_SAFE_INTEGER;

		if (ts > bestTs) {
			bestTs = ts;
			best = {
				site_id: host.site_id,
				host_name: host.host_name,
				sync_url: host.sync_url,
				online_at: host.online_at,
				modified_at: host.modified_at,
			};
		}
	}
	// A hub-listed host with a late heartbeat must not take the thread from a
	// session on this host (#1042, #1045). `best` is fresh if any remote host is.
	if (hasLocalSession) return best && isHostFresh(best, Date.now(), staleMs) ? best : null;
	if (best) return best;
	// Every session row points at a stale/offline remote host (#421): a dead
	// interactive session must not shadow a live workspace serving the thread.
	return resolveWorkspaceSessionHost(db, threadId, localSiteId, staleMs);
}

/**
 * Relay target for a workspace-bound thread (#342) that has no per-thread
 * `client_sessions` row yet: the freshest live remote host advertising the
 * bound workspace. The serving host attaches the thread when the call (or the
 * synced binding) arrives, so the first turn of a cross-host task can already
 * run `boundless_*` tools.
 */
function resolveWorkspaceSessionHost(
	db: Database,
	threadId: string,
	localSiteId: string,
	staleMs: number,
): EligibleHost | null {
	const [ad] = listRemoteWorkspaceSessionsForThreads(db, [threadId], localSiteId, staleMs);
	return ad ? findHostRoutingRowById(db, ad.siteId) : null;
}

/**
 * The thread's workspace binding (#342) as its `name` / `name@host` wire form,
 * or undefined when unbound. Rides on relayed `client_tool` payloads so the
 * workspace host can attach the thread before the binding row syncs (#421).
 */
export function findThreadWorkspaceRefString(db: Database, threadId: string): string | undefined {
	const ref = findThreadWorkspaceBinding(db, threadId);
	if (!ref) return undefined;
	return ref.host ? `${ref.name}@${ref.host}` : ref.name;
}

/** Where a `target`-qualified client tool call runs (#547). */
export type SatelliteSessionLocation =
	| { kind: "local"; connectionId?: string }
	| { kind: "remote"; host: EligibleHost }
	| { kind: "missing"; error: string };

/**
 * Every satellite reachable from `threadIds` (the thread and, for an aux
 * thread, its parent). A `target` names a satellite, not a thread binding
 * (#673), so the roster covers satellite sessions bound to any thread owned
 * by the user the thread acts for (`resolveSatelliteUserIds`: its owner, or
 * a connector thread's batch sender, #1110), and every live workspace
 * advertisement for that user. Another user's sessions never appear (#805).
 * When one ref has several sessions, a live session bound to `threadIds`
 * wins, then the freshest live one. One entry per ref, in code-unit ref order.
 */
export function listThreadSatellites(
	db: Database,
	threadIds: string[],
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	nowMs = Date.now(),
): ThreadSatelliteSession[] {
	const byRef = new Map<string, ThreadSatelliteSession>();
	const consider = (session: ThreadSatelliteSession): void => {
		// This host is running the query, so its own sessions are live
		// whatever its last synced heartbeat says.
		const entry = session.siteId === localSiteId ? { ...session, live: true } : session;
		const existing = byRef.get(entry.ref);
		if (!existing || (!existing.live && entry.live)) byRef.set(entry.ref, entry);
	};
	// The thread's own bindings first, so they win a tie on liveness.
	for (const session of listSatelliteSessionsForThreads(db, threadIds, staleMs, nowMs)) {
		consider(session);
	}
	const userIds = resolveSatelliteUserIds(db, threadIds);
	for (const userId of userIds) {
		for (const session of listSatelliteSessionsForUser(db, userId, staleMs, nowMs)) {
			consider(session);
		}
	}
	// Bound workspaces serve their threads whoever advertised them; an unbound
	// headless workspace is reachable only by the user it runs for (#805).
	const ads = [
		...listRemoteWorkspaceSessionsForThreads(db, threadIds, localSiteId, staleMs, nowMs),
		...listLiveWorkspaceSessionAdvertisements(db, localSiteId, staleMs, nowMs).filter(
			(ad) => ad.userId !== undefined && userIds.has(ad.userId),
		),
	];
	for (const ad of ads) {
		const ref = `${ad.name}@${ad.hostName}`;
		if (byRef.get(ref)?.live) continue;
		byRef.set(ref, {
			ref,
			// An advertisement belongs to no thread: a local one is reached
			// through its own connection (#805).
			threadId: "",
			siteId: ad.siteId,
			connectionId: ad.connectionId ?? "",
			hostName: ad.hostName,
			meta: ad.meta ?? {},
			live: true,
			heartbeatMs: Number.NaN,
		});
	}
	// Code-unit order, not localeCompare: the roster must render identically on
	// every host whatever its locale.
	return [...byRef.values()].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

/**
 * Resolve the session that serves satellite `ref` for a thread (#547), over
 * the cluster-wide roster (#673). The call runs ONLY there: an offline or
 * unknown ref is an error naming the live satellites, never a silent fall
 * back to another session.
 */
export function resolveSatelliteSessionHost(
	db: Database,
	threadIds: string[],
	localSiteId: string,
	ref: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
): SatelliteSessionLocation {
	const satellites = listThreadSatellites(db, threadIds, localSiteId, staleMs);
	const match = satellites.find((s) => s.ref === ref);
	if (match?.live) {
		if (match.siteId === localSiteId) {
			// Name the satellite's own live connection, read at dispatch: a loop
			// recovered after a restart holds no connection, or one that died with
			// the old process (#1060), and a session bound to another thread is
			// reached only through its own connection (#673).
			return match.connectionId
				? { kind: "local", connectionId: match.connectionId }
				: { kind: "local" };
		}
		const host = findHostRoutingRowById(db, match.siteId);
		if (host) return { kind: "remote", host };
	}
	const liveRefs = satellites.filter((s) => s.live).map((s) => s.ref);
	const roster = liveRefs.length > 0 ? liveRefs.join(", ") : "none";
	return {
		kind: "missing",
		error: match
			? `satellite ${ref} is offline (its host has not heartbeated recently); live satellites: ${roster}`
			: `unknown satellite ${ref}; live satellites: ${roster}`,
	};
}

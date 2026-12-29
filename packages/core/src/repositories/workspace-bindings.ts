import type { Database } from "bun:sqlite";
import { insertRow, softDelete, updateRow } from "../change-log";
import { listHubConnectedPeers } from "../connected-peers";
import { getAll, getOne, queryBuilder } from "../query-builder";
import {
	CLIENT_SESSION_HOST_STALE_MS,
	parseSatelliteMeta,
	type SatelliteMeta,
} from "./client-sessions";

/**
 * Workspace bindings (#342) route a thread's `boundless_*` client tools to a
 * named headless workspace session (`boundless --workspace <repo>`), so a
 * thread with no TUI attached (scheduled task, webhook, heartbeat) still gets
 * host file and shell tools.
 *
 * Bindings live in `cluster_config` (synced LWW, soft-deleting) so a binding
 * written on any host reaches the host serving the workspace:
 *   - `workspace_binding:thread:<threadId>` → workspace reference
 *   - `workspace_binding:task:<taskId>`     → workspace reference, copied onto
 *     the task's thread when the scheduler fires it
 *
 * A workspace reference is `name` (any host serving that name) or
 * `name@host` (only the workspace session on the host whose `host_name`
 * matches).
 */
const THREAD_WORKSPACE_KEY_PREFIX = "workspace_binding:thread:";
const TASK_WORKSPACE_KEY_PREFIX = "workspace_binding:task:";

/** Workspace names: letters, digits, `.`, `_`, `-`; 1-64 chars. */
const WORKSPACE_NAME_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export interface WorkspaceRef {
	name: string;
	/** Required serving host name, or null for any host. */
	host: string | null;
}

/** Parse `name` or `name@host`. Returns null for a malformed reference. */
export function parseWorkspaceRef(raw: string): WorkspaceRef | null {
	const trimmed = raw.trim();
	const at = trimmed.indexOf("@");
	const name = at === -1 ? trimmed : trimmed.slice(0, at);
	const host = at === -1 ? null : trimmed.slice(at + 1);
	if (!isValidWorkspaceName(name)) return null;
	if (host !== null && (host.length === 0 || /[\s@]/.test(host))) return null;
	return { name, host };
}

function isValidWorkspaceName(name: string): boolean {
	return WORKSPACE_NAME_REGEX.test(name);
}

/** True when a workspace session `name` on `hostName` serves `ref`. */
export function workspaceRefMatches(ref: WorkspaceRef, name: string, hostName: string): boolean {
	return ref.name === name && (ref.host === null || ref.host === hostName);
}

function upsertBinding(db: Database, key: string, value: string, siteId: string): void {
	const existing = getOne(
		db,
		queryBuilder.selectFrom("cluster_config").select("key").where("key", "=", key),
	);
	if (existing) {
		updateRow(db, "cluster_config", key, { value, deleted: 0 }, siteId);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key, value, modified_at: new Date().toISOString(), deleted: 0 },
			siteId,
		);
	}
}

function clearBinding(db: Database, key: string, siteId: string): boolean {
	const live = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (!live) return false;
	softDelete(db, "cluster_config", key, siteId);
	return true;
}

function readBinding(db: Database, key: string): WorkspaceRef | null {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("value")
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	return row ? parseWorkspaceRef(row.value) : null;
}

function formatRef(ref: WorkspaceRef): string {
	return ref.host ? `${ref.name}@${ref.host}` : ref.name;
}

/** Bind a thread to a workspace (`null` unbinds). Throws on a malformed reference. */
export function setThreadWorkspaceBinding(
	db: Database,
	threadId: string,
	ref: string | null,
	siteId: string,
): void {
	const key = `${THREAD_WORKSPACE_KEY_PREFIX}${threadId}`;
	if (ref === null) {
		clearBinding(db, key, siteId);
		return;
	}
	const parsed = parseWorkspaceRef(ref);
	if (!parsed) throw new Error(`Invalid workspace reference: ${ref}`);
	upsertBinding(db, key, formatRef(parsed), siteId);
}

export function findThreadWorkspaceBinding(db: Database, threadId: string): WorkspaceRef | null {
	return readBinding(db, `${THREAD_WORKSPACE_KEY_PREFIX}${threadId}`);
}

/** Bind a task's future thread to a workspace. Throws on a malformed reference. */
export function setTaskWorkspaceBinding(
	db: Database,
	taskId: string,
	ref: string,
	siteId: string,
): void {
	const parsed = parseWorkspaceRef(ref);
	if (!parsed) throw new Error(`Invalid workspace reference: ${ref}`);
	upsertBinding(db, `${TASK_WORKSPACE_KEY_PREFIX}${taskId}`, formatRef(parsed), siteId);
}

export function findTaskWorkspaceBinding(db: Database, taskId: string): WorkspaceRef | null {
	return readBinding(db, `${TASK_WORKSPACE_KEY_PREFIX}${taskId}`);
}

/** Clear a task's workspace binding. Returns true when one was live. */
export function clearTaskWorkspaceBinding(db: Database, taskId: string, siteId: string): boolean {
	return clearBinding(db, `${TASK_WORKSPACE_KEY_PREFIX}${taskId}`, siteId);
}

/** Render a workspace reference back to its `name` / `name@host` form. */
export function formatWorkspaceRef(ref: WorkspaceRef): string {
	return formatRef(ref);
}

/**
 * Live thread→workspace bindings whose thread still exists and is not
 * soft-deleted. A deleted (archived) thread drops out, which is what lets the
 * serving workspace release that thread's worktree.
 */
export function listLiveThreadWorkspaceBindings(
	db: Database,
): Array<{ threadId: string; ref: WorkspaceRef }> {
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value"])
			.where("key", "like", `${THREAD_WORKSPACE_KEY_PREFIX}%`)
			.where("deleted", "=", 0),
	);
	const bindings = new Map<string, WorkspaceRef>();
	for (const row of rows) {
		const ref = parseWorkspaceRef(row.value);
		if (ref) bindings.set(row.key.slice(THREAD_WORKSPACE_KEY_PREFIX.length), ref);
	}
	if (bindings.size === 0) return [];
	const live = getAll(
		db,
		queryBuilder
			.selectFrom("threads")
			.select("id")
			.where("id", "in", [...bindings.keys()])
			.where("deleted", "=", 0),
	);
	return live.flatMap(({ id }) => {
		const ref = bindings.get(id);
		return ref ? [{ threadId: id, ref }] : [];
	});
}

/**
 * Workspace session advertisements (#342). A host holding a registered
 * `boundless --workspace` connection publishes it as a synced `cluster_config`
 * row at `workspace:register` (refreshed when the session reconfigures its
 * tools) and soft-deletes it on disconnect:
 *   - `workspace_session:<siteId>:<connectionId>` → JSON
 *     `{ name, site_id, host_name, client_tools }`
 *
 * A loop host resolves a workspace-bound thread's `boundless_*` tool
 * definitions and relay target from these rows directly, so the thread's
 * first turn sees the tools without waiting for the serving host to attach
 * the thread and sync back a per-thread `client_sessions` row.
 */
const WORKSPACE_SESSION_KEY_PREFIX = "workspace_session:";

export interface WorkspaceSessionAdvertisement {
	name: string;
	siteId: string;
	hostName: string;
	/** Serialized client tool definitions (the `client_sessions.client_tools` shape). */
	clientTools: string;
	/** Satellite descriptor (#547), when the advertising host recorded one. */
	meta?: SatelliteMeta;
	/** The advertising host's connection id, from the row key (#805). */
	connectionId?: string;
	/**
	 * User the advertising host runs the workspace for (#805). Only that user's
	 * threads reach the workspace by `target` without a binding; an
	 * advertisement without one is reachable only through a binding.
	 */
	userId?: string;
}

function workspaceSessionKey(siteId: string, connectionId: string): string {
	return `${WORKSPACE_SESSION_KEY_PREFIX}${siteId}:${connectionId}`;
}

/** Publish (or refresh) a workspace session advertisement for this host. */
export function advertiseWorkspaceSession(
	db: Database,
	input: {
		siteId: string;
		connectionId: string;
		name: string;
		hostName: string;
		clientTools: string;
		meta?: SatelliteMeta;
		userId?: string;
	},
): void {
	const value = JSON.stringify({
		name: input.name,
		site_id: input.siteId,
		host_name: input.hostName,
		client_tools: input.clientTools,
		...(input.meta && Object.keys(input.meta).length > 0 ? { meta: input.meta } : {}),
		...(input.userId ? { user_id: input.userId } : {}),
	});
	const key = workspaceSessionKey(input.siteId, input.connectionId);
	const current = getOne(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("value")
			.where("key", "=", key)
			.where("deleted", "=", 0),
	);
	if (current?.value === value) return;
	upsertBinding(db, key, value, input.siteId);
}

/** Withdraw this host's advertisement for `connectionId`. Returns true when one was live. */
export function withdrawWorkspaceSession(
	db: Database,
	siteId: string,
	connectionId: string,
): boolean {
	return clearBinding(db, workspaceSessionKey(siteId, connectionId), siteId);
}

/**
 * Withdraw this host's advertisements whose connection is no longer live
 * (orphaned by an unclean restart). Returns the count withdrawn.
 */
export function reapStaleWorkspaceSessions(
	db: Database,
	siteId: string,
	liveConnectionIds: Set<string>,
): number {
	const prefix = `${WORKSPACE_SESSION_KEY_PREFIX}${siteId}:`;
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select("key")
			.where("key", "like", `${prefix}%`)
			.where("deleted", "=", 0),
	);
	let reaped = 0;
	for (const { key } of rows) {
		if (liveConnectionIds.has(key.slice(prefix.length))) continue;
		softDelete(db, "cluster_config", key, siteId);
		reaped++;
	}
	return reaped;
}

function parseAdvertisement(raw: string, key?: string): WorkspaceSessionAdvertisement | null {
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (
			typeof parsed.name !== "string" ||
			typeof parsed.site_id !== "string" ||
			typeof parsed.host_name !== "string" ||
			typeof parsed.client_tools !== "string"
		) {
			return null;
		}
		const meta =
			parsed.meta && typeof parsed.meta === "object"
				? parseSatelliteMeta(JSON.stringify(parsed.meta))
				: undefined;
		const prefix = `${WORKSPACE_SESSION_KEY_PREFIX}${parsed.site_id}:`;
		const connectionId = key?.startsWith(prefix) ? key.slice(prefix.length) : undefined;
		return {
			name: parsed.name,
			siteId: parsed.site_id,
			hostName: parsed.host_name,
			clientTools: parsed.client_tools,
			...(meta ? { meta } : {}),
			...(connectionId ? { connectionId } : {}),
			...(typeof parsed.user_id === "string" ? { userId: parsed.user_id } : {}),
		};
	} catch {
		return null;
	}
}

/**
 * Advertised workspace sessions on OTHER hosts that serve the workspace any of
 * `threadIds` is bound to, restricted to hosts whose heartbeat is fresh by the
 * client-session rule (`CLIENT_SESSION_HOST_STALE_MS`). Freshest host first.
 * Empty when none of the threads has a workspace binding.
 */
export function listRemoteWorkspaceSessionsForThreads(
	db: Database,
	threadIds: string[],
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): WorkspaceSessionAdvertisement[] {
	const refs = threadIds.flatMap((id) => {
		const ref = findThreadWorkspaceBinding(db, id);
		return ref ? [ref] : [];
	});
	return listAdvertisementsMatching(db, refs, localSiteId, false, staleMs, now);
}

/**
/**
 * Workspace sessions currently serving `ref` (#749): this host's own
 * advertisements plus those of other hosts whose heartbeat is fresh by the
 * client-session rule. Empty when no live satellite serves the workspace.
 */
export function listWorkspaceSessionsServingRef(
	db: Database,
	ref: WorkspaceRef,
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): WorkspaceSessionAdvertisement[] {
	return listAdvertisementsMatching(db, [ref], localSiteId, true, staleMs, now);
}

/**
 * Every live workspace session advertisement in the cluster (#673), bound to
 * a thread or not: this host's own plus other hosts' whose heartbeat is fresh
 * by the client-session rule. Freshest remote host after the local ones.
 */
export function listLiveWorkspaceSessionAdvertisements(
	db: Database,
	localSiteId: string,
	staleMs = CLIENT_SESSION_HOST_STALE_MS,
	now = Date.now(),
): WorkspaceSessionAdvertisement[] {
	return listAdvertisementsMatching(db, null, localSiteId, true, staleMs, now);
}

/** `refs === null` matches every advertisement. */
function listAdvertisementsMatching(
	db: Database,
	refs: WorkspaceRef[] | null,
	localSiteId: string,
	includeLocal: boolean,
	staleMs: number,
	now: number,
): WorkspaceSessionAdvertisement[] {
	if (refs !== null && refs.length === 0) return [];
	const rows = getAll(
		db,
		queryBuilder
			.selectFrom("cluster_config")
			.select(["key", "value"])
			.where("key", "like", `${WORKSPACE_SESSION_KEY_PREFIX}%`)
			.where("deleted", "=", 0),
	);
	const local: WorkspaceSessionAdvertisement[] = [];
	const candidates = rows.flatMap(({ key, value }) => {
		const ad = parseAdvertisement(value, key);
		if (!ad) return [];
		if (refs !== null && !refs.some((ref) => workspaceRefMatches(ref, ad.name, ad.hostName))) {
			return [];
		}
		if (ad.siteId === localSiteId) {
			if (includeLocal) local.push(ad);
			return [];
		}
		return [ad];
	});
	if (candidates.length === 0) return local;
	const hosts = getAll(
		db,
		queryBuilder
			.selectFrom("hosts")
			.select(["site_id", "modified_at", "online_at"])
			.where("site_id", "in", [...new Set(candidates.map((c) => c.siteId))])
			.where("deleted", "=", 0),
	);
	const cutoff = now - staleMs;
	const listed = listHubConnectedPeers(db, now, staleMs);
	const freshness = new Map<string, number>();
	for (const host of hosts) {
		const tsRaw = host.modified_at ?? host.online_at;
		const ts = tsRaw ? new Date(tsRaw).getTime() : Number.NaN;
		// A hub-listed host with a late heartbeat ranks after every fresh one (#1045).
		if (ts >= cutoff) freshness.set(host.site_id, ts);
		else if (listed.has(host.site_id)) freshness.set(host.site_id, Number.MIN_SAFE_INTEGER);
	}
	const remote = candidates
		.filter((c) => freshness.has(c.siteId))
		.sort((a, b) => (freshness.get(b.siteId) ?? 0) - (freshness.get(a.siteId) ?? 0));
	return [...local, ...remote];
}

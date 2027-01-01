/**
 * Operator memory curation (#469): the single validated write path behind
 * `/api/memory` and `boundctl memory`. Every write goes through the change-log
 * outbox (`insertRow` / `updateRow` / `softDelete`, directly or via the
 * graph-queries edge helpers) so curation replicates like any agent write.
 * Pinned-memory caps and canonical edge relations are enforced here with the
 * same rules the agent's `memory` tool applies.
 */

import type { Database } from "bun:sqlite";
import {
	CANONICAL_RELATIONS,
	countIncomingSummarizesEdges,
	countPinnedMemoryInNamespace,
	drainExternalWakeErasuresAfterCommit,
	findActiveAgentByName,
	findActiveMemoryEntryByKey,
	findMemoryWriteTarget,
	insertRow,
	isCanonicalRelation,
	listActiveAgentIdentities,
	listActiveEdgesForKey,
	listActiveMemoryByKeyPrefixInNamespace,
	listMemoryEntries,
	listSummarizesChildKeys,
	type MemoryEntryRow,
	softDelete,
	updateRow,
} from "@bound/core";
import {
	BOUND_NAMESPACE,
	DEFAULT_PINNED_COUNT_CAP,
	DEFAULT_PINNED_SIZE_CAP,
	deterministicUUID,
	type MemoryTier,
	type Result,
} from "@bound/shared";
import { cascadeDeleteEdges, removeEdges, upsertEdge } from "./graph-queries";

export const MEMORY_TIERS: readonly MemoryTier[] = ["pinned", "summary", "default", "detail"];

export function isMemoryTier(value: unknown): value is MemoryTier {
	return typeof value === "string" && (MEMORY_TIERS as readonly string[]).includes(value);
}

/**
 * Keys for system-authored memories that are exempt from the pinned-memory
 * COUNT cap (but still subject to the per-entry SIZE cap). The heartbeat
 * standing instructions are the canonical case. Issue #101.
 */
const SYSTEM_MEMORY_KEYS: ReadonlySet<string> = new Set<string>([
	"_heartbeat_instructions",
	"_consolidation_instructions",
]);

export interface PinnedMemoryLimits {
	pinnedCountCap?: number;
	pinnedSizeCap?: number;
}

/**
 * Pinned-cap gate for a write that leaves an entry holding `finalTier` with
 * `value`. Enforced on creation, modification, and promotion; never on
 * demotion, so an over-budget setup can always shrink toward compliance.
 * Returns an error message, or null when the write is allowed.
 */
export function checkPinnedCaps(
	db: Database,
	args: {
		key: string;
		value: string;
		previousTier: MemoryTier | null;
		finalTier: MemoryTier;
		agentId: string | null;
		limits?: PinnedMemoryLimits;
	},
): string | null {
	const countCap = args.limits?.pinnedCountCap ?? DEFAULT_PINNED_COUNT_CAP;
	const sizeCap = args.limits?.pinnedSizeCap ?? DEFAULT_PINNED_SIZE_CAP;
	const wasPinned = args.previousTier === "pinned";
	const willBePinned = args.finalTier === "pinned";
	const isDemotion = wasPinned && !willBePinned;
	const isSystemKey = SYSTEM_MEMORY_KEYS.has(args.key);
	const length = args.value.length;
	if (isSystemKey && length > sizeCap) {
		return `Error: memory "${args.key}" is ${length} characters, over the per-entry cap of ${sizeCap}. Rewrite it more concisely to fit.`;
	}
	if (willBePinned && !isDemotion) {
		if (!isSystemKey && length > sizeCap) {
			return `Error: pinned memory "${args.key}" is ${length} characters, over the per-entry cap of ${sizeCap}. Rewrite it more concisely to fit, or store it at a lower tier (omit tier or pass a non-pinned tier). The size cap applies only to pinned entries.`;
		}
		if (!wasPinned && !isSystemKey) {
			const current = countPinnedMemoryInNamespace(db, args.agentId, [...SYSTEM_MEMORY_KEYS]);
			if (current >= countCap) {
				return `Error: pinned-memory count cap reached (${current}/${countCap}). Pinned memory is a limited resource — consolidate, rewrite, demote (re-store an existing pinned entry at a lower tier), or forget an existing pinned entry before creating or promoting another. Demoting an existing pinned memory is always allowed, even when over the cap.`;
			}
		}
	}
	return null;
}

/** Told to a person or agent whose write names a redacted key (#914). */
export function redactedKeyMessage(key: string): string {
	return `memory key "${key}" was redacted and cannot be used again. Nothing was saved. Use a different key.`;
}

/** Deterministic row id for a key in a namespace (null = main agent). */
export function memoryEntryId(key: string, agentId: string | null): string {
	return deterministicUUID(BOUND_NAMESPACE, agentId === null ? key : `${key}\x00${agentId}`);
}

export interface CurationError {
	status: 400 | 404 | 409;
	message: string;
}

type CurationResult<T> = Result<T, CurationError>;

const fail = (status: CurationError["status"], message: string) =>
	({ ok: false, error: { status, message } }) as const;

/** Operator-facing entry shape: namespace rendered as the aux name, not its id. */
export interface CuratedMemoryEntry {
	key: string;
	value: string;
	tier: MemoryTier;
	source: string | null;
	agent: string | null;
	created_at: string;
	modified_at: string;
	last_accessed_at: string | null;
}

export interface CuratedMemoryEdge {
	source_key: string;
	target_key: string;
	relation: string;
	weight: number;
	context: string | null;
	direction: "out" | "in";
	modified_at: string;
}

function toEntry(row: MemoryEntryRow, agent: string | null): CuratedMemoryEntry {
	return {
		key: row.key,
		value: row.value,
		tier: isMemoryTier(row.tier) ? row.tier : "default",
		source: row.source,
		agent,
		created_at: row.created_at,
		modified_at: row.modified_at,
		last_accessed_at: row.last_accessed_at,
	};
}

interface Namespace {
	agentId: string | null;
	agent: string | null;
}

/** Resolve an aux-agent name to its namespace; absent/empty = main agent. */
function resolveMemoryNamespace(
	db: Database,
	agentName?: string | null,
): CurationResult<Namespace> {
	if (!agentName) return { ok: true, value: { agentId: null, agent: null } };
	const agent = findActiveAgentByName(db, agentName);
	if (!agent) return fail(404, `No active auxiliary agent named '${agentName}'.`);
	return { ok: true, value: { agentId: agent.id, agent: agent.name } };
}

function validateKey(key: unknown): string | null {
	if (typeof key !== "string" || key.trim().length === 0) return "key is required";
	if (key.includes("\x00")) return "key must not contain NUL characters";
	return null;
}

export interface MemoryListQuery {
	agent?: string | null;
	tier?: string | null;
	prefix?: string | null;
	query?: string | null;
	limit?: number;
	offset?: number;
}

export const MEMORY_LIST_MAX_LIMIT = 500;

export function listCuratedMemory(
	db: Database,
	query: MemoryListQuery,
): CurationResult<{ entries: CuratedMemoryEntry[]; total: number; limit: number; offset: number }> {
	const ns = resolveMemoryNamespace(db, query.agent);
	if (!ns.ok) return ns;
	if (query.tier && !isMemoryTier(query.tier)) {
		return fail(400, `tier must be one of ${MEMORY_TIERS.join(", ")}`);
	}
	const limit = Math.min(Math.max(1, Math.trunc(query.limit ?? 100) || 100), MEMORY_LIST_MAX_LIMIT);
	const offset = Math.max(0, Math.trunc(query.offset ?? 0) || 0);
	const { rows, total } = listMemoryEntries(db, {
		agentId: ns.value.agentId,
		tier: query.tier ?? undefined,
		prefix: query.prefix ?? undefined,
		query: query.query?.trim() || undefined,
		limit,
		offset,
	});
	return {
		ok: true,
		value: { entries: rows.map((r) => toEntry(r, ns.value.agent)), total, limit, offset },
	};
}

export function getCuratedMemory(
	db: Database,
	key: string,
	agentName?: string | null,
): CurationResult<{ entry: CuratedMemoryEntry; edges: CuratedMemoryEdge[] }> {
	const keyError = validateKey(key);
	if (keyError) return fail(400, keyError);
	const ns = resolveMemoryNamespace(db, agentName);
	if (!ns.ok) return ns;
	const row = findActiveMemoryEntryByKey(db, key, ns.value.agentId);
	if (!row) return fail(404, `Memory not found: ${key}`);
	const edges = listActiveEdgesForKey(db, key, ns.value.agentId).map((e): CuratedMemoryEdge => ({
		source_key: e.source_key,
		target_key: e.target_key,
		relation: e.relation,
		weight: e.weight ?? 1,
		context: e.context,
		direction: e.source_key === key ? "out" : "in",
		modified_at: e.modified_at,
	}));
	return { ok: true, value: { entry: toEntry(row, ns.value.agent), edges } };
}

export interface MemorySetInput {
	key: string;
	/** Required to create; omitted keeps the stored value (tier-only change). */
	value?: string;
	/** Omitted keeps the stored tier (new entries default to `default`). */
	tier?: MemoryTier;
	agent?: string | null;
	/** Provenance recorded on value writes; defaults to `operator`. */
	source?: string;
}

/** Create or update an entry (value and/or tier), restoring a tombstone. */
export function setCuratedMemory(
	db: Database,
	siteId: string,
	input: MemorySetInput,
	limits?: PinnedMemoryLimits,
): CurationResult<{ entry: CuratedMemoryEntry; created: boolean }> {
	const keyError = validateKey(input.key);
	if (keyError) return fail(400, keyError);
	if (input.tier !== undefined && !isMemoryTier(input.tier)) {
		return fail(400, `tier must be one of ${MEMORY_TIERS.join(", ")}`);
	}
	if (input.value !== undefined && (typeof input.value !== "string" || input.value.length === 0)) {
		return fail(400, "value must be a non-empty string");
	}
	if (input.value === undefined && input.tier === undefined) {
		return fail(400, "value or tier is required");
	}
	const ns = resolveMemoryNamespace(db, input.agent);
	if (!ns.ok) return ns;
	const { agentId } = ns.value;
	const key = input.key;

	const target = findMemoryWriteTarget(db, key, agentId);
	const existingAny = target.redacted ? null : target.row;
	const existing = existingAny && existingAny.deleted === 0 ? existingAny : null;
	if (!existing && input.value === undefined) {
		return fail(404, `Memory not found: ${key}`);
	}
	if (target.redacted) return fail(409, redactedKeyMessage(key));
	const previousTier: MemoryTier | null = existing
		? isMemoryTier(existing.tier)
			? existing.tier
			: "default"
		: null;
	const finalTier: MemoryTier = input.tier ?? previousTier ?? "default";
	const finalValue = input.value ?? existing?.value ?? "";
	const capError = checkPinnedCaps(db, {
		key,
		value: finalValue,
		previousTier,
		finalTier,
		agentId,
		limits,
	});
	if (capError) return fail(409, capError.replace(/^Error: /, ""));

	const now = new Date().toISOString();
	const source = input.source ?? "operator";
	if (existingAny) {
		const changes: Record<string, unknown> = { tier: finalTier, deleted: 0 };
		if (input.value !== undefined) {
			changes.value = input.value;
			changes.source = source;
		}
		updateRow(db, "semantic_memory", existingAny.id, changes, siteId);
	} else {
		insertRow(
			db,
			"semantic_memory",
			{
				id: memoryEntryId(key, agentId),
				key,
				value: finalValue,
				source,
				agent_id: agentId,
				created_at: now,
				modified_at: now,
				last_accessed_at: now,
				deleted: 0,
				tier: finalTier,
			},
			siteId,
		);
	}
	const row = findActiveMemoryEntryByKey(db, key, agentId);
	if (!row) return fail(404, `Memory not found after write: ${key}`);
	return { ok: true, value: { entry: toEntry(row, ns.value.agent), created: !existing } };
}

/**
 * Soft-delete one entry and cascade its edges. Forgetting a summary releases
 * its `detail` children back to `default` so they stay visible.
 */
function forgetRow(
	db: Database,
	siteId: string,
	row: { id: string; key: string; tier: string | null },
	agentId: string | null,
): number {
	if (row.tier === "summary") {
		for (const child of listSummarizesChildKeys(db, row.key, agentId)) {
			const childRow = findActiveMemoryEntryByKey(db, child.target_key, agentId);
			if (childRow && childRow.tier === "detail") {
				updateRow(db, "semantic_memory", childRow.id, { tier: "default" }, siteId);
			}
		}
	}
	softDelete(db, "semantic_memory", row.id, siteId);
	return cascadeDeleteEdges(db, row.key, siteId, agentId);
}

export function forgetCuratedMemory(
	db: Database,
	siteId: string,
	key: string,
	agentName?: string | null,
): CurationResult<{ deleted: number; edges_removed: number; keys: string[] }> {
	const keyError = validateKey(key);
	if (keyError) return fail(400, keyError);
	const ns = resolveMemoryNamespace(db, agentName);
	if (!ns.ok) return ns;
	const row = findActiveMemoryEntryByKey(db, key, ns.value.agentId);
	if (!row) return fail(404, `Memory not found: ${key}`);
	const edges = forgetRow(db, siteId, row, ns.value.agentId);
	// R-ET113: a queued or acknowledged external wake repeating this memory goes too.
	drainExternalWakeErasuresAfterCommit(db, siteId);
	return { ok: true, value: { deleted: 1, edges_removed: edges, keys: [key] } };
}

/** Prune every live entry whose key starts with the literal `prefix`. */
export function forgetCuratedMemoryByPrefix(
	db: Database,
	siteId: string,
	prefix: string,
	agentName?: string | null,
): CurationResult<{ deleted: number; edges_removed: number; keys: string[] }> {
	if (typeof prefix !== "string" || prefix.length === 0) return fail(400, "prefix is required");
	const ns = resolveMemoryNamespace(db, agentName);
	if (!ns.ok) return ns;
	const rows = listActiveMemoryByKeyPrefixInNamespace(db, prefix, ns.value.agentId);
	let edges = 0;
	for (const row of rows) {
		// A summary forgotten earlier in this pass may have demoted this row;
		// re-read so the summary-child release sees the current tier.
		const current = findActiveMemoryEntryByKey(db, row.key, ns.value.agentId);
		if (current) edges += forgetRow(db, siteId, current, ns.value.agentId);
	}
	drainExternalWakeErasuresAfterCommit(db, siteId);
	return {
		ok: true,
		value: { deleted: rows.length, edges_removed: edges, keys: rows.map((r) => r.key) },
	};
}

export interface MemoryEdgeInput {
	source_key: string;
	target_key: string;
	relation: string;
	weight?: number;
	context?: string;
	agent?: string | null;
}

/** Connect two live entries with a canonical relation. */
export function connectCuratedMemory(
	db: Database,
	siteId: string,
	input: MemoryEdgeInput,
): CurationResult<{ id: string }> {
	if (!input.source_key || !input.target_key || !input.relation) {
		return fail(400, "source_key, target_key, and relation are required");
	}
	if (!isCanonicalRelation(input.relation)) {
		return fail(400, `relation must be one of ${CANONICAL_RELATIONS.join(", ")}`);
	}
	const weight = input.weight ?? 1;
	if (typeof weight !== "number" || Number.isNaN(weight) || weight < 0 || weight > 10) {
		return fail(400, "weight must be a number between 0 and 10");
	}
	const ns = resolveMemoryNamespace(db, input.agent);
	if (!ns.ok) return ns;
	const { agentId } = ns.value;
	if (!findActiveMemoryEntryByKey(db, input.source_key, agentId)) {
		return fail(404, `Source memory not found: ${input.source_key}`);
	}
	const target = findActiveMemoryEntryByKey(db, input.target_key, agentId);
	if (!target) return fail(404, `Target memory not found: ${input.target_key}`);
	const id = upsertEdge(
		db,
		input.source_key,
		input.target_key,
		input.relation,
		weight,
		siteId,
		input.context || undefined,
		agentId,
	);
	if (input.relation === "summarizes" && target.tier === "default") {
		updateRow(db, "semantic_memory", target.id, { tier: "detail" }, siteId);
	}
	return { ok: true, value: { id } };
}

/** Remove edges source → target (one relation, or all when omitted). */
export function disconnectCuratedMemory(
	db: Database,
	siteId: string,
	input: Omit<MemoryEdgeInput, "relation" | "weight" | "context"> & { relation?: string },
): CurationResult<{ removed: number }> {
	if (!input.source_key || !input.target_key) {
		return fail(400, "source_key and target_key are required");
	}
	const ns = resolveMemoryNamespace(db, input.agent);
	if (!ns.ok) return ns;
	const { agentId } = ns.value;
	const relation = input.relation || undefined;
	const removed = removeEdges(db, input.source_key, input.target_key, relation, siteId, agentId);
	if (removed === 0) return fail(404, "No matching edges found");
	if (
		(relation === undefined || relation === "summarizes") &&
		countIncomingSummarizesEdges(db, input.target_key, agentId) === 0
	) {
		const target = findActiveMemoryEntryByKey(db, input.target_key, agentId);
		if (target && target.tier === "detail") {
			updateRow(db, "semantic_memory", target.id, { tier: "default" }, siteId);
		}
	}
	return { ok: true, value: { removed } };
}

/** Picker metadata: tiers, canonical relations, namespaces, pinned budget. */
export function getMemoryCurationMeta(
	db: Database,
	agentName?: string | null,
	limits?: PinnedMemoryLimits,
): CurationResult<{
	tiers: MemoryTier[];
	relations: string[];
	agents: string[];
	pinned: { count: number; count_cap: number; size_cap: number };
}> {
	const ns = resolveMemoryNamespace(db, agentName);
	if (!ns.ok) return ns;
	return {
		ok: true,
		value: {
			tiers: [...MEMORY_TIERS],
			relations: [...CANONICAL_RELATIONS],
			agents: listActiveAgentIdentities(db).map((a) => a.name),
			pinned: {
				count: countPinnedMemoryInNamespace(db, ns.value.agentId, [...SYSTEM_MEMORY_KEYS]),
				count_cap: limits?.pinnedCountCap ?? DEFAULT_PINNED_COUNT_CAP,
				size_cap: limits?.pinnedSizeCap ?? DEFAULT_PINNED_SIZE_CAP,
			},
		},
	};
}

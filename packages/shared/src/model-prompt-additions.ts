/**
 * Reusable, attachable system-prompt additions for logical models (#568).
 *
 * Two replicated `cluster_config` rows (LWW, so every host converges without a
 * schema change):
 *
 * - {@link ROUTING_MODEL_GROUPS_KEY} — operator edits to model groups. A group
 *   is a named set of logical models. Groups seeded from `models.dev` family
 *   metadata (advertised per route as `HostModelEntry.family`) exist without a
 *   stored row; a stored entry under the same id adds members, removes seeded
 *   members (`excluded`), or relabels it. An id with no seed is a custom group.
 * - {@link ROUTING_PROMPT_ADDITIONS_KEY} — named prompt additions, each carrying
 *   the groups and logical models it is attached to.
 *
 * Everything here is pure: callers pass the stored JSON and the advertised
 * family seeds, and get back deterministic (bytewise-sorted, deduplicated)
 * results so every host composes byte-identical prompt text.
 */

import { z } from "zod";
import { compareBytewise } from "./strings.js";

/** `cluster_config` key holding operator model-group edits (JSON {@link StoredModelGroups}). */
export const ROUTING_MODEL_GROUPS_KEY = "routing.model_groups";

/** `cluster_config` key holding reusable prompt additions (JSON {@link StoredPromptAdditions}). */
export const ROUTING_PROMPT_ADDITIONS_KEY = "routing.prompt_additions";

/** Upper bound on one addition's text, so a paste accident cannot flood every prompt. */
export const PROMPT_ADDITION_MAX_CHARS = 20_000;

/**
 * Group and addition ids: lowercase slug, 1–64 chars. Family names from
 * `models.dev` are slugged through {@link slugifyGroupId} to fit.
 */
export const MODEL_GROUP_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const modelGroupIdSchema = z
	.string()
	.regex(MODEL_GROUP_ID_PATTERN, "ids must be 1-64 lowercase letters, digits, '.', '_' or '-'");

const logicalModelListSchema = z.array(z.string().min(1).max(256)).max(1000);

export const storedModelGroupSchema = z
	.object({
		label: z.string().max(120).optional(),
		members: logicalModelListSchema.default([]),
		excluded: logicalModelListSchema.default([]),
	})
	.strict();

export const promptAdditionSchema = z
	.object({
		name: z.string().trim().min(1).max(120),
		text: z.string().max(PROMPT_ADDITION_MAX_CHARS),
		groups: z.array(modelGroupIdSchema).max(1000).default([]),
		models: logicalModelListSchema.default([]),
	})
	.strict();

export type StoredModelGroup = z.infer<typeof storedModelGroupSchema>;
export type StoredModelGroups = Record<string, StoredModelGroup>;
export type PromptAddition = z.infer<typeof promptAdditionSchema>;
export type StoredPromptAdditions = Record<string, PromptAddition>;

function sortedUnique(values: Iterable<string>): string[] {
	return [...new Set(values)].sort(compareBytewise);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/**
 * Parse the stored group edits. Tolerant: a malformed row reads as empty and a
 * malformed entry is dropped, so one bad replica write never blanks every prompt.
 */
export function parseStoredModelGroups(raw: string | null | undefined): StoredModelGroups {
	const out: StoredModelGroups = {};
	for (const [id, value] of Object.entries(parseJsonObject(raw))) {
		if (!MODEL_GROUP_ID_PATTERN.test(id)) continue;
		const parsed = storedModelGroupSchema.safeParse(value);
		if (!parsed.success) continue;
		out[id] = {
			...(parsed.data.label ? { label: parsed.data.label } : {}),
			members: sortedUnique(parsed.data.members),
			excluded: sortedUnique(parsed.data.excluded),
		};
	}
	return out;
}

/** Parse the stored prompt additions with the same tolerance as {@link parseStoredModelGroups}. */
export function parseStoredPromptAdditions(raw: string | null | undefined): StoredPromptAdditions {
	const out: StoredPromptAdditions = {};
	for (const [id, value] of Object.entries(parseJsonObject(raw))) {
		if (!MODEL_GROUP_ID_PATTERN.test(id)) continue;
		const parsed = promptAdditionSchema.safeParse(value);
		if (!parsed.success) continue;
		out[id] = {
			name: parsed.data.name,
			text: parsed.data.text,
			groups: sortedUnique(parsed.data.groups),
			models: sortedUnique(parsed.data.models),
		};
	}
	return out;
}

function trimTrailingDashes(s: string): string {
	let end = s.length;
	while (end > 0 && s.charCodeAt(end - 1) === 45) end--;
	return s.slice(0, end);
}

/** Slug a free-form name (a `models.dev` family, an operator label) into a group id. */
export function slugifyGroupId(name: string): string | null {
	const slug = trimTrailingDashes(
		name
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^[^a-z0-9]+/, ""),
	).slice(0, 64);
	return MODEL_GROUP_ID_PATTERN.test(slug) ? slug : null;
}

/** One advertised route's grouping facts, as read from `hosts.models`. */
export interface FamilySeedSource {
	logical_model?: string | null;
	family?: string | null;
}

/**
 * Derive seeded groups from advertised `models.dev` families. Each family
 * (`claude-opus`) seeds its own group, and the family root before the first
 * `-` (`claude`) seeds a broader group spanning every family that shares it, so
 * "all Claude models" is one attachment.
 */
export function deriveFamilyGroups(entries: Iterable<FamilySeedSource>): Map<string, string[]> {
	const acc = new Map<string, Set<string>>();
	const add = (id: string | null, logical: string) => {
		if (!id) return;
		const set = acc.get(id) ?? new Set<string>();
		set.add(logical);
		acc.set(id, set);
	};
	for (const entry of entries) {
		const logical = entry.logical_model;
		const family = entry.family;
		if (!logical || !family) continue;
		const id = slugifyGroupId(family);
		if (!id) continue;
		add(id, logical);
		const root = id.split("-")[0];
		if (root && root !== id) add(slugifyGroupId(root), logical);
	}
	const out = new Map<string, string[]>();
	for (const id of [...acc.keys()].sort(compareBytewise)) {
		out.set(id, sortedUnique(acc.get(id) ?? []));
	}
	return out;
}

export interface EffectiveModelGroup {
	id: string;
	label: string;
	/** True when `models.dev` family metadata seeds this group. */
	seeded: boolean;
	/** Effective members: (seed ∪ added) − excluded, sorted. */
	members: string[];
	seed_members: string[];
	/** Operator-added members (stored `members`). */
	added: string[];
	/** Seeded members the operator removed (stored `excluded`). */
	excluded: string[];
}

/** Merge family seeds with stored operator edits into the effective group list (sorted by id). */
export function computeEffectiveModelGroups(
	seeds: ReadonlyMap<string, readonly string[]>,
	stored: StoredModelGroups,
): EffectiveModelGroup[] {
	const ids = sortedUnique([...seeds.keys(), ...Object.keys(stored)]);
	return ids.map((id) => {
		const seed = [...(seeds.get(id) ?? [])];
		const edit = stored[id];
		const added = edit?.members ?? [];
		const excluded = edit?.excluded ?? [];
		const drop = new Set(excluded);
		return {
			id,
			label: edit?.label || id,
			seeded: seeds.has(id),
			members: sortedUnique([...seed, ...added]).filter((m) => !drop.has(m)),
			seed_members: sortedUnique(seed),
			added,
			excluded,
		};
	});
}

/** Ids of the effective groups containing `logicalModel`, sorted. */
export function groupsForModel(
	logicalModel: string,
	groups: readonly EffectiveModelGroup[],
): string[] {
	return groups.filter((g) => g.members.includes(logicalModel)).map((g) => g.id);
}

export interface ResolvedPromptAddition {
	id: string;
	name: string;
	text: string;
	/** Why it applies: `model` for a direct attachment, `group:<id>` per matching group. */
	via: string[];
}

/**
 * The prompt additions that apply to `logicalModel`: direct attachments plus
 * attachments to any group containing it. Ordered by addition id (bytewise);
 * an addition reached through several paths appears once, and empty or
 * duplicate texts are dropped so composition is stable and idempotent.
 */
export function resolvePromptAdditionsForModel(
	logicalModel: string,
	groups: readonly EffectiveModelGroup[],
	additions: StoredPromptAdditions,
): ResolvedPromptAddition[] {
	const memberOf = new Set(groupsForModel(logicalModel, groups));
	const seenText = new Set<string>();
	const out: ResolvedPromptAddition[] = [];
	for (const id of Object.keys(additions).sort(compareBytewise)) {
		const addition = additions[id];
		if (!addition) continue;
		const via: string[] = [];
		if (addition.models.includes(logicalModel)) via.push("model");
		for (const g of addition.groups) if (memberOf.has(g)) via.push(`group:${g}`);
		if (via.length === 0) continue;
		const text = addition.text.trim();
		if (!text || seenText.has(text)) continue;
		seenText.add(text);
		out.push({ id, name: addition.name, text, via });
	}
	return out;
}

/** Join resolved additions into one prompt block, or `undefined` when none apply. */
export function composePromptAdditionText(
	resolved: readonly ResolvedPromptAddition[],
): string | undefined {
	if (resolved.length === 0) return undefined;
	return resolved.map((r) => r.text).join("\n\n");
}

/**
 * Compose the per-route `system_prompt_suffix` with the attached additions:
 * route suffix first (unchanged legacy behavior), then the additions.
 */
export function composeModelSystemPromptSuffix(
	routeSuffix: string | undefined,
	additionText: string | undefined,
): string | undefined {
	const parts = [routeSuffix, additionText].filter((p): p is string => !!p && p.length > 0);
	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

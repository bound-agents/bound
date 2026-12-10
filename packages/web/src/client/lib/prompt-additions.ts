/**
 * Pure helpers for the Settings › Models prompt-additions panel (#568). Kept
 * out of the component so the attach/detach and editing rules are unit-tested.
 */
import type { ModelGroupInfo, PromptAdditionInfo } from "@bound/client";

/** Lowercase slug id for a new group or addition, or null when nothing usable remains. */
export function slugId(name: string): string | null {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.replace(/-+$/, "")
		.slice(0, 64);
	return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) ? slug : null;
}

/** An id derived from `name` that does not collide with `taken` (suffixes `-2`, `-3`, …). */
export function uniqueId(name: string, taken: Iterable<string>): string | null {
	const base = slugId(name);
	if (!base) return null;
	const used = new Set(taken);
	if (!used.has(base)) return base;
	for (let n = 2; n < 1000; n++) {
		const candidate = `${base.slice(0, 60)}-${n}`;
		if (!used.has(candidate)) return candidate;
	}
	return null;
}

/** Is `addition` attached to the group or logical model? */
export function isAttached(
	addition: PromptAdditionInfo,
	target: { group: string } | { model: string },
): boolean {
	return "group" in target
		? addition.groups.includes(target.group)
		: addition.models.includes(target.model);
}

/**
 * The additions that reach `logicalModel`, with how: directly (`model`) or
 * through each containing group. Mirrors the server's resolution order (by id).
 */
export function additionsForModel(
	logicalModel: string,
	groups: readonly ModelGroupInfo[],
	additions: readonly PromptAdditionInfo[],
): Array<{ addition: PromptAdditionInfo; via: string[] }> {
	const memberOf = new Set(groups.filter((g) => g.members.includes(logicalModel)).map((g) => g.id));
	const out: Array<{ addition: PromptAdditionInfo; via: string[] }> = [];
	for (const addition of [...additions].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		const via: string[] = [];
		if (addition.models.includes(logicalModel)) via.push("model");
		for (const g of addition.groups) if (memberOf.has(g)) via.push(`group:${g}`);
		if (via.length > 0) out.push({ addition, via });
	}
	return out;
}

/**
 * The stored edit that yields `nextMembers` for `group`: seeded groups store
 * additions beyond the seed plus removed seed members; custom groups store
 * their full member list.
 */
export function groupEditFor(
	group: Pick<ModelGroupInfo, "seeded" | "seed_members" | "label" | "id">,
	nextMembers: readonly string[],
): { label?: string; members: string[]; excluded: string[] } {
	const next = [...new Set(nextMembers)].sort();
	const label = group.label !== group.id ? group.label : undefined;
	if (!group.seeded) return { ...(label ? { label } : {}), members: next, excluded: [] };
	const seed = new Set(group.seed_members);
	const want = new Set(next);
	return {
		...(label ? { label } : {}),
		members: next.filter((m) => !seed.has(m)),
		excluded: [...seed].filter((m) => !want.has(m)).sort(),
	};
}

/** Groups first-sorted seeded-then-custom, each alphabetical by label. */
export function sortGroups(groups: readonly ModelGroupInfo[]): ModelGroupInfo[] {
	return [...groups].sort(
		(a, b) => Number(b.seeded) - Number(a.seeded) || a.label.localeCompare(b.label),
	);
}

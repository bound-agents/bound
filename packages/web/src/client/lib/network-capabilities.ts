/**
 * Capability grouping for the Network view's host cards (#466).
 *
 * Hosts can advertise dozens of models and MCP servers, so a card lists each
 * capability kind behind a count summary and groups model labels by the
 * provider prefix (`<provider>:<model>`) instead of one long run of pills.
 */

/** A capability list with at most this many entries starts expanded. */
export const CAPABILITY_EXPAND_LIMIT = 6;

export interface CapabilityGroup {
	/** Provider (or namespace) name; empty string for labels without a prefix. */
	name: string;
	/** Entries in this group with the provider prefix stripped. */
	items: string[];
}

/**
 * Group `provider:model` labels by provider. Groups sort by name (unprefixed
 * labels last); items keep their input order within a group.
 */
export function groupByProvider(labels: readonly string[]): CapabilityGroup[] {
	const groups = new Map<string, string[]>();
	for (const label of labels) {
		const sep = label.indexOf(":");
		const name = sep > 0 ? label.slice(0, sep) : "";
		const item = sep > 0 ? label.slice(sep + 1) : label;
		const list = groups.get(name);
		if (list) list.push(item);
		else groups.set(name, [item]);
	}
	return [...groups.entries()]
		.map(([name, items]) => ({ name, items }))
		.sort((a, b) => {
			if (a.name === "" || b.name === "") return a.name === "" ? 1 : -1;
			return a.name.localeCompare(b.name);
		});
}

/** Whether a capability list of `count` entries should render expanded by default. */
export function startsExpanded(count: number): boolean {
	return count <= CAPABILITY_EXPAND_LIMIT;
}

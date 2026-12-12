/** Client-side shapes and formatting for `/api/web-search` (#169). */

export type WebSearchSettingValue = "random" | false | string;

export interface WebSearchProviderRow {
	id: string;
	name: string;
	keyless: boolean;
	key: "credential" | "env" | "none";
	eligible: boolean;
	cooldown_until: string | null;
	env: string;
	credential_id: string;
}

export interface WebSearchSnapshot {
	setting: {
		status: "unset" | "ok" | "invalid";
		value: WebSearchSettingValue | null;
		modified_at: string | null;
	};
	effective: WebSearchSettingValue;
	network_blocked: boolean;
	providers: WebSearchProviderRow[];
}

/** Form choice: a provider id, `"random"`, or `"off"` for a stored `false`. */
export type WebSearchChoice =
	"random" | "off" | "exa" | "firecrawl" | "parallel" | "tinyfish" | "tavily";

export const WEB_SEARCH_CHOICES: ReadonlyArray<{ value: WebSearchChoice; label: string }> = [
	{ value: "random", label: "Random (per-thread affinity, failover)" },
	{ value: "exa", label: "Exa" },
	{ value: "firecrawl", label: "Firecrawl" },
	{ value: "parallel", label: "Parallel" },
	{ value: "tinyfish", label: "TinyFish" },
	{ value: "tavily", label: "Tavily (API key required)" },
	{ value: "off", label: "Off" },
];

export function settingToChoice(value: WebSearchSettingValue): WebSearchChoice {
	if (value === false) return "off";
	return WEB_SEARCH_CHOICES.some((c) => c.value === value) ? (value as WebSearchChoice) : "random";
}

/** One-line status for a provider row. */
export function describeProviderRow(row: WebSearchProviderRow, now = Date.now()): string {
	const parts: string[] = [];
	if (row.key === "credential") parts.push("key: credential");
	else if (row.key === "env") parts.push(`key: ${row.env}`);
	else parts.push(row.keyless ? "keyless" : "no key");
	if (!row.eligible) parts.push("unavailable");
	if (row.cooldown_until && Date.parse(row.cooldown_until) > now) {
		parts.push(`cooling down until ${new Date(row.cooldown_until).toLocaleTimeString()}`);
	}
	return parts.join(" · ");
}

/**
 * Antigravity models and quota, as the harness reports them
 * (2026-12-29-antigravity-external-turns.md R-ET27, R-ET28, R-ET29).
 *
 * Models come from the `models.availableModels` of an ACP `session/new`
 * response: one id per model and thinking level. Quota comes from
 * `agy usage --json`: groups of models sharing limits, each with a remaining
 * fraction and a reset time. A group names its models by display family
 * ("Gemini Neon", "Claude Opus 5.5"), so a model belongs to a group when its
 * name, less the thinking level, is one the group lists.
 */

export interface AgyModel {
	modelId: string;
	name: string;
	/** `name` without a trailing thinking level. */
	family: string;
	level: string | null;
}

const LEVEL = /^(.*\S)\s+\((Minimal|Low|Medium|High|XHigh|Max)\)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Models of an ACP `session/new` result (R-ET27). Malformed and repeated entries are dropped. */
export function parseAgyModels(sessionNew: unknown): AgyModel[] {
	const list =
		isRecord(sessionNew) && isRecord(sessionNew.models) ? sessionNew.models.availableModels : null;
	if (!Array.isArray(list)) return [];
	const seen = new Set<string>();
	const out: AgyModel[] = [];
	for (const entry of list) {
		if (!isRecord(entry)) continue;
		const { modelId, name } = entry;
		if (typeof modelId !== "string" || modelId === "" || seen.has(modelId)) continue;
		seen.add(modelId);
		const display = typeof name === "string" && name !== "" ? name : modelId;
		const m = LEVEL.exec(display);
		out.push({
			modelId,
			name: display,
			family: m?.[1] ?? display,
			level: m?.[2] ?? null,
		});
	}
	return out;
}

interface AgyLimit {
	id: string;
	window: string;
	/** 0 means no quota left. */
	remainingFraction: number;
	/** Epoch ms. */
	resetsAt: number;
}

interface AgyUsageGroup {
	name: string;
	/** Model families the group's limits apply to. */
	models: string[];
	limits: AgyLimit[];
}

export interface AgyUsage {
	groups: AgyUsageGroup[];
}

const GROUP_MODELS = /models within this group:\s*(.*)$/i;

/** Parses the stdout of `agy usage --json` (R-ET28). Throws when it is not a usage reading. */
export function parseAgyUsage(stdout: string): AgyUsage {
	const raw: unknown = JSON.parse(stdout);
	const data = isRecord(raw) && isRecord(raw.command) ? raw.command.data : null;
	const groups = isRecord(data) ? data.groups : null;
	if (!Array.isArray(groups)) throw new Error("agy printed no usage reading");
	const out: AgyUsageGroup[] = [];
	for (const group of groups) {
		if (!isRecord(group) || typeof group.name !== "string") continue;
		const listed =
			typeof group.description === "string" ? GROUP_MODELS.exec(group.description)?.[1] : undefined;
		const models = (listed ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s !== "");
		const limits: AgyLimit[] = [];
		for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
			if (!isRecord(bucket)) continue;
			const fraction = bucket.remaining_fraction;
			const resetsAt =
				typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
			if (
				typeof fraction !== "number" ||
				!Number.isFinite(fraction) ||
				!Number.isFinite(resetsAt)
			) {
				continue;
			}
			limits.push({
				id: typeof bucket.id === "string" ? bucket.id : "",
				window: typeof bucket.window === "string" ? bucket.window : "",
				remainingFraction: fraction,
				resetsAt,
			});
		}
		out.push({ name: group.name, models, limits });
	}
	return { groups: out };
}

/**
 * Models with a spent limit that has not reset yet, each with the time it is
 * rate limited until: the latest reset of its spent limits (R-ET29).
 */
export function exhaustedAgyModels(
	usage: AgyUsage,
	models: readonly AgyModel[],
	now: number,
): Map<string, number> {
	const out = new Map<string, number>();
	for (const group of usage.groups) {
		let until = Number.NEGATIVE_INFINITY;
		for (const limit of group.limits) {
			if (limit.remainingFraction <= 0 && limit.resetsAt > now)
				until = Math.max(until, limit.resetsAt);
		}
		if (until === Number.NEGATIVE_INFINITY) continue;
		const covered = new Set(group.models);
		for (const model of models) {
			if (!covered.has(model.family) && !covered.has(model.name)) continue;
			out.set(model.modelId, Math.max(out.get(model.modelId) ?? until, until));
		}
	}
	return out;
}

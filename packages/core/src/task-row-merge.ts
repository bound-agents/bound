/**
 * Merge rule for two copies of one `tasks` row (#1112, R-ET188, R-ET204 to R-ET206).
 *
 * Two modes, chosen by the caller for the whole cluster, never per pair:
 *
 *   legacy: today's rule (applyLWWReducer). The incoming copy's columns overwrite the
 *           stored copy unless both carry modified_at and the incoming one is not greater.
 *   keyed:  a row is two column groups. Each group is kept whole from the copy whose key
 *           for that group is greater. A copy with none of the key columns reads as
 *           epoch 0, generation 0, generation key "", both stamps its modified_at.
 *           modified_at is the largest of both inputs' modified_at and the kept stamps.
 *
 *   settings key: (settings_modified_at, image of the settings group and its key)
 *   run key:      (run_epoch, deleted, cancelled, run_gen, run_gen_key,
 *                  run_modified_at, image of the run group and its keys)
 *
 * Writers: claims and writes that end another host's lease (eviction, stale-claim expiry)
 * raise run_gen and set run_gen_key; only cancel and delete raise run_epoch (and run_gen).
 * A host ending its own claim (boot recovery, release) raises only run_modified_at, so an
 * old copy of its own cannot tie with another host's newer claim. No write moves a
 * task out of cancelled or deleted: one that tries does so without raising run_epoch and
 * loses to the cancel. Refreshes, starts and finishes raise only run_modified_at; edits
 * and thread assignment raise only settings_modified_at. A write that touches both groups
 * raises both stamps.
 *
 * Pure: no database access. Sync uses keyed mode once the cluster switches it on
 * (task-merge-switch.ts); before that, sync keeps its own modified_at rule.
 */

export type TaskRowCopy = Record<string, unknown>;

// New columns are only ever appended to these lists: the image tie-break serializes
// columns in list order, so reordering would change which copy wins a full tie.

/** Columns a user or tool sets to describe the task. */
export const TASK_SETTINGS_COLUMNS = [
	"type",
	"trigger_spec",
	"payload",
	"created_at",
	"created_by",
	"max_runs",
	"requires",
	"model_hint",
	"no_history",
	"inject_mode",
	"depends_on",
	"require_success",
	"alert_threshold",
	"event_depth",
	"no_quiescence",
	"origin_thread_id",
	"system_prompt_addition",
	"allow_fallback",
	"owner_user_id",
	"thread_id",
] as const;

/** Columns the scheduler, cancel and delete write while running the task. */
export const TASK_RUN_COLUMNS = [
	"status",
	"claimed_by",
	"claimed_at",
	"lease_id",
	"next_run_at",
	"last_run_at",
	"run_count",
	"consecutive_failures",
	"heartbeat_at",
	"result",
	"error",
	"deleted",
	// #1085 R-ET174, R-ET188: the mark of the run's external wake moves with the lease.
	"external_wake",
] as const;

export const TASK_SETTINGS_KEY_COLUMNS = ["settings_modified_at"] as const;
export const TASK_RUN_KEY_COLUMNS = [
	"run_epoch",
	"run_gen",
	"run_gen_key",
	"run_modified_at",
] as const;
/** Not merged: the primary key must match, and modified_at is derived. */
export const TASK_FIXED_COLUMNS = ["id", "modified_at"] as const;

export type SettingsKeyPart = "settings_modified_at" | "image";
export type RunKeyPart =
	"run_epoch" | "deleted" | "cancelled" | "run_gen" | "run_gen_key" | "run_modified_at" | "image";

export const SETTINGS_KEY_PARTS: readonly SettingsKeyPart[] = ["settings_modified_at", "image"];
export const RUN_KEY_PARTS: readonly RunKeyPart[] = [
	"run_epoch",
	"deleted",
	"cancelled",
	"run_gen",
	"run_gen_key",
	"run_modified_at",
	"image",
];
type TaskRowMergeMode = "legacy" | "keyed";

export interface TaskRowMergeOptions {
	mode: TaskRowMergeMode;
	/** Reduced keys are for the property test's mutants only. */
	settingsParts?: readonly SettingsKeyPart[];
	runParts?: readonly RunKeyPart[];
}

type KeyValue = string | number;

const KEY_COLUMNS: readonly string[] = [...TASK_SETTINGS_KEY_COLUMNS, ...TASK_RUN_KEY_COLUMNS];
const SETTINGS_IMAGE: readonly string[] = [...TASK_SETTINGS_COLUMNS, ...TASK_SETTINGS_KEY_COLUMNS];
const RUN_IMAGE: readonly string[] = [...TASK_RUN_COLUMNS, ...TASK_RUN_KEY_COLUMNS];

const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
/** NaN sorts with -Infinity, so every number compares the same way in both directions. */
const num = (v: unknown): number => {
	const n = typeof v === "number" ? v : v === null || v === undefined ? 0 : Number(v);
	return Number.isNaN(n) ? Number.NEGATIVE_INFINITY : n;
};
/** Keeps values JSON would conflate (NaN, Infinity, null) apart. */
const canon = (v: unknown): unknown => {
	if (typeof v === "number") return Number.isFinite(v) ? v : ["number", String(v)];
	if (typeof v === "bigint") return ["bigint", v.toString()];
	return v === undefined ? null : v;
};
/** Canonical, injective serialization of a group and its keys: the last tie-break. */
const image = (row: TaskRowCopy, columns: readonly string[]): string =>
	JSON.stringify(columns.map((c) => canon(row[c])));

const compare = (a: readonly KeyValue[], b: readonly KeyValue[]): number => {
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	}
	return 0;
};

/** A key column that holds no value: absent, or NULL in a row stored before the keys existed. */
const unset = (v: unknown): boolean => v === undefined || v === null;

/** A copy written by a host that does not yet write the key columns, or stored before them. */
export function isLegacyTaskRow(row: TaskRowCopy): boolean {
	return KEY_COLUMNS.every((c) => unset(row[c]));
}

/** Today's rule (applyLWWReducer on an existing row). */
function mergeLegacy(stored: TaskRowCopy, incoming: TaskRowCopy): TaskRowCopy {
	const s = stored.modified_at;
	const i = incoming.modified_at;
	if (s && i && (i as string) <= (s as string)) return { ...stored };
	return { ...stored, ...incoming };
}

/**
 * Checks a copy for keyed merging and reads a copy without keys as epoch 0, generation 0.
 * In group columns undefined means absent and null is a value; partial copies are refused,
 * because a missing column would otherwise be merged as null. Key columns that are all
 * absent or NULL mean no keys; a mix of set and unset keys is refused.
 */
function readKeyed(row: TaskRowCopy): TaskRowCopy {
	if (row.id === undefined) throw new Error("mergeTaskRows: copy without id");
	for (const c of [...TASK_SETTINGS_COLUMNS, ...TASK_RUN_COLUMNS])
		if (row[c] === undefined) throw new Error(`mergeTaskRows: partial copy, no ${c}`);
	const present = KEY_COLUMNS.filter((c) => !unset(row[c]));
	if (present.length === KEY_COLUMNS.length) return row;
	if (present.length > 0) throw new Error("mergeTaskRows: copy with only some key columns");
	return {
		...row,
		settings_modified_at: text(row.modified_at),
		run_epoch: 0,
		run_gen: 0,
		run_gen_key: "",
		run_modified_at: text(row.modified_at),
	};
}

function settingsKey(row: TaskRowCopy, parts: readonly SettingsKeyPart[]): KeyValue[] {
	return parts.map((p) =>
		p === "image" ? image(row, SETTINGS_IMAGE) : text(row.settings_modified_at),
	);
}

function runKey(row: TaskRowCopy, parts: readonly RunKeyPart[]): KeyValue[] {
	return parts.map((p) => {
		switch (p) {
			case "run_epoch":
			case "deleted":
			case "run_gen":
				return num(row[p]);
			case "cancelled":
				return row.status === "cancelled" ? 1 : 0;
			case "run_gen_key":
			case "run_modified_at":
				return text(row[p]);
			default:
				return image(row, RUN_IMAGE);
		}
	});
}

const maxText = (...values: unknown[]): string =>
	values.map(text).reduce((a, b) => (b > a ? b : a), "");

export function createTaskRowMerge(
	options: TaskRowMergeOptions,
): (stored: TaskRowCopy, incoming: TaskRowCopy) => TaskRowCopy {
	const settingsParts = options.settingsParts ?? SETTINGS_KEY_PARTS;
	const runParts = options.runParts ?? RUN_KEY_PARTS;
	return (stored, incoming) => {
		if (stored.id !== incoming.id) throw new Error("mergeTaskRows: copies of different rows");
		if (options.mode === "legacy") return mergeLegacy(stored, incoming);
		const s = readKeyed(stored);
		const i = readKeyed(incoming);
		const out: TaskRowCopy = { id: s.id };
		const settingsFrom =
			compare(settingsKey(i, settingsParts), settingsKey(s, settingsParts)) > 0 ? i : s;
		const runFrom = compare(runKey(i, runParts), runKey(s, runParts)) > 0 ? i : s;
		for (const c of SETTINGS_IMAGE) out[c] = settingsFrom[c];
		for (const c of RUN_IMAGE) out[c] = runFrom[c];
		out.modified_at = maxText(
			s.modified_at,
			i.modified_at,
			out.settings_modified_at,
			out.run_modified_at,
		);
		return out;
	};
}

/** Keyed mode: keeps each column group from the copy with the greater key for that group. */
export const mergeTaskRows = createTaskRowMerge({ mode: "keyed" });
/** Legacy mode: today's whole-row rule. */
export const mergeLegacyTaskRows = createTaskRowMerge({ mode: "legacy" });

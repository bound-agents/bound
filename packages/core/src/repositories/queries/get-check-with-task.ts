import type { Database } from "bun:sqlite";
import type { CheckTriggerMode } from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../../query-builder";
import { findTaskWorkspaceBinding, formatWorkspaceRef } from "../workspace-bindings";

/**
 * Cross-table reads joining `checks` to the linked event `tasks` row, mirroring
 * ./get-rss-feed-with-task.ts: the check's prompt, model hint, and
 * `no_history` flag live on the task.
 */
export interface CheckWithTaskRow {
	id: string;
	name: string;
	description: string | null;
	command: string;
	interval_seconds: number;
	timeout_seconds: number;
	trigger_mode: CheckTriggerMode;
	last_run_at: string | null;
	last_exit_code: number | null;
	last_error: string | null;
	last_fired_at: string | null;
	task_id: string | null;
	thread_id: string | null;
	created_at: string;
	modified_at: string;
	/** task.system_prompt_addition (null when no task or unset). */
	prompt: string | null;
	/** task.model_hint (null when no task or unset). */
	model_hint: string | null;
	/** 1 when the linked task has no_history = 1, else 0. */
	no_history: number;
	/** 1 when the check is operator-paused (#491). */
	paused: number;
	/** The event task's workspace binding (`name` / `name@host`), or null. */
	workspace: string | null;
}

/**
 * The shared projection. `last_output_hash` is runner-internal cursor state
 * and is not projected.
 */
function selectCheckWithTask() {
	return queryBuilder
		.selectFrom("checks as c")
		.leftJoin("tasks as t", (join) => join.onRef("t.id", "=", "c.task_id").on("t.deleted", "=", 0))
		.select((eb) => [
			"c.id",
			"c.name",
			"c.description",
			"c.command",
			"c.interval_seconds",
			"c.timeout_seconds",
			"c.trigger_mode",
			"c.last_run_at",
			"c.last_exit_code",
			"c.last_error",
			"c.last_fired_at",
			"c.task_id",
			"c.thread_id",
			"c.created_at",
			"c.modified_at",
			"c.paused",
			"t.system_prompt_addition as prompt",
			"t.model_hint as model_hint",
			eb.case().when("t.no_history", "=", 1).then(1).else(0).end().as("no_history"),
		])
		.$castTo<Omit<CheckWithTaskRow, "workspace">>();
}

/** Attach the task's workspace binding (lives in cluster_config, see workspace-bindings). */
function withWorkspace(db: Database, row: Omit<CheckWithTaskRow, "workspace">): CheckWithTaskRow {
	const ref = row.task_id ? findTaskWorkspaceBinding(db, row.task_id) : null;
	return { ...row, workspace: ref ? formatWorkspaceRef(ref) : null };
}

/** List all live checks with their linked task fields, ordered by name. */
export function listChecksWithTask(db: Database): CheckWithTaskRow[] {
	return getAll(db, selectCheckWithTask().where("c.deleted", "=", 0).orderBy("c.name", "asc")).map(
		(row) => withWorkspace(db, row),
	);
}

/** Fetch a single live check by id with its linked task fields, or null. */
export function getCheckWithTaskById(db: Database, id: string): CheckWithTaskRow | null {
	const row = getOne(db, selectCheckWithTask().where("c.id", "=", id).where("c.deleted", "=", 0));
	return row ? withWorkspace(db, row) : null;
}

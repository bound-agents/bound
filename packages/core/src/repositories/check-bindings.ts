import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
	BOUND_NAMESPACE,
	CHECK_TRIGGER_MODES,
	type CheckTriggerMode,
	DEFAULT_CHECK_INTERVAL_SECONDS,
	DEFAULT_CHECK_TIMEOUT_SECONDS,
	deterministicUUID,
	MAX_CHECK_TIMEOUT_SECONDS,
	MIN_CHECK_INTERVAL_SECONDS,
	SYSTEM_TASK_OWNER,
} from "@bound/shared";
import { insertRow, softDelete, updateRow } from "../change-log";
import { findCheckById, findCheckByName, findCheckDeletedFlagById } from "./checks";
import {
	clearTaskWorkspaceBinding,
	parseWorkspaceRef,
	setTaskWorkspaceBinding,
} from "./workspace-bindings";

/**
 * Write-side helpers for scheduled pre-check bindings. Both the HTTP API
 * (`/api/checks`) and `boundctl check` call these, so validation and the
 * three-row create (thread + event task + check row) stay identical across
 * surfaces. Every write goes through insertRow/updateRow/softDelete.
 */

const CHECK_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Commands are short probes, not scripts; keep the synced row bounded. */
const MAX_CHECK_COMMAND_CHARS = 8192;

export class CheckValidationError extends Error {}

function validateName(name: unknown): string {
	if (typeof name !== "string" || name.length === 0) {
		throw new CheckValidationError("name is required");
	}
	if (!CHECK_NAME_REGEX.test(name)) {
		throw new CheckValidationError(
			"Invalid check name. Must match /^[a-z0-9][a-z0-9_-]{0,63}$/ (lowercase, digits, underscores, dashes, 1-64 chars)",
		);
	}
	return name;
}

function validateCommand(command: unknown): string {
	if (typeof command !== "string" || command.trim().length === 0) {
		throw new CheckValidationError("command is required");
	}
	if (command.length > MAX_CHECK_COMMAND_CHARS) {
		throw new CheckValidationError(`command must be at most ${MAX_CHECK_COMMAND_CHARS} characters`);
	}
	return command;
}

function validateInterval(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_CHECK_INTERVAL_SECONDS) {
		throw new CheckValidationError(
			`interval_seconds must be an integer >= ${MIN_CHECK_INTERVAL_SECONDS}`,
		);
	}
	return value;
}

function validateTimeout(value: unknown): number {
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > MAX_CHECK_TIMEOUT_SECONDS
	) {
		throw new CheckValidationError(
			`timeout_seconds must be an integer between 1 and ${MAX_CHECK_TIMEOUT_SECONDS}`,
		);
	}
	return value;
}

function validateTriggerMode(value: unknown): CheckTriggerMode {
	if (typeof value !== "string" || !CHECK_TRIGGER_MODES.includes(value as CheckTriggerMode)) {
		throw new CheckValidationError(`trigger_mode must be one of ${CHECK_TRIGGER_MODES.join(", ")}`);
	}
	return value as CheckTriggerMode;
}

function normalizeModelHint(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Workspace targeting (#491): `name` or `name@host` of a headless
 * `boundless --workspace` session. Null/empty means "no workspace". Stored as
 * the event task's workspace binding, exactly like the task tool's
 * `workspace` param, so the scheduler binds the check's delivery thread to the
 * workspace on every firing.
 */
function normalizeWorkspace(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw new CheckValidationError("workspace must be a string");
	const trimmed = value.trim();
	if (trimmed.length === 0) return null;
	if (!parseWorkspaceRef(trimmed)) {
		throw new CheckValidationError(
			`Invalid workspace '${trimmed}' (expected 'name' or 'name@host'; names use letters, digits, '.', '_', '-')`,
		);
	}
	return trimmed;
}

function validatePaused(value: unknown): boolean {
	if (typeof value !== "boolean") throw new CheckValidationError("paused must be a boolean");
	return value;
}

export interface CreateCheckBindingInput {
	name: unknown;
	command: unknown;
	trigger_mode?: unknown;
	interval_seconds?: unknown;
	timeout_seconds?: unknown;
	description?: string | null;
	prompt?: string | null;
	model_hint?: unknown;
	no_history?: boolean;
	/** Headless workspace reference (`name` / `name@host`); absent or empty = none. */
	workspace?: unknown;
	/** Create the check already paused. */
	paused?: unknown;
}

export interface CreatedCheckBinding {
	checkId: string;
	taskId: string;
	threadId: string;
}

/**
 * Validates and creates the check consist. The check id is deterministic from
 * the name so concurrent creates on different hosts converge (LWW), and a
 * previously soft-deleted row is restored in place. Throws
 * {@link CheckValidationError} on bad input or a duplicate live name.
 */
export function createCheckBinding(
	db: Database,
	siteId: string,
	input: CreateCheckBindingInput,
): CreatedCheckBinding {
	const name = validateName(input.name);
	const command = validateCommand(input.command);
	const triggerMode =
		input.trigger_mode === undefined ? "on_nonzero" : validateTriggerMode(input.trigger_mode);
	const interval =
		input.interval_seconds === undefined
			? DEFAULT_CHECK_INTERVAL_SECONDS
			: validateInterval(input.interval_seconds);
	const timeout =
		input.timeout_seconds === undefined
			? DEFAULT_CHECK_TIMEOUT_SECONDS
			: validateTimeout(input.timeout_seconds);
	const modelHint = normalizeModelHint(input.model_hint);
	const workspace = normalizeWorkspace(input.workspace);
	const paused = input.paused === undefined ? false : validatePaused(input.paused);

	if (findCheckByName(db, name)) {
		throw new CheckValidationError(`Check '${name}' already exists`);
	}

	const now = new Date().toISOString();
	const threadId = randomUUID();
	insertRow(
		db,
		"threads",
		{
			id: threadId,
			user_id: "system",
			interface: "check",
			host_origin: siteId,
			color: 0,
			title: `Check: ${name}`,
			summary: null,
			summary_through: null,
			summary_model_id: null,
			extracted_through: null,
			model_hint: modelHint,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);

	const taskId = randomUUID();
	insertRow(
		db,
		"tasks",
		{
			id: taskId,
			type: "event",
			status: "pending",
			trigger_spec: `check:${name}`,
			payload: null,
			created_at: now,
			created_by: siteId,
			thread_id: threadId,
			origin_thread_id: null,
			owner_user_id: SYSTEM_TASK_OWNER,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: null,
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: modelHint,
			no_history: input.no_history ? 1 : 0,
			inject_mode: "results",
			depends_on: null,
			require_success: 0,
			alert_threshold: 3,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			allow_fallback: 0,
			heartbeat_at: null,
			result: null,
			error: null,
			system_prompt_addition: input.prompt || null,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);

	const checkId = deterministicUUID(BOUND_NAMESPACE, `check:${name}`);
	const row = {
		name,
		description: input.description || null,
		command,
		interval_seconds: interval,
		timeout_seconds: timeout,
		trigger_mode: triggerMode,
		// Fresh cursor: an on_change check's first run seeds without waking.
		last_output_hash: null,
		last_run_at: null,
		last_exit_code: null,
		last_error: null,
		last_fired_at: null,
		task_id: taskId,
		thread_id: threadId,
		created_at: now,
		deleted: 0,
		modified_at: now,
		paused: paused ? 1 : 0,
	};
	if (findCheckDeletedFlagById(db, checkId)) updateRow(db, "checks", checkId, row, siteId);
	else insertRow(db, "checks", { id: checkId, ...row }, siteId);
	if (workspace !== null) setTaskWorkspaceBinding(db, taskId, workspace, siteId);
	return { checkId, taskId, threadId };
}

/**
 * Partial update. Absent fields are left alone; `description: ""` and
 * `model_hint: null | ""` clear. Changing `command` or `trigger_mode` resets
 * the on_change cursor, since the old baseline describes a different probe.
 */
export interface UpdateCheckBindingInput {
	command?: unknown;
	trigger_mode?: unknown;
	interval_seconds?: unknown;
	timeout_seconds?: unknown;
	description?: string;
	prompt?: string;
	/** Present (even as null) means set/clear. */
	model_hint?: unknown;
	no_history?: unknown;
	/** Present means set; null or `""` clears the workspace binding. */
	workspace?: unknown;
	paused?: unknown;
}

export function updateCheckBinding(
	db: Database,
	siteId: string,
	id: string,
	input: UpdateCheckBindingInput,
): boolean {
	const check = findCheckById(db, id);
	if (!check) return false;

	const update: Record<string, unknown> = {};
	if (input.command !== undefined) update.command = validateCommand(input.command);
	if (input.trigger_mode !== undefined)
		update.trigger_mode = validateTriggerMode(input.trigger_mode);
	if (input.interval_seconds !== undefined) {
		update.interval_seconds = validateInterval(input.interval_seconds);
	}
	if (input.timeout_seconds !== undefined) {
		update.timeout_seconds = validateTimeout(input.timeout_seconds);
	}
	if (input.description !== undefined) update.description = input.description || null;
	if (input.no_history !== undefined && typeof input.no_history !== "boolean") {
		throw new CheckValidationError("no_history must be a boolean");
	}
	if (input.paused !== undefined) update.paused = validatePaused(input.paused) ? 1 : 0;
	const workspace = "workspace" in input ? normalizeWorkspace(input.workspace) : undefined;
	const probeChanged =
		(update.command !== undefined && update.command !== check.command) ||
		(update.trigger_mode !== undefined && update.trigger_mode !== check.trigger_mode);
	if (probeChanged) update.last_output_hash = null;

	if (input.prompt !== undefined) {
		updateRow(db, "tasks", check.task_id, { system_prompt_addition: input.prompt || null }, siteId);
	}
	if ("model_hint" in input) {
		const hint = normalizeModelHint(input.model_hint);
		updateRow(db, "tasks", check.task_id, { model_hint: hint }, siteId);
		updateRow(db, "threads", check.thread_id, { model_hint: hint }, siteId);
	}
	if (typeof input.no_history === "boolean") {
		updateRow(db, "tasks", check.task_id, { no_history: input.no_history ? 1 : 0 }, siteId);
	}
	if (workspace !== undefined) {
		if (workspace === null) clearTaskWorkspaceBinding(db, check.task_id, siteId);
		else setTaskWorkspaceBinding(db, check.task_id, workspace, siteId);
	}
	if (Object.keys(update).length > 0) updateRow(db, "checks", id, update, siteId);
	return true;
}

/**
 * Soft-deletes the check and cancels its event task through `cancelTask`, the
 * agent's cancel path (#1044), so a run in progress loses its claim and stops.
 * `cancelTask` runs `deleteBinding` in the same transaction as the cancel, so
 * both commit or neither does (#1049). False when not found.
 */
export function deleteCheckBinding(
	db: Database,
	siteId: string,
	id: string,
	cancelTask: (taskId: string, deleteBinding: () => void) => void,
): boolean {
	const check = findCheckById(db, id);
	if (!check) return false;
	cancelTask(check.task_id, () => {
		softDelete(db, "checks", id, siteId);
		clearTaskWorkspaceBinding(db, check.task_id, siteId);
	});
	return true;
}

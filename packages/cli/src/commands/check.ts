import type { Database } from "bun:sqlite";
import { cancelTask } from "@bound/agent";
import {
	createCheckBinding,
	deleteCheckBinding,
	findCheckByName,
	getCheckWithTaskById,
	listChecksWithTask,
	updateCheckBinding,
} from "@bound/core";

/**
 * `boundctl check` (#473): manage zero-LLM scheduled pre-checks. CRUD writes
 * the synced rows directly through @bound/core's check-bindings (the same
 * validation the `/api/checks` route uses). `check run` needs the sandbox, so
 * it asks the running daemon through `POST /api/checks/:id/run`.
 */

const DEFAULT_URL = "http://localhost:3001";

function parseIntFlag(flag: string, value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!/^-?\d+$/.test(value)) throw new Error(`--${flag} must be an integer`);
	return Number.parseInt(value, 10);
}

/** Parsed `boundctl check create` flags. */
export interface CheckCreateOptions {
	readonly name?: string;
	readonly command?: string;
	/** on_nonzero | on_change | on_nonempty (default on_nonzero). */
	readonly trigger?: string;
	readonly interval?: string;
	readonly timeout?: string;
	readonly description?: string;
	readonly prompt?: string;
	readonly model?: string;
	readonly noHistory?: boolean;
	/** Headless `boundless --workspace` target: `name` or `name@host`. */
	readonly workspace?: string;
	/** Create the check paused. */
	readonly paused?: boolean;
}

export function checkCreate(db: Database, siteId: string, options: CheckCreateOptions): void {
	if (!options.name) throw new Error("--name is required");
	if (!options.command) throw new Error("--command is required");
	createCheckBinding(db, siteId, {
		name: options.name,
		command: options.command,
		trigger_mode: options.trigger,
		interval_seconds: parseIntFlag("interval", options.interval),
		timeout_seconds: parseIntFlag("timeout", options.timeout),
		description: options.description || null,
		prompt: options.prompt || null,
		model_hint: options.model,
		no_history: options.noHistory === true,
		workspace: options.workspace,
		paused: options.paused === true,
	});
	const check = findCheckByName(db, options.name);
	console.log(`Check created: ${options.name}`);
	console.log(`Trigger: ${check?.trigger_mode}`);
	console.log(`Interval: ${check?.interval_seconds}s  Timeout: ${check?.timeout_seconds}s`);
	console.log(`Event key: check:${options.name}`);
	if (options.workspace) console.log(`Workspace: ${options.workspace}`);
	if (options.paused) console.log("Paused: the runner skips it until resumed.");
	if (check?.trigger_mode === "on_change") {
		console.log("The first run seeds the output cursor and wakes nothing.");
	}
}

export function checkList(db: Database): void {
	const rows = listChecksWithTask(db);
	if (rows.length === 0) {
		console.log("No checks found.");
		return;
	}
	console.log(
		"NAME              TRIGGER      EVERY   LAST RUN             EXIT  LAST FIRED           STATE",
	);
	console.log("-".repeat(100));
	for (const row of rows) {
		const name = row.name.padEnd(17);
		const trigger = row.trigger_mode.padEnd(12);
		const every = `${row.interval_seconds}s`.padEnd(7);
		const lastRun = (row.last_run_at ?? "never").slice(0, 19).padEnd(20);
		const exit = row.last_error
			? "err"
			: row.last_exit_code === null
				? "-"
				: `${row.last_exit_code}`;
		const fired = (row.last_fired_at ?? "never").slice(0, 19).padEnd(20);
		const state = row.paused === 1 ? "paused" : "active";
		console.log(`${name} ${trigger} ${every} ${lastRun} ${exit.padEnd(5)} ${fired} ${state}`);
	}
}

export function checkShow(db: Database, name: string): void {
	const found = findCheckByName(db, name);
	const check = found ? getCheckWithTaskById(db, found.id) : null;
	if (!check) throw new Error(`Check '${name}' not found.`);
	console.log(`Name:        ${check.name}`);
	console.log(`Command:     ${check.command}`);
	console.log(`Trigger:     ${check.trigger_mode}`);
	console.log(`Interval:    ${check.interval_seconds}s`);
	console.log(`Timeout:     ${check.timeout_seconds}s`);
	console.log(`Description: ${check.description ?? ""}`);
	console.log(`State:       ${check.paused === 1 ? "paused" : "active"}`);
	console.log(`Workspace:   ${check.workspace ?? "-"}`);
	console.log(`Last run:    ${check.last_run_at ?? "never"}`);
	console.log(`Last exit:   ${check.last_exit_code ?? "-"}`);
	if (check.last_error) console.log(`Last error:  ${check.last_error}`);
	console.log(`Last fired:  ${check.last_fired_at ?? "never"}`);
	console.log(`Task:        ${check.task_id}`);
	console.log(`Thread:      ${check.thread_id}`);
}

export function checkDelete(db: Database, siteId: string, name: string): void {
	const check = findCheckByName(db, name);
	const cancel = (taskId: string, deleteBinding: () => void) => {
		// Recorded in host_meta, so the daemon on this host restores it (#1049).
		cancelTask(db, taskId, siteId, { along: deleteBinding });
	};
	if (!check || !deleteCheckBinding(db, siteId, check.id, cancel)) {
		throw new Error(`Check '${name}' not found.`);
	}
	console.log(`Check '${name}' deleted.`);
}

/** Parsed `boundctl check update` flags; absent fields are left alone. */
export interface CheckUpdateOptions {
	readonly name?: string;
	readonly command?: string;
	readonly trigger?: string;
	readonly interval?: string;
	readonly timeout?: string;
	/** `""` clears the description. */
	readonly description?: string;
	readonly prompt?: string;
	/** `""` restores the system default. */
	readonly model?: string;
	readonly noHistory?: boolean;
	readonly history?: boolean;
	/** `""` clears the workspace binding. */
	readonly workspace?: string;
	readonly pause?: boolean;
	readonly resume?: boolean;
}

export function checkUpdate(db: Database, siteId: string, options: CheckUpdateOptions): void {
	if (!options.name) throw new Error("--name is required");
	if (options.noHistory && options.history) {
		throw new Error("--no-history and --history are mutually exclusive");
	}
	if (options.pause && options.resume) {
		throw new Error("--pause and --resume are mutually exclusive");
	}
	const check = findCheckByName(db, options.name);
	if (!check) throw new Error(`Check '${options.name}' not found.`);
	const interval = parseIntFlag("interval", options.interval);
	const timeout = parseIntFlag("timeout", options.timeout);
	updateCheckBinding(db, siteId, check.id, {
		...(options.command !== undefined && { command: options.command }),
		...(options.trigger !== undefined && { trigger_mode: options.trigger }),
		...(interval !== undefined && { interval_seconds: interval }),
		...(timeout !== undefined && { timeout_seconds: timeout }),
		...(options.description !== undefined && { description: options.description }),
		...(options.prompt !== undefined && { prompt: options.prompt }),
		...(options.model !== undefined && { model_hint: options.model }),
		...(options.noHistory && { no_history: true }),
		...(options.history && { no_history: false }),
		...(options.workspace !== undefined && { workspace: options.workspace }),
		...(options.pause && { paused: true }),
		...(options.resume && { paused: false }),
	});
	console.log(`Check '${options.name}' updated.`);
}

export interface CheckRunOptions {
	/** Run for real: advance the cursor and wake the task if it fires. */
	readonly fire?: boolean;
	readonly url?: string;
}

/**
 * Test-run a check on the running daemon (which owns the sandbox). The check
 * id is resolved from the local DB; the daemon reads its own replica.
 */
export async function checkRun(
	db: Database,
	name: string,
	options: CheckRunOptions,
): Promise<void> {
	const check = findCheckByName(db, name);
	if (!check) throw new Error(`Check '${name}' not found.`);
	const baseUrl = options.url || DEFAULT_URL;
	let response: Response;
	try {
		response = await fetch(`${baseUrl}/api/checks/${check.id}/run`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ fire: options.fire === true }),
		});
	} catch (cause) {
		throw new Error(`Cannot reach bound at ${baseUrl}. Is it running?`, { cause });
	}
	const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
	if (response.status !== 200) {
		const detail = body.details
			? `${body.error}: ${body.details}`
			: (body.error ?? "Unknown error");
		throw new Error(`Check run failed (HTTP ${response.status}): ${detail}`);
	}
	console.log(`Check:   ${name}${options.fire ? "" : " (dry run)"}`);
	if (body.error) {
		console.log(`Error:   ${body.error}`);
		return;
	}
	console.log(`Exit:    ${body.exit_code}${body.timed_out ? " (timed out)" : ""}`);
	console.log(`Fires:   ${body.fired ? "yes" : "no"}${body.seeded ? " (seeded cursor)" : ""}`);
	if (options.fire) console.log(`Woke task: ${body.delivered ? "yes" : "no"}`);
	if (typeof body.stdout === "string" && body.stdout.length > 0) {
		console.log("--- stdout ---");
		console.log(body.stdout);
	}
	if (typeof body.stderr === "string" && body.stderr.length > 0) {
		console.log("--- stderr ---");
		console.log(body.stderr);
	}
}

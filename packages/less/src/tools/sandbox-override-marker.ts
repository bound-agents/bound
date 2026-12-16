/**
 * Restart signal for the session-scoped `/sandbox` override (#763).
 *
 * The override itself is never persisted or rehydrated: widening confinement
 * across a restart would weaken the sandbox boundary (#532). What survives is
 * a per-thread MARKER recording that an override was active, so the next
 * boundless session on that thread can say the override was reset instead of
 * dropping it silently. The marker is read once at startup and removed; it
 * never changes the effective sandbox.
 *
 * Every function here is best-effort: a marker that cannot be written or read
 * costs only the notice, never a command or a startup.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxOverride } from "./sandbox-override";

const MARKER_DIR = "sandbox-overrides";
/** Thread ids are UUIDs; anything else (the draft key "", a path) is never a file name. */
const SAFE_THREAD_ID = /^[A-Za-z0-9_-]+$/;

function markerPath(configDir: string, threadId: string): string | null {
	if (!SAFE_THREAD_ID.test(threadId)) return null;
	return join(configDir, MARKER_DIR, `${threadId}.json`);
}

/**
 * Record the thread's current override, or remove the marker when the thread
 * is back at its configured default (`override === undefined`).
 */
export function recordSandboxOverride(
	configDir: string,
	threadId: string,
	override: SandboxOverride | undefined,
): void {
	const file = markerPath(configDir, threadId);
	if (file === null) return;
	try {
		if (override === undefined) {
			rmSync(file, { force: true });
			return;
		}
		mkdirSync(join(configDir, MARKER_DIR), { recursive: true });
		const temp = `${file}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(override));
		renameSync(temp, file);
	} catch {
		// Best-effort: losing the marker only loses the reset notice.
	}
}

function parseOverride(raw: string): SandboxOverride | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const record = parsed as { mode?: unknown; writablePaths?: unknown };
	if (record.mode === "off") return { mode: "off" };
	if (
		record.mode === "allow" &&
		Array.isArray(record.writablePaths) &&
		record.writablePaths.every((p) => typeof p === "string")
	) {
		return { mode: "allow", writablePaths: record.writablePaths as string[] };
	}
	return null;
}

/**
 * Take (read and remove) the override a previous session left active on this
 * thread, or null when there was none. Called once when a session starts on
 * the thread; the returned value is for the notice only and is never applied.
 */
export function takeResetSandboxOverride(
	configDir: string,
	threadId: string,
): SandboxOverride | null {
	const file = markerPath(configDir, threadId);
	if (file === null) return null;
	let raw: string;
	try {
		raw = readFileSync(file, "utf8");
	} catch {
		return null;
	}
	try {
		rmSync(file, { force: true });
	} catch {
		// A marker that cannot be removed only repeats the notice next time.
	}
	return parseOverride(raw);
}

/** Banner text for a session that started after an override was reset. */
export function resetSandboxOverrideNotice(override: SandboxOverride): string {
	const restore =
		override.mode === "off"
			? "/sandbox off"
			: override.writablePaths.map((p) => `/sandbox allow ${p}`).join(", ");
	const what =
		override.mode === "off" ? "sandbox OFF" : "extra writable paths (/sandbox allow)";
	return `The /sandbox override on this thread (${what}) was reset when boundless restarted; commands run under the configured sandbox. Run ${restore} to set it again.`;
}

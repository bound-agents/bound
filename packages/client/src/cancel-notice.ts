import type { CancelResult } from "./types.js";

/**
 * What to tell the user about a cancel that dropped messages, left notifications waiting,
 * stopped no run, or did not finish.
 * Null when there is nothing to say, or an older daemon did not report it.
 */
export function describeCancelResult(
	result: CancelResult | undefined,
	retry = "Cancel again to retry.",
): string | null {
	if (!result) return null;
	const parts: string[] = [];
	const { stopped } = result;
	const noRun = stopped
		? !stopped.includes("run") && !stopped.includes("waiting_turn")
		: result.run_stopped === false;
	if (noRun && stopped?.includes("background_tool")) parts.push("Background tools were stopped.");
	if (stopped?.includes("queued_work")) parts.push("Queued messages will not start a turn.");
	const waiting = result.waiting_notifications ?? 0;
	if (waiting > 0) {
		parts.push(
			`${waiting} queued ${waiting === 1 ? "notification waits" : "notifications wait"} for the next turn. Send a message to continue.`,
		);
	}
	if (noRun) {
		parts.push(
			"No run was stopped on this host. It may have ended already, or be a scheduled task, part of another thread's turn, or on another host.",
		);
	}
	if (cancelIncomplete(result)) {
		parts.push(`Part of the cancel failed, so queued work may still run. ${retry}`);
	}
	return parts.length > 0 ? parts.join(" ") : null;
}

/** Whether a step failed that leaves work able to run. A missing notice in the thread does not. */
export function cancelIncomplete(result: CancelResult | undefined): boolean {
	return result?.failed_steps?.some((step) => step !== "notice") ?? false;
}

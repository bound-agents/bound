import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { findAdvisoryById, insertRow, updateRow } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import { emitAdvisoryChanged, emitAdvisoryReopened } from "./advisory-events";

/** What a failure advisory says; the row's identity comes from the task. */
export interface TaskFailureAdvisoryContent {
	title: string;
	detail: string;
	action: string;
	impact: string;
	evidence: string;
}

/**
 * The one advisory id a task's failures use, the same on every host (#1078).
 * Two hosts that file before they sync write the same row, and last-writer-wins
 * keeps one.
 */
export function taskFailureAdvisoryId(taskId: string): string {
	const hex = createHash("sha256").update(`task-failure-advisory:${taskId}`).digest("hex");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		`5${hex.slice(13, 16)}`,
		`8${hex.slice(17, 20)}`,
		hex.slice(20, 32),
	].join("-");
}

/**
 * File or refresh the task's failure advisory. A dismissal stands until the
 * task next succeeds or is cancelled, which marks it applied; a later run of
 * failures then reopens the same row. Updates outrank the stored version, so a
 * host whose clock is behind still wins over the state it has seen. Call
 * outside a transaction: the event is emitted here.
 */
export function raiseTaskFailureAdvisory(
	db: Database,
	siteId: string,
	task: { id: string; thread_id: string | null },
	content: TaskFailureAdvisoryContent,
	eventBus?: TypedEventEmitter,
): "raised" | "reopened" | "refreshed" | "dismissed" {
	const id = taskFailureAdvisoryId(task.id);
	const existing = findAdvisoryById(db, id);
	if (!existing) {
		const now = new Date().toISOString();
		insertRow(
			db,
			"advisories",
			{
				id,
				type: "general",
				status: "proposed",
				...content,
				proposed_at: now,
				defer_until: null,
				resolved_at: null,
				modified_at: now,
				created_by: siteId,
				thread_id: task.thread_id,
				resolved_by: null,
				resolution_note: null,
				deleted: 0,
			},
			siteId,
		);
		emitAdvisoryChanged(db, eventBus, id, "created");
		return "raised";
	}
	if (existing.status === "dismissed") return "dismissed";
	if (existing.status === "applied" || existing.deleted === 1) {
		updateRow(
			db,
			"advisories",
			id,
			{
				...content,
				status: "proposed",
				proposed_at: new Date().toISOString(),
				defer_until: null,
				resolved_at: null,
				resolved_by: null,
				resolution_note: null,
				thread_id: task.thread_id,
				deleted: 0,
			},
			siteId,
			{ supersede: true },
		);
		emitAdvisoryReopened(db, eventBus, id);
		return "reopened";
	}
	updateRow(db, "advisories", id, content, siteId, { supersede: true });
	return "refreshed";
}

/**
 * Close the task's failure advisory because the task succeeded or was
 * cancelled. An open or dismissed one is marked applied. When none is here
 * but `mayExist` says one may have been filed on a host this one has not
 * heard from, an applied row is written in its place; being newer, it wins
 * over that filing when the two meet. Returns whether anything was written.
 * Call outside a transaction: the event is emitted here.
 */
export function closeTaskFailureAdvisory(
	db: Database,
	siteId: string,
	taskId: string,
	options: { mayExist: boolean; note?: string; eventBus?: TypedEventEmitter },
): boolean {
	const id = taskFailureAdvisoryId(taskId);
	const existing = findAdvisoryById(db, id);
	const now = new Date().toISOString();
	const note = options.note ?? "The task ran without failing, or was cancelled.";
	if (!existing) {
		if (!options.mayExist) return false;
		insertRow(
			db,
			"advisories",
			{
				id,
				type: "general",
				status: "applied",
				title: "Task failures ended",
				detail: `Task ${taskId} ran without failing, or was cancelled.`,
				action: null,
				impact: null,
				evidence: JSON.stringify({ taskId }),
				proposed_at: now,
				defer_until: null,
				resolved_at: now,
				modified_at: now,
				created_by: siteId,
				thread_id: null,
				resolved_by: "agent",
				resolution_note: note,
				deleted: 0,
			},
			siteId,
		);
		return true;
	}
	if (existing.status === "applied") return false;
	const wasOpen = existing.status !== "dismissed" && existing.deleted === 0;
	updateRow(
		db,
		"advisories",
		id,
		{ status: "applied", resolved_at: now, resolved_by: "agent", resolution_note: note },
		siteId,
		{ supersede: true },
	);
	if (wasOpen) emitAdvisoryChanged(db, options.eventBus, id, "status");
	return true;
}

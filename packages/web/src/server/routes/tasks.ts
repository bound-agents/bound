import type { Database } from "bun:sqlite";
import { cancelRefusal, cancelTask } from "@bound/agent";
import {
	findActiveTaskById,
	findMaxTurnCreatedAtByThreadAndTask,
	findTaskById,
	getSiteId,
	listActiveTasks,
	listHostSiteIdAndName,
	updateRow,
} from "@bound/core";
import type { Task } from "@bound/shared";
import { Hono } from "hono";
import { traceApiStep } from "../lib/api-tracing";
import { extractDisplayName, extractSchedule } from "../lib/task-display";

interface TaskWithComputed extends Task {
	displayName: string;
	schedule: string | null;
	hostName: string | null;
	lastDurationMs: number | null;
}

// Build the site_id -> host_name lookup once per request so enrichment can
// resolve the claiming host's friendly name.
function buildHostMap(db: Database): Map<string, string> {
	const hosts = listHostSiteIdAndName(db);
	return new Map(hosts.map((h) => [h.site_id, h.host_name]));
}

// Decorate a raw task row with the computed display fields the UI needs.
// Shared by the list and single-task routes so both return the same shape —
// the inline task card (#90) relies on GET /:id carrying displayName/schedule.
function enrichTask(task: Task, hostMap: Map<string, string>, db: Database): TaskWithComputed {
	const displayName = extractDisplayName(task);
	const schedule = extractSchedule(task);
	const hostName = task.claimed_by ? (hostMap.get(task.claimed_by) ?? null) : null;

	let lastDurationMs: number | null = null;
	if (task.claimed_at && task.thread_id) {
		const lastTurnRow = findMaxTurnCreatedAtByThreadAndTask(db, task.thread_id, task.id);

		if (lastTurnRow?.last_turn_at) {
			const claimedTime = Date.parse(task.claimed_at);
			const lastTurnTime = Date.parse(lastTurnRow.last_turn_at);
			lastDurationMs = Math.max(0, lastTurnTime - claimedTime);
		}
	}

	return { ...task, displayName, schedule, hostName, lastDurationMs };
}

export function createTasksRoutes(db: Database) {
	const app = new Hono()

		.get("/", (c) => {
			try {
				const status = c.req.query("status");

				const tasks = traceApiStep("web.api.tasks.list", () => listActiveTasks(db, status));
				const enrichedTasks: TaskWithComputed[] = traceApiStep(
					"web.api.tasks.enrich",
					() => {
						const hostMap = buildHostMap(db);
						return tasks.map((task) => enrichTask(task, hostMap, db));
					},
					{ "bound.web.tasks.count": tasks.length },
				);

				return c.json(enrichedTasks);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to list tasks",
						details: message,
					},
					500,
				);
			}
		})

		.get("/:id", (c) => {
			try {
				const { id } = c.req.param();
				const task = findActiveTaskById(db, id);

				if (!task) {
					return c.json({ error: "Task not found" }, 404);
				}

				return c.json(enrichTask(task, buildHostMap(db), db));
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to get task", details: message }, 500);
			}
		})

		.post("/:id/cancel", (c) => {
			try {
				const { id } = c.req.param();
				const task = findActiveTaskById(db, id);

				if (!task) {
					return c.json({ error: "Task not found" }, 404);
				}

				// Same refusal as the cancel tool: a cancelled heartbeat would never re-arm (#1032).
				const refusal = cancelRefusal(task);
				if (refusal) return c.json({ error: refusal }, 400);

				if (task.status !== "pending" && task.status !== "running" && task.status !== "claimed") {
					return c.json(
						{
							error: `Cannot cancel task in '${task.status}' status`,
						},
						400,
					);
				}

				const siteId = getSiteId(db);

				const outcome = cancelTask(db, id, siteId);

				const updated = findTaskById(db, id) as Task;
				// #1032: say whether the interrupted run stopped or is still finishing elsewhere.
				return c.json({
					...updated,
					run: outcome.stopped ? "stopped" : outcome.wasRunning ? "finishing" : "none",
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to cancel task",
						details: message,
					},
					500,
				);
			}
		})

		// PATCH /:id — update mutable task config (no_history, model_hint,
		// alert_threshold, allow_fallback) in place. Mirrors the agent `task`
		// tool's update action so the agent doesn't have to recreate a task to
		// toggle these (#100, #393).
		// Lifecycle/scheduling fields are not mutable here — use the cancel route.
		.patch("/:id", async (c) => {
			try {
				const { id } = c.req.param();
				const task = findActiveTaskById(db, id);

				if (!task) {
					return c.json({ error: "Task not found" }, 404);
				}

				const body = (await c.req.json().catch(() => null)) as {
					no_history?: unknown;
					model_hint?: unknown;
					alert_threshold?: unknown;
					allow_fallback?: unknown;
				} | null;

				if (!body || typeof body !== "object") {
					return c.json({ error: "Request body must be a JSON object" }, 400);
				}

				const updates: Record<string, unknown> = {};

				if (body.no_history !== undefined) {
					if (typeof body.no_history !== "boolean") {
						return c.json({ error: "no_history must be a boolean" }, 400);
					}
					updates.no_history = body.no_history ? 1 : 0;
				}

				if (body.model_hint !== undefined) {
					if (typeof body.model_hint !== "string") {
						return c.json({ error: "model_hint must be a string" }, 400);
					}
					// Empty string clears back to the system default (null).
					updates.model_hint = body.model_hint === "" ? null : body.model_hint;
				}

				if (body.alert_threshold !== undefined) {
					if (typeof body.alert_threshold !== "number" || body.alert_threshold <= 0) {
						return c.json({ error: "alert_threshold must be a number greater than 0" }, 400);
					}
					updates.alert_threshold = body.alert_threshold;
				}

				if (body.allow_fallback !== undefined) {
					if (typeof body.allow_fallback !== "boolean") {
						return c.json({ error: "allow_fallback must be a boolean" }, 400);
					}
					updates.allow_fallback = body.allow_fallback ? 1 : 0;
				}

				if (Object.keys(updates).length === 0) {
					return c.json(
						{
							error:
								"Provide at least one of: no_history, model_hint, alert_threshold, allow_fallback",
						},
						400,
					);
				}

				const siteId = getSiteId(db);
				updateRow(db, "tasks", id, updates, siteId);

				const updated = findTaskById(db, id) as Task;
				return c.json(updated);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to update task",
						details: message,
					},
					500,
				);
			}
		});

	return app;
}

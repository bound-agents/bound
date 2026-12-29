import type { Database } from "bun:sqlite";
import { cancelTask } from "@bound/agent";
import {
	CheckValidationError,
	createCheckBinding,
	deleteCheckBinding,
	getCheckWithTaskById,
	getSiteId,
	listChecksWithTask,
	updateCheckBinding,
} from "@bound/core";
import { Hono } from "hono";

/**
 * REST surface for scheduled pre-checks (#473) — the zero-LLM sibling of
 * ./rss.ts. Create provisions the same three-row consist (delivery thread +
 * event task + check row); validation lives in @bound/core's check-bindings so
 * `boundctl check` behaves identically. `POST /:id/run` is the operator test
 * run: by default a dry run that reports what the check would do without
 * touching its cursor or waking the task.
 */

/**
 * Runs a check on this host; null when the check does not exist. The result is
 * the runner's CheckRunResult (@bound/platforms), passed through as JSON (web
 * does not depend on platforms, so it is typed structurally here).
 */
export type RunCheck = (id: string, options: { dryRun: boolean }) => Promise<object | null>;

function parseObjectBody(text: string): Record<string, unknown> | null {
	try {
		const body: unknown = JSON.parse(text);
		return body !== null && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function createChecksRoutes(db: Database, runCheck?: RunCheck) {
	function shapeCheck(row: Record<string, unknown> | null): Record<string, unknown> | null {
		if (!row) return null;
		const { no_history, paused, ...rest } = row;
		return { ...rest, no_history: no_history === 1, paused: paused === 1 };
	}

	function badRequestOr500(error: unknown, fallback: string) {
		if (error instanceof CheckValidationError) {
			return { status: 400 as const, body: { error: error.message } };
		}
		const message = error instanceof Error ? error.message : "Unknown error";
		return { status: 500 as const, body: { error: fallback, details: message } };
	}

	const app = new Hono()
		.get("/", (c) => {
			try {
				const rows = listChecksWithTask(db) as unknown as Array<Record<string, unknown>>;
				return c.json(rows.map((r) => shapeCheck(r)));
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to list checks", details: message }, 500);
			}
		})

		.get("/:id", (c) => {
			try {
				const row = getCheckWithTaskById(db, c.req.param("id")) as Record<string, unknown> | null;
				if (!row) return c.json({ error: "Check not found" }, 404);
				return c.json(shapeCheck(row));
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to get check", details: message }, 500);
			}
		})

		.post("/", async (c) => {
			try {
				const body = parseObjectBody(await c.req.text());
				if (!body) return c.json({ error: "Invalid JSON body" }, 400);
				const { checkId } = createCheckBinding(db, getSiteId(db), {
					name: body.name,
					command: body.command,
					trigger_mode: body.trigger_mode,
					interval_seconds: body.interval_seconds,
					timeout_seconds: body.timeout_seconds,
					description: typeof body.description === "string" ? body.description : null,
					prompt: typeof body.prompt === "string" ? body.prompt : null,
					model_hint: body.model_hint,
					no_history: body.no_history === true,
					workspace: body.workspace,
					paused: body.paused,
				});
				const row = getCheckWithTaskById(db, checkId) as Record<string, unknown> | null;
				return c.json(shapeCheck(row) ?? {}, 201);
			} catch (error) {
				const { status, body } = badRequestOr500(error, "Failed to create check");
				return c.json(body, status);
			}
		})

		.patch("/:id", async (c) => {
			try {
				const id = c.req.param("id");
				const body = parseObjectBody(await c.req.text());
				if (!body) return c.json({ error: "Invalid JSON body" }, 400);
				const found = updateCheckBinding(db, getSiteId(db), id, {
					...(body.command !== undefined && { command: body.command }),
					...(body.trigger_mode !== undefined && { trigger_mode: body.trigger_mode }),
					...(body.interval_seconds !== undefined && { interval_seconds: body.interval_seconds }),
					...(body.timeout_seconds !== undefined && { timeout_seconds: body.timeout_seconds }),
					...(typeof body.description === "string" && { description: body.description }),
					...(typeof body.prompt === "string" && { prompt: body.prompt }),
					...("model_hint" in body && { model_hint: body.model_hint }),
					...("no_history" in body && { no_history: body.no_history }),
					...("workspace" in body && { workspace: body.workspace }),
					...("paused" in body && { paused: body.paused }),
				});
				if (!found) return c.json({ error: "Check not found" }, 404);
				const row = getCheckWithTaskById(db, id) as Record<string, unknown> | null;
				return c.json(shapeCheck(row));
			} catch (error) {
				const { status, body } = badRequestOr500(error, "Failed to update check");
				return c.json(body, status);
			}
		})

		.delete("/:id", (c) => {
			try {
				const siteId = getSiteId(db);
				const cancel = (taskId: string, deleteBinding: () => void) => {
					cancelTask(db, taskId, siteId, { along: deleteBinding });
				};
				if (!deleteCheckBinding(db, siteId, c.req.param("id"), cancel)) {
					return c.json({ error: "Check not found" }, 404);
				}
				return new Response(null, { status: 204 });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to delete check", details: message }, 500);
			}
		})

		// POST /:id/run — manual test run on this host. Body `{ "fire": true }`
		// runs for real (advances the cursor and may wake the task).
		.post("/:id/run", async (c) => {
			try {
				const text = await c.req.text();
				const body = text.length === 0 ? {} : parseObjectBody(text);
				if (!body) return c.json({ error: "Invalid JSON body" }, 400);
				if (body.fire !== undefined && typeof body.fire !== "boolean") {
					return c.json({ error: "fire must be a boolean" }, 400);
				}
				if (!runCheck) return c.json({ error: "Check runner not available on this host" }, 503);
				const result = await runCheck(c.req.param("id"), { dryRun: body.fire !== true });
				if (!result) return c.json({ error: "Check not found" }, 404);
				return c.json(result);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to run check", details: message }, 500);
			}
		});

	return app;
}

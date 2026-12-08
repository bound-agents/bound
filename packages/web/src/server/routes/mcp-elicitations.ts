// Pending MCP elicitations (#525): an MCP server's `elicitation/create`
// request, queued by the in-process broker while an interactive surface is
// attached. `GET /` lists them, `GET /:id` reads one, and `POST /:id/respond`
// settles it with the operator's `{ action, content? }`.
import type { ElicitationResponse, PendingMcpElicitation } from "@bound/shared";
import { Hono } from "hono";

/** The broker surface this route needs (structurally `McpElicitationBroker`). */
export interface McpElicitationRouteBroker {
	list(): PendingMcpElicitation[];
	get(id: string): PendingMcpElicitation | undefined;
	respond(
		id: string,
		response: ElicitationResponse,
	): { ok: true } | { ok: false; status: 400 | 404; error: string };
}

export function createMcpElicitationsRoutes(broker: McpElicitationRouteBroker | null) {
	return new Hono()
		.get("/", (c) => c.json({ elicitations: broker?.list() ?? [] }))
		.get("/:id", (c) => {
			const elicitation = broker?.get(c.req.param("id"));
			if (!elicitation) return c.json({ error: "elicitation not found" }, 404);
			return c.json({ elicitation });
		})
		.post("/:id/respond", async (c) => {
			if (!broker) return c.json({ error: "this host runs no elicitation broker" }, 503);
			let body: unknown;
			try {
				body = await c.req.json();
			} catch {
				return c.json({ error: "body must be JSON" }, 400);
			}
			if (typeof body !== "object" || body === null) {
				return c.json({ error: "body must be an object" }, 400);
			}
			const { action, content } = body as { action?: unknown; content?: unknown };
			if (action !== "accept" && action !== "decline" && action !== "cancel") {
				return c.json({ error: "action must be accept, decline, or cancel" }, 400);
			}
			const result = broker.respond(c.req.param("id"), {
				action,
				...(content !== undefined && { content: content as ElicitationResponse["content"] }),
			});
			if (!result.ok) return c.json({ error: result.error }, result.status);
			return c.json({ ok: true as const });
		});
}

import { formatError } from "@bound/shared";
import { z } from "zod";
import type { RegisteredTool, ToolContext } from "../types.js";
import { defineToolSchema } from "./tool-schema.js";

const daemonSchema = z.object({
	action: z
		.enum(["status", "restart", "rollover"])
		.describe(
			"status: supervision state and the last rollover outcome; restart: drained supervised restart; rollover: install a local build and restart onto it",
		),
	path: z
		.string()
		.optional()
		.describe(
			"rollover only: absolute path on the daemon host to a build directory (e.g. <repo>/dist) or one compiled bound binary",
		),
});

const DESCRIPTION =
	"Restart this host's bound daemon or roll it onto a local build. The daemon does the work itself, outside the boundless shell sandbox, so a sandboxed session never signals it or copies binaries. Requires the daemon to run under `bound supervise`. restart drains in-flight turns (this reply still lands) before the supervisor respawns it. rollover validates the build as a compiled bound binary that passes `service preflight` against a copy of the database, then a detached `bound service upgrade --local` swaps the installed binaries, restarts, watches the new daemon, and rolls back on failure; check the result afterwards with action=status.";

export function createDaemonTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema("daemon", DESCRIPTION, daemonSchema);
	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const { action, path } = parsed.value;
			const control = ctx.daemonControl;
			if (!control) {
				return "Error: daemon control is not available in this process (it is wired only by `bound start`)";
			}
			try {
				if (action === "status") return JSON.stringify(control.status(), null, 2);
				if (action === "restart") {
					const result = await control.restart();
					return result.ok ? result.message : `Error: ${result.error}`;
				}
				if (!path)
					return "Error: rollover needs path (an absolute build directory or bound binary)";
				const result = await control.rollover(path);
				if (result.ok) {
					ctx.logger.info("[daemon] Local-build rollover started", {
						path,
						threadId: ctx.threadId,
					});
					return result.message;
				}
				return `Error: ${result.error}`;
			} catch (error) {
				return `Error: ${formatError(error)}`;
			}
		},
	};
}

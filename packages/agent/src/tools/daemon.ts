import {
	clearRolloutTarget,
	findLiveThreadById,
	getClusterDevMode,
	loadRolloutView,
	resumeRollout,
	setRolloutTarget,
} from "@bound/core";
import {
	buildReleaseTarget,
	type DaemonRolloverCaller,
	formatError,
	SERVICE_ENV_OPERATIONAL_KEYS,
} from "@bound/shared";
import { z } from "zod";
import type { RegisteredTool, ToolContext } from "../types.js";
import { defineToolSchema } from "./tool-schema.js";

const ROLLOUT_ACTIONS = [
	"rollout_status",
	"rollout_set",
	"rollout_resume",
	"rollout_clear",
] as const;

const daemonSchema = z.object({
	action: z
		.enum(["status", "restart", "rollover", "service_env", "service_reinstall", ...ROLLOUT_ACTIONS])
		.describe(
			"status: supervision state and the last rollover outcome; restart: drained supervised restart; rollover: install a local build and restart onto it; service_env: set or unset allowlisted operational variables in this host's service.env, then drained restart; service_reinstall: rewrite this host's launchd plist or systemd user unit for the daemon's installed binary, then drain and re-exec the supervisor onto it; rollout_status: the staged cluster rollout (target, canary order, halt, dev-mode); rollout_set: target a release version across the cluster; rollout_resume: lift a halt so the failed host retries; rollout_clear: abandon the rollout",
		),
	path: z
		.string()
		.optional()
		.describe(
			"rollover only: absolute path on the daemon host to a build directory (e.g. <repo>/dist) or one compiled bound binary",
		),
	version: z
		.string()
		.optional()
		.describe("rollout_set only: release version to roll out, e.g. 0.0.302 or v0.0.302"),
	hub_first: z.boolean().optional().describe("rollout_set only: upgrade the hub before the spokes"),
	hub_only: z.boolean().optional().describe("rollout_set only: upgrade only the hub"),
	set: z
		.array(z.string())
		.optional()
		.describe(
			`service_env and service_reinstall: KEY=VALUE entries to write; keys limited to ${SERVICE_ENV_OPERATIONAL_KEYS.join(", ")}`,
		),
	unset: z
		.array(z.string())
		.optional()
		.describe("service_env and service_reinstall: keys to remove (same allowlist)"),
});

const DESCRIPTION =
	"Restart this host's bound daemon, roll it onto a local build, change its operational service environment, reinstall its service unit, or drive the staged cluster rollout. The daemon does the work itself, outside the boundless shell sandbox, so a sandboxed session never signals it, writes its data dir, or copies binaries. restart, rollover, service_env and service_reinstall require the daemon to run under `bound supervise`. restart drains in-flight turns (this reply still lands) before the supervisor respawns it. rollover validates the build as a compiled bound binary that passes `service preflight` against a copy of the database, then a detached `bound service upgrade --local` swaps the installed binaries, restarts, watches the new daemon, and rolls back on failure; when it finishes (success or rollback), this thread is woken once with the version, commit, and outcome, and action=status reports it as lastRollover. service_env writes only the allowlisted non-secret operational variables into <data_dir>/service.env (kept 0600; never reads values back) and then requests the same drained restart; anything else, secrets included, is refused and stays with `bound service install --env`; it is refused on Windows. service_reinstall re-renders the launchd plist or systemd user unit from the daemon's own installed binary and config dir (refusing an older build than the one the unit names), then the supervisor drains the daemon and re-execs onto that binary (a supervisor without re-exec gets a daemon-only restart); optional set/unset apply the same allowlisted service.env change in that one drain, validated before anything is written; it is refused on Windows, where the SCM needs an elevated `bound service install`. rollout_status reads the cluster rollout; rollout_set, rollout_resume and rollout_clear change it and are refused unless cluster dev-mode is on (an operator turns it on in the web UI under Network > Rollout).";

/** The calling thread and its owner, so the post-rollover daemon can wake it (#577). */
function rolloverCaller(ctx: ToolContext): DaemonRolloverCaller | undefined {
	if (!ctx.threadId) return undefined;
	let userId: string | null = null;
	try {
		userId = findLiveThreadById(ctx.db, ctx.threadId)?.user_id ?? null;
	} catch {
		// The owner check at delivery is skipped when the owner is unknown.
	}
	return { threadId: ctx.threadId, userId };
}

type RolloutAction = (typeof ROLLOUT_ACTIONS)[number];

function isRolloutAction(action: string): action is RolloutAction {
	return (ROLLOUT_ACTIONS as readonly string[]).includes(action);
}

/** Staged-rollout actions (#623); mutations need cluster dev-mode. */
function runRolloutAction(
	ctx: ToolContext,
	action: RolloutAction,
	args: { version?: string; hub_first?: boolean; hub_only?: boolean },
): string {
	if (action === "rollout_status") {
		return JSON.stringify(loadRolloutView(ctx.db, ctx.rolloutHubSiteId), null, 2);
	}
	if (!getClusterDevMode(ctx.db)) {
		return "Error: cluster dev-mode is off; an operator must enable it (web UI: Network > Rollout) before an agent can change the rollout";
	}
	if (action === "rollout_set") {
		if (!args.version) return "Error: rollout_set needs version (e.g. 0.0.302)";
		const target = buildReleaseTarget(
			{ version: args.version, hubFirst: args.hub_first, hubOnly: args.hub_only },
			new Date(),
		);
		setRolloutTarget(ctx.db, target, ctx.siteId);
		ctx.logger.info("[daemon] Rollout target set", {
			version: target.version,
			threadId: ctx.threadId,
		});
		return target.hub_only
			? `Rollout target set to ${target.version} (hub only).`
			: `Rollout target set to ${target.version}. Hosts upgrade one at a time in canary order.`;
	}
	if (action === "rollout_resume") {
		return resumeRollout(ctx.db, ctx.siteId)
			? "Halt lifted. The failed host retries the same target on its next reconciler pass."
			: "The rollout is not halted.";
	}
	clearRolloutTarget(ctx.db, ctx.siteId);
	return "Rollout target cleared. No host starts a new upgrade.";
}

export function createDaemonTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema("daemon", DESCRIPTION, daemonSchema);
	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const { action, path } = parsed.value;
			if (isRolloutAction(action)) {
				try {
					return runRolloutAction(ctx, action, parsed.value);
				} catch (error) {
					return `Error: ${formatError(error)}`;
				}
			}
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
				if (action === "service_env" || action === "service_reinstall") {
					const set = parsed.value.set ?? [];
					const unset = parsed.value.unset ?? [];
					const reinstall = action === "service_reinstall";
					const result = reinstall
						? await control.reinstallService(
								set.length > 0 || unset.length > 0 ? { set, unset } : undefined,
							)
						: await control.setServiceEnv({ set, unset });
					// Audit by key only: values never reach the log or the reply. Entries
					// that are not an allowlisted key (a malformed set entry, a pasted
					// secret in unset) are counted, never logged.
					const allowed = (key: string | undefined): key is string =>
						key !== undefined && (SERVICE_ENV_OPERATIONAL_KEYS as readonly string[]).includes(key);
					const setKeys = set.map((entry) =>
						entry.includes("=") ? entry.slice(0, entry.indexOf("=")) : undefined,
					);
					const keys = {
						set: setKeys.filter(allowed),
						unset: unset.filter(allowed),
						redacted:
							setKeys.filter((k) => !allowed(k)).length + unset.filter((k) => !allowed(k)).length,
						threadId: ctx.threadId,
					};
					if (result.ok) {
						ctx.logger.info(
							reinstall
								? "[daemon] Service reinstall requested"
								: "[daemon] Service environment changed",
							keys,
						);
						return result.message;
					}
					// The refusal is logged by kind only; its text stays in the reply.
					ctx.logger.warn(
						reinstall
							? "[daemon] Service reinstall refused"
							: "[daemon] Service environment change refused",
						{ ...keys, kind: result.kind },
					);
					return `Error: ${result.error}`;
				}
				if (!path)
					return "Error: rollover needs path (an absolute build directory or bound binary)";
				const result = await control.rollover(path, rolloverCaller(ctx));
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

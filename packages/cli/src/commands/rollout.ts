// `boundctl rollout status|set|clear|resume` (#344): the operator's view of and
// controls over the staged cluster rollout. All writes go through the outbox
// helpers in @bound/core so every host sees the same target and halt.

import type { Database } from "bun:sqlite";
import {
	clearRolloutTarget,
	getSiteId,
	loadOptionalConfigs,
	loadRolloutView,
	resumeRollout,
	setRolloutTarget,
} from "@bound/core";
import { buildReleaseTarget, type ReleaseTarget, type RolloutView } from "@bound/shared";
import type { CliIO } from "../lib/cli-app.js";
import { findKeyringHubSiteId } from "./start/relay.js";

export interface RolloutSetArgs {
	version: string;
	artifactUrlTemplate?: string;
	sha256sumsUrl?: string;
	sha256sumsSigUrl?: string;
	signingPublicKey?: string;
	hubFirst: boolean;
	hubOnly?: boolean;
	repo?: string;
}

/** Fills GitHub-release defaults for the URLs an operator leaves out. */
export function buildRolloutTarget(args: RolloutSetArgs, now: Date): ReleaseTarget {
	return buildReleaseTarget(args, now);
}

function requireSiteId(db: Database): string {
	const siteId = getSiteId(db);
	if (siteId === "unknown") {
		throw new Error("Failed to read site_id from database. Database may not be initialized.");
	}
	return siteId;
}

/** Plain-text rendering of a rollout view. */
export function formatRolloutView(view: RolloutView): string[] {
	if (view.target === null) return ["No rollout target is set."];
	const mode = view.target.hub_only ? " (hub only)" : view.target.hub_first ? " (hub first)" : "";
	const lines = [
		`Target:   ${view.target.version}${mode}`,
		`Set at:   ${view.target.set_at}`,
		`Signed:   ${view.target.signing_public_key ? "yes (ML-DSA-87 over SHA256SUMS)" : "no"}`,
	];
	if (view.halt) {
		lines.push(
			`HALTED:   ${view.halt.host_name} (${view.halt.site_id}) at ${view.halt.halted_at}`,
			`Reason:   ${view.halt.error.split("\n").join("\n          ")}`,
		);
	}
	lines.push("", "Order  State      Host                 Version    Site");
	for (const [index, host] of view.hosts.entries()) {
		lines.push(
			`${String(index + 1).padEnd(6)} ${host.state.padEnd(10)} ${`${host.host_name}${host.is_hub ? " (hub)" : ""}`.padEnd(20)} ${(host.version ?? "-").padEnd(10)} ${host.site_id}${host.waitingOn ? ` (waiting on ${host.waitingOn})` : ""}${host.supervisor_commit ? ` [supervisor ${host.supervisor_commit}${host.supervisor_stale ? ", stale" : ""}]` : ""}`,
		);
	}
	return lines;
}

export async function runRolloutStatus(
	db: Database,
	io: CliIO,
	json: boolean,
	configDir: string,
): Promise<number> {
	const { sync, keyring } = await loadOptionalConfigs(configDir);
	const siteId = getSiteId(db);
	const hubSiteId = sync?.ok
		? sync.value.hub
			? ((keyring?.ok ? findKeyringHubSiteId(keyring.value, sync.value.hub) : undefined) ?? null)
			: siteId === "unknown"
				? null
				: siteId
		: undefined;
	const view = loadRolloutView(db, hubSiteId);
	if (json) io.log(JSON.stringify(view, null, 2));
	else for (const line of formatRolloutView(view)) io.log(line);
	return view.halt ? 2 : 0;
}

export function runRolloutSet(
	db: Database,
	io: CliIO,
	args: RolloutSetArgs,
	now = new Date(),
): number {
	if ((args.sha256sumsSigUrl === undefined) !== (args.signingPublicKey === undefined)) {
		io.error("Error: --sha256sums-sig-url and --signing-public-key go together");
		return 1;
	}
	const target = buildRolloutTarget(args, now);
	setRolloutTarget(db, target, requireSiteId(db));
	io.log(
		target.hub_only
			? `Rollout target set to ${target.version} (hub only). Only the hub will upgrade.`
			: `Rollout target set to ${target.version}. Hosts upgrade one at a time in canary order.`,
	);
	return 0;
}

export function runRolloutClear(db: Database, io: CliIO): number {
	clearRolloutTarget(db, requireSiteId(db));
	io.log("Rollout target cleared. No host starts a new upgrade.");
	return 0;
}

export function runRolloutResume(db: Database, io: CliIO): number {
	const lifted = resumeRollout(db, requireSiteId(db));
	io.log(
		lifted
			? "Halt lifted. The failed host retries the same target on its next reconciler pass."
			: "The rollout is not halted.",
	);
	return 0;
}

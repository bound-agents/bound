/**
 * `bms-install`: record deliberate guest installs from `bms_bash` (#817).
 *
 * What the guest installs lives on this host's data disk and does not follow
 * the workspace to another host. `bms-install add` records the names in the
 * replicated `cluster_config['sandbox.guest_installs']` row instead; every
 * host's `bms_bash` executor reinstalls from that record before its next
 * command, under that host's own network policy. The row holds names only.
 */
import {
	addClusterGuestInstalls,
	getClusterGuestInstalls,
	removeClusterGuestInstalls,
} from "@bound/core";
import type { CommandContext, CommandDefinition, CommandResult } from "@bound/sandbox";
import {
	BMS_MCP_RUNTIMES,
	type BmsMcpRuntime,
	type ClusterGuestInstalls,
	guestPackageNameSchema,
	MAX_GUEST_INSTALL_ENTRIES,
} from "@bound/shared";

const USAGE = `Usage:
  bms-install add package <name>...     record distro packages (apk, or apt on Debian)
  bms-install add runtime <name>...     record kw runtimes (${BMS_MCP_RUNTIMES.join(", ")})
  bms-install remove package|runtime <name>...
  bms-install list

Records what this guest should have installed. The record replicates
cluster-wide; on every host, the next bms_bash command installs whatever is
missing into that host's persistent guest root, under that host's network
policy, and later commands find it installed. Names only: nothing installed
is copied between hosts. Removing a name stops reinstalls; it does not
uninstall (use apk del or rm for that). At most ${MAX_GUEST_INSTALL_ENTRIES} names per kind.`;

function ok(stdout: string): CommandResult {
	return { stdout: stdout.endsWith("\n") ? stdout : `${stdout}\n`, stderr: "", exitCode: 0 };
}

function fail(message: string, exitCode = 1): CommandResult {
	return { stdout: "", stderr: `bms-install: ${message}\n`, exitCode };
}

function describe(installs: ClusterGuestInstalls): string {
	return [
		`packages: ${installs.packages.length > 0 ? installs.packages.join(" ") : "(none)"}`,
		`runtimes: ${installs.runtimes.length > 0 ? installs.runtimes.join(" ") : "(none)"}`,
	].join("\n");
}

/** Names after the kind (`add package a b c`), split on commas and whitespace too. */
function namesOf(argv: readonly string[]): string[] {
	return [
		...new Set(
			argv
				.flatMap((a) => a.split(/[\s,]+/))
				.map((a) => a.trim())
				.filter(Boolean),
		),
	];
}

type Kind = "packages" | "runtimes";

function kindOf(word: string | undefined): Kind | null {
	if (word === "package" || word === "packages") return "packages";
	if (word === "runtime" || word === "runtimes") return "runtimes";
	return null;
}

/** The first invalid name of `kind` in `names`, or null. */
function invalidName(kind: Kind, names: readonly string[]): string | null {
	for (const name of names) {
		const valid =
			kind === "packages"
				? guestPackageNameSchema.safeParse(name).success
				: (BMS_MCP_RUNTIMES as readonly string[]).includes(name);
		if (!valid) return name;
	}
	return null;
}

function list(ctx: CommandContext): CommandResult {
	const state = getClusterGuestInstalls(ctx.db);
	if (state.status === "invalid") {
		return fail("the replicated install record is malformed; `bms-install add` rewrites it");
	}
	if (state.status === "unset") return ok(describe({ packages: [], runtimes: [] }));
	return ok(describe(state.installs));
}

function change(
	action: "add" | "remove",
	argv: readonly string[],
	ctx: CommandContext,
): CommandResult {
	const kind = kindOf(argv[0]);
	if (!kind) return fail(`${action} needs a kind: package or runtime\n${USAGE}`, 2);
	const names = namesOf(argv.slice(1));
	if (names.length === 0) return fail(`${action} ${argv[0]} needs at least one name`, 2);
	if (action === "add") {
		const bad = invalidName(kind, names);
		if (bad !== null) {
			return fail(
				kind === "packages"
					? `invalid package name "${bad}"`
					: `unknown runtime "${bad}" (one of: ${BMS_MCP_RUNTIMES.join(", ")})`,
				2,
			);
		}
	}
	const delta: Partial<ClusterGuestInstalls> =
		kind === "packages" ? { packages: names } : { runtimes: names as BmsMcpRuntime[] };
	let stored: ClusterGuestInstalls;
	try {
		stored =
			action === "add"
				? addClusterGuestInstalls(ctx.db, delta, ctx.siteId)
				: removeClusterGuestInstalls(ctx.db, delta, ctx.siteId);
	} catch {
		return fail(`at most ${MAX_GUEST_INSTALL_ENTRIES} ${kind} may be recorded`, 2);
	}
	const verb = action === "add" ? "recorded" : "removed";
	const next =
		action === "add"
			? "The next bms_bash command on each host installs what is missing."
			: "Already-installed copies stay until removed with apk del or rm.";
	return ok(`${verb} ${kind}: ${names.join(" ")}\n${describe(stored)}\n${next}`);
}
export function createBmsInstallCommand(): CommandDefinition {
	return {
		name: "bms-install",
		description: "Record packages and runtimes every host's guest reinstalls",
		helpText: USAGE,
		// No declared args: the parser then hands every word over as arg0, arg1,
		// ..., so a variable-length name list survives intact.
		args: [],
		handler: async (args, ctx) => {
			const argv = Object.keys(args)
				.filter((k) => /^arg\d+$/.test(k))
				.sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
				.map((k) => args[k] as string);
			const [action, ...tail] = argv;
			switch (action) {
				case "list":
					return list(ctx);
				case "add":
				case "remove":
					return change(action, tail, ctx);
				default:
					return fail(`unknown action "${action ?? ""}"\n${USAGE}`, 2);
			}
		},
	};
}

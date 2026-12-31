/**
 * Replicated guest install declaration (#817).
 *
 * The `bms_bash` guest keeps what it installs on a host-local data disk, so an
 * install made on one host does not exist on another. What replicates is this
 * declaration: one synced `cluster_config` row naming the system packages and
 * kw runtimes the agent installed deliberately (`bms-install add`). Each host
 * reinstalls from it into its own data disk, under its own network policy.
 * The value holds names only, never program bytes.
 */
import { z } from "zod";
import { BMS_MCP_RUNTIMES } from "./cluster-mcp-bms.js";

/** `cluster_config` key of the declaration. */
export const CLUSTER_GUEST_INSTALLS_KEY = "sandbox.guest_installs";

/** Most entries each list may hold. */
export const MAX_GUEST_INSTALL_ENTRIES = 64;

/**
 * A distro package name (apk or apt). The pattern admits no shell
 * metacharacters, so a name is safe to place in the install script as is.
 */
export const guestPackageNameSchema = z.string().regex(/^[a-z0-9][a-z0-9+._-]{0,99}$/, {
	message: "must be a package name (lowercase letters, digits, '+', '.', '_', '-')",
});

const guestRuntimeSchema = z.enum(BMS_MCP_RUNTIMES);

/** The stored `cluster_config['sandbox.guest_installs']` value. */
export const clusterGuestInstallsSchema = z.strictObject({
	packages: z.array(guestPackageNameSchema).max(MAX_GUEST_INSTALL_ENTRIES),
	runtimes: z.array(guestRuntimeSchema).max(MAX_GUEST_INSTALL_ENTRIES),
});

export type ClusterGuestInstalls = z.infer<typeof clusterGuestInstallsSchema>;

/** The declaration with nothing installed. */
export const EMPTY_GUEST_INSTALLS: ClusterGuestInstalls = Object.freeze({
	packages: [],
	runtimes: [],
}) as ClusterGuestInstalls;

/** Sorted, deduplicated copy, so equal declarations serialize equally. */
export function normalizeGuestInstalls(installs: ClusterGuestInstalls): ClusterGuestInstalls {
	return {
		packages: [...new Set(installs.packages)].sort(),
		runtimes: [...new Set(installs.runtimes)].sort(),
	};
}

/** Whether the declaration names nothing. */
export function isEmptyGuestInstalls(installs: ClusterGuestInstalls): boolean {
	return installs.packages.length === 0 && installs.runtimes.length === 0;
}

/** Parse a stored value: the normalized declaration, or `"invalid"`. */
export function parseClusterGuestInstalls(value: string): ClusterGuestInstalls | "invalid" {
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return "invalid";
	}
	const parsed = clusterGuestInstallsSchema.safeParse(raw);
	return parsed.success ? normalizeGuestInstalls(parsed.data) : "invalid";
}

/** Guest directory of the kw installers (`<dir>/bun --version` installs bun). */
const KW_INSTALLER_DIR = "/usr/lib/kw/bin";

/** Exit status of {@link guestInstallScript} when some install failed. */
export const GUEST_INSTALL_FAILED_EXIT_CODE = 3;

/**
 * Guest shell script that makes the declaration true in this guest. It checks
 * first and touches the network only for what is missing: packages through
 * `apk` (or `apt-get` on Debian), runtimes through their kw installer. Missing
 * packages go to one install; when that fails, each is installed alone, so a
 * name the distro does not know fails by itself and the others still land.
 * Installer output goes to stderr. Exits 0 when everything is present, and
 * {@link GUEST_INSTALL_FAILED_EXIT_CODE} when any install failed.
 */
export function guestInstallScript(installs: ClusterGuestInstalls): string {
	const { packages, runtimes } = normalizeGuestInstalls(installs);
	// Names are re-validated here: the script interpolates them unquoted.
	const pkgs = packages.filter((p) => guestPackageNameSchema.safeParse(p).success).join(" ");
	const rts = runtimes.filter((r) => guestRuntimeSchema.safeParse(r).success).join(" ");
	const lines = ["f=0"];
	if (pkgs) {
		lines.push(
			"m=",
			"if command -v apk >/dev/null 2>&1; then",
			`  for p in ${pkgs}; do apk info -e "$p" >/dev/null 2>&1 || m="$m $p"; done`,
			'  [ -z "$m" ] || apk add --no-cache $m >&2 || for p in $m; do apk add --no-cache "$p" >&2 || { echo "apk add $p failed" >&2; f=1; }; done',
			"elif command -v apt-get >/dev/null 2>&1; then",
			`  for p in ${pkgs}; do dpkg -s "$p" >/dev/null 2>&1 || m="$m $p"; done`,
			// apt's `_apt` sandbox user writes its temporary files under TMPDIR, and
			// /tmp in a guest is the workspace mount, which it cannot write: every
			// index fetch would fail. /var/tmp is the guest's own sticky directory.
			'  [ -z "$m" ] || { TMPDIR=/var/tmp apt-get update >&2 || { echo "apt-get update failed" >&2; f=1; }; }',
			'  [ -z "$m" ] || TMPDIR=/var/tmp DEBIAN_FRONTEND=noninteractive apt-get install -y $m >&2 || for p in $m; do TMPDIR=/var/tmp DEBIAN_FRONTEND=noninteractive apt-get install -y "$p" >&2 || { echo "apt-get install $p failed" >&2; f=1; }; done',
			"else",
			`  echo "no package manager for: ${pkgs}" >&2; f=1`,
			"fi",
		);
	}
	if (rts) {
		lines.push(
			`for r in ${rts}; do command -v "$r" >/dev/null 2>&1 || ${KW_INSTALLER_DIR}/"$r" --version >/dev/null || { echo "installing runtime $r failed" >&2; f=1; }; done`,
		);
	}
	lines.push(`[ $f = 0 ] || exit ${GUEST_INSTALL_FAILED_EXIT_CODE}`);
	return lines.join("\n");
}

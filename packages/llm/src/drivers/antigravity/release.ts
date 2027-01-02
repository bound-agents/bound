/**
 * The `agy` release this Bound release runs, and how every `agy` process is
 * started (2026-12-29-antigravity-external-turns.md R-ET22, R-ET23, R-ET25, R-ET26).
 *
 * One version and its digests are declared here; nothing in configuration
 * selects another (R-ET25). The binary digest is what the leader checks before
 * the provider becomes available (R-ET26); the tarball digest checks a
 * download before it is unpacked.
 */

export type AgyArch = "linux-arm64" | "linux-x64";

interface AgyArchRelease {
	/** Vendor tarball, unmodified (R-ET22). */
	readonly url: string;
	readonly tarballSha512: string;
	/** SHA-512 of the `antigravity` binary inside the tarball. */
	readonly binarySha512: string;
}

const BASE =
	"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.5-6320729260687360";

export const AGY_RELEASE: Readonly<{
	version: string;
	arches: Readonly<Record<AgyArch, AgyArchRelease>>;
}> = Object.freeze({
	version: "1.6.5",
	arches: Object.freeze({
		"linux-arm64": Object.freeze({
			url: `${BASE}/linux-arm/cli_linux_arm64.tar.gz`,
			tarballSha512:
				"e9133262ff02b247489eca683d912334033875cc86e59300fcaa237b84696d7b66de345a69abdec01fa15a7fd4876abbd4d87347f06a8128ff891e89c664984e",
			binarySha512:
				"fcb42db016df5ab82043e8b50be25846847d99c2f498d82add6641e348967064129f32b2cd1dee08b88ee8a96392874ec2d4a0aacc89518ac35c952b64455b3f",
		}),
		"linux-x64": Object.freeze({
			url: `${BASE}/linux-x64/cli_linux_x64.tar.gz`,
			tarballSha512:
				"3b9749fb83e1b10b22aa168449467d417b216a1dac595d574453f86c7f8022c46004381f9d5bf8898b44dd5bbc6cbacc9abc3c4b338dbcafb02f4962f36bb1f8",
			binarySha512:
				"02bbca5538e1a093049f909e2d99b5f9d7cca769716fde53685c744dac168b11645a51022ccceff7cc00a232b0950b58e30cd40b8280c45765ed1cd044ddc69a",
		}),
	}),
});

/** Where the guest image keeps the binary. */
export const AGY_BINARY_PATH = "/opt/agy/antigravity";

export function agyArchFromUname(machine: string): AgyArch | null {
	switch (machine.trim()) {
		case "aarch64":
		case "arm64":
			return "linux-arm64";
		case "x86_64":
		case "amd64":
			return "linux-x64";
		default:
			return null;
	}
}

export type AgyDigestCheck = { ok: true } | { ok: false; reason: string };

/** Compares a binary's SHA-512 with the one declared for its arch (R-ET26). */
export function checkAgyBinaryDigest(arch: AgyArch | null, sha512: string): AgyDigestCheck {
	if (arch === null) {
		return { ok: false, reason: "agy is not declared for this host's architecture" };
	}
	const expected = AGY_RELEASE.arches[arch].binarySha512;
	if (sha512.trim().toLowerCase() !== expected) {
		return {
			ok: false,
			reason: `the agy binary's SHA-512 does not match the one declared for agy ${AGY_RELEASE.version} on ${arch}`,
		};
	}
	return { ok: true };
}

/**
 * Print mode reads newline-delimited JSON prompts from stdin and writes
 * newline-delimited JSON events; a long prompt never lands on the command line.
 */
const MODE_ARGS = {
	acp: ["acp"],
	print: ["--input-format", "stream-json", "--output-format", "stream-json"],
	usage: ["usage", "--json"],
} as const;

export type AgyMode = keyof typeof MODE_ARGS;

/**
 * Modes whose command line takes `--disable-telemetry`. agy 1.6.5 defines it
 * only on `acp`; print mode and `usage` exit 2 on it ("flags provided but not
 * defined"), before or after the subcommand.
 */
const TELEMETRY_FLAG_MODES: ReadonlySet<AgyMode> = new Set<AgyMode>(["acp"]);

/**
 * `acp` otherwise writes every session's traffic, turn text included, to
 * `log/acp-server-*.log` beside the sessions, where no deletion reaches it
 * (R-ET112). agy 1.6.5 opens the path given here instead, and `/dev/null`
 * keeps nothing.
 */
const ACP_LOG_ARGS = ["--log-file", "/dev/null"] as const;

/** argv of an `agy` process: telemetry off wherever the command line can say so (R-ET23). */
export function agyArgv(mode: AgyMode, extra: readonly string[]): string[] {
	return [
		AGY_BINARY_PATH,
		...MODE_ARGS[mode],
		...(TELEMETRY_FLAG_MODES.has(mode) ? ["--disable-telemetry"] : []),
		...(mode === "acp" ? ACP_LOG_ARGS : []),
		...extra,
	];
}

/** Environment of every `agy` process: self-update off, whatever the caller passed (R-ET22). */
export function agyCommandEnv(extra: Record<string, string> = {}): Record<string, string> {
	return {
		...extra,
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
	};
}

export interface AgyHarnessSettings {
	agentMode: string;
	showFeedbackSurvey: false;
	permissions: { allow: string[]; ask: string[]; deny: string[] };
}

/** The harness's settings file: feedback surveys off (R-ET23). */
export function agyHarnessSettings(
	permissions: { allow?: readonly string[]; deny?: readonly string[] } = {},
): AgyHarnessSettings {
	return {
		agentMode: "",
		showFeedbackSurvey: false,
		permissions: {
			allow: [...(permissions.allow ?? [])],
			ask: [],
			deny: [...(permissions.deny ?? [])],
		},
	};
}

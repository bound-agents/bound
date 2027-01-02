import { tmpdir } from "node:os";
import { join } from "node:path";
import { nonInteractiveEnv } from "./sandbox-policy";

/**
 * AppContainer-safe .NET / MSBuild / NuGet defaults (#474). The profile's `.dotnet` and
 * NuGet caches are not writable inside the lowbox, and MSBuild node reuse / the Roslyn
 * compiler server hang on named pipes the AppContainer cannot open. MSBuild's
 * `FileTracker` fails its type initializer on the AppContainer's common application
 * data path ("The path is not of a legal form"), so `TrackFileAccess=false` keeps the
 * `CL` task from crashing (#1113). Applied only when the base env leaves the variable
 * unset, so host and operator values win.
 */
function lowboxToolchainDefaults(): Record<string, string> {
	const tmp = tmpdir();
	return {
		DOTNET_CLI_HOME: join(tmp, "bound-dotnet-home"),
		DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
		DOTNET_CLI_TELEMETRY_OPTOUT: "1",
		MSBUILDDISABLENODEREUSE: "1",
		UseSharedCompilation: "false",
		TrackFileAccess: "false",
		NUGET_HTTP_CACHE_PATH: join(tmp, "bound-nuget-http-cache"),
		NUGET_PLUGINS_CACHE_PATH: join(tmp, "bound-nuget-plugins-cache"),
		NUGET_SCRATCH: join(tmp, "bound-nuget-scratch"),
	};
}

/** Env var naming the per-command credential pipe inside the lowbox. */
const CREDENTIAL_PIPE_ENV = "BOUND_CREDENTIAL_PIPE";

/**
 * Child environment for a Windows lowbox command. Git inside the AppContainer
 * cannot reach Windows Credential Manager, so every inherited credential
 * helper is cleared and replaced by the native helper's `credential-helper`
 * client, which talks to the host broker over the per-command pipe.
 *
 * The overrides ride on `GIT_CONFIG_COUNT` (command-scope config, highest
 * precedence). Existing `GIT_CONFIG_*` entries are kept; the three new entries
 * append at indices N to N+2. The empty value resets the helper list built
 * from system/global/repo config, so only the broker helper remains.
 *
 * `core.fsmonitor=false` stops sandboxed git from querying a host fsmonitor
 * daemon: the AppContainer is denied its pipe, so each query only prints an
 * error before git scans the tree itself (#1107).
 */
export function buildLowboxEnv(
	base: Record<string, string | undefined> = nonInteractiveEnv({ confineInstallCaches: true }),
	options: { helperPath: string; pipeName?: string; extraEnv?: Record<string, string> },
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
	for (const [key, value] of Object.entries(lowboxToolchainDefaults())) {
		if (env[key] === undefined) env[key] = value;
	}
	// Operator `sandbox.env` overrides toolchain vars but never the credential broker below.
	for (const [key, value] of Object.entries(options.extraEnv ?? {})) env[key] = value;
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
	const offset = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	env[`GIT_CONFIG_KEY_${offset}`] = "credential.helper";
	env[`GIT_CONFIG_VALUE_${offset}`] = "";
	env[`GIT_CONFIG_KEY_${offset + 1}`] = "credential.helper";
	env[`GIT_CONFIG_VALUE_${offset + 1}`] = credentialHelperValue(options.helperPath);
	env[`GIT_CONFIG_KEY_${offset + 2}`] = "core.fsmonitor";
	env[`GIT_CONFIG_VALUE_${offset + 2}`] = "false";
	env.GIT_CONFIG_COUNT = String(offset + 3);
	if (options.pipeName) env[CREDENTIAL_PIPE_ENV] = options.pipeName;
	else delete env[CREDENTIAL_PIPE_ENV];
	return env;
}

/** `!'C:/Program Files/x/bound-lowbox.exe' credential-helper` — git runs `!` helpers via sh. */
export function credentialHelperValue(helperPath: string): string {
	const posix = helperPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
	return `!'${posix}' credential-helper`;
}

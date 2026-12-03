import { nonInteractiveEnv } from "./sandbox-policy";

/** Env var naming the per-command credential pipe inside the lowbox. */
export const CREDENTIAL_PIPE_ENV = "BOUND_CREDENTIAL_PIPE";

/**
 * Child environment for a Windows lowbox command. Git inside the AppContainer
 * cannot reach Windows Credential Manager, so every inherited credential
 * helper is cleared and replaced by the native helper's `credential-helper`
 * client, which talks to the host broker over the per-command pipe.
 *
 * The overrides ride on `GIT_CONFIG_COUNT` (command-scope config, highest
 * precedence). Existing `GIT_CONFIG_*` entries are kept; the two new entries
 * append at indices N and N+1. The empty value resets the helper list built
 * from system/global/repo config, so only the broker helper remains.
 */
export function buildLowboxEnv(
	base: Record<string, string | undefined> = nonInteractiveEnv({ confineInstallCaches: true }),
	options: { helperPath: string; pipeName?: string },
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
	const offset = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	env[`GIT_CONFIG_KEY_${offset}`] = "credential.helper";
	env[`GIT_CONFIG_VALUE_${offset}`] = "";
	env[`GIT_CONFIG_KEY_${offset + 1}`] = "credential.helper";
	env[`GIT_CONFIG_VALUE_${offset + 1}`] = credentialHelperValue(options.helperPath);
	env.GIT_CONFIG_COUNT = String(offset + 2);
	if (options.pipeName) env[CREDENTIAL_PIPE_ENV] = options.pipeName;
	else delete env[CREDENTIAL_PIPE_ENV];
	return env;
}

/** `!'C:/Program Files/x/bound-lowbox.exe' credential-helper` — git runs `!` helpers via sh. */
export function credentialHelperValue(helperPath: string): string {
	const posix = helperPath.replace(/\\/g, "/").replace(/'/g, "'\\''");
	return `!'${posix}' credential-helper`;
}

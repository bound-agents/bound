import type { CommandResult, CommandRunner } from "../manager";

/**
 * Responses for commands that poll a service manager until it settles. Without
 * them an unscripted bootout or stop would poll to its deadline, so by default
 * launchd reports the agent as not loaded and SCM reports the service gone.
 */
const SETTLED_DEFAULTS: Record<string, Partial<CommandResult>> = {
	"launchctl bootout": { code: 3, stderr: "Boot-out failed: 3: No such process" },
	"sc.exe queryex": { code: 1060, stdout: "[SC] EnumQueryServicesStatus:OpenService FAILED 1060:" },
};

/**
 * Recording CommandRunner. `respond` maps a joined argv prefix to a result;
 * anything unmatched succeeds with empty output, except the
 * {@link SETTLED_DEFAULTS}. Never spawns a process.
 */
export function mockRunner(input: Record<string, Partial<CommandResult>> = {}): CommandRunner & {
	calls: string[][];
} {
	const respond = { ...SETTLED_DEFAULTS, ...input };
	const calls: string[][] = [];
	return {
		calls,
		async run(argv) {
			calls.push(argv);
			const joined = argv.join(" ");
			const match = Object.keys(respond)
				.filter((prefix) => joined.startsWith(prefix))
				.sort((a, b) => b.length - a.length)[0];
			const result = match === undefined ? {} : respond[match];
			return { code: 0, stdout: "", stderr: "", ...result };
		},
	};
}

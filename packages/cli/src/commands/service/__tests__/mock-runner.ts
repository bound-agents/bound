import type { CommandResult, CommandRunner } from "../manager";

/**
 * Recording CommandRunner. `respond` maps a joined argv prefix to a result;
 * anything unmatched succeeds with empty output. Never spawns a process.
 */
export function mockRunner(respond: Record<string, Partial<CommandResult>> = {}): CommandRunner & {
	calls: string[][];
} {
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

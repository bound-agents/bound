import { mkdirSync, writeFileSync } from "node:fs";
import type { AsyncAclRunner } from "../../../lib/data-dir-acl";
import type { CommandResult, CommandRunner } from "../manager";

export const OPERATOR_SID = "S-1-5-21-1004336348-1177238915-682003330-1001";

/**
 * Fake of the Windows commands behind the data directory protection: the
 * operator's SID, protected creation, access checks and the operator record.
 * Never spawns a process or touches a registry.
 */
export function fakeAclRunner(
	opts: {
		dirSd?: string;
		failCreate?: boolean;
		onCreate?: (staging: string) => void;
		failPrivateFile?: boolean;
		/** Runs once the empty protected file exists; gets its path and SDDL. */
		onPrivateFile?: (path: string, sddl: string) => void;
	} = {},
) {
	const calls: { command: string; args: readonly string[] }[] = [];
	const sd = `O:${OPERATOR_SID}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${OPERATOR_SID})`;
	const run: AsyncAclRunner = async (command, args, options) => {
		calls.push({ command, args });
		const env = options.env ?? {};
		const out = (...lines: string[]) => ({
			status: 0,
			stdout: `${lines.join("\r\n")}\r\n`,
			stderr: "",
		});
		if (/whoami\.exe$/i.test(command)) return out(`"HOST\\operator","${OPERATOR_SID}"`);
		if (/reg\.exe$/i.test(command)) {
			return args[0] === "add" ? out("") : { status: 1, stdout: "", stderr: "not found" };
		}
		if (env.BOUND_ACL_RESTRICT_DIR) {
			if (opts.failCreate) return { status: 1, stdout: "", stderr: "CreateDirectoryW failed: 5" };
			opts.onCreate?.(env.BOUND_ACL_RESTRICT_DIR);
			mkdirSync(env.BOUND_ACL_RESTRICT_DIR);
			return out("");
		}
		if (env.BOUND_ACL_PRIVATE_FILE) {
			if (opts.failPrivateFile) return { status: 1, stdout: "", stderr: "Access is denied." };
			writeFileSync(env.BOUND_ACL_PRIVATE_FILE, "", { flag: "wx" });
			opts.onPrivateFile?.(env.BOUND_ACL_PRIVATE_FILE, env.BOUND_ACL_PRIVATE_SDDL ?? "");
			return out("");
		}
		if (env.BOUND_ACL_LIST_DIR) return out("END");
		if (env.BOUND_ACL_SCAN_DIR) return out("SCAN-END");
		return out(`DIR:${opts.dirSd ?? sd}`, `PARENT:${sd}`);
	};
	return { run, calls };
}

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

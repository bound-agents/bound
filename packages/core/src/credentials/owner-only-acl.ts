/**
 * Windows owner-only ACLs for secret files (R-CS3). POSIX hosts restrict a
 * secret file with mode `0600`; NTFS ignores the mode bits, so on win32 the
 * file's DACL is rewritten to drop inherited ACEs and grant full control to
 * the current user's SID alone.
 */
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";

export interface AclCommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Runs a Windows system binary; injectable so tests run on every platform. */
export type AclCommandRunner = (command: string, args: readonly string[]) => AclCommandResult;

export interface OwnerOnlyAclDeps {
	platform?: NodeJS.Platform;
	run?: AclCommandRunner;
}

const defaultRunner: AclCommandRunner = (command, args) => {
	const result = spawnSync(command, [...args], { encoding: "utf8", windowsHide: true });
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error ? result.error.message : ""),
	};
};

const SID_REGEX = /^S-1-\d+(-\d+)+$/;

/** The current user's SID, parsed from `whoami /user /fo csv /nh` (`"DOMAIN\user","S-1-…"`). */
export function parseWhoamiUserSid(stdout: string): string | null {
	const line = stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!line) return null;
	const fields = line.match(/"([^"]*)"/g)?.map((f) => f.slice(1, -1)) ?? [];
	const sid = fields.at(-1);
	return sid && SID_REGEX.test(sid) ? sid : null;
}

function windowsSystem32Binary(name: string): string {
	return win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", name);
}

/**
 * On win32, replace `path`'s DACL with a single full-control ACE for the
 * current user (inheritance removed). Throws when the SID cannot be resolved or
 * `icacls` fails, so a caller persisting a secret fails closed rather than
 * leaving the file readable by inherited principals. No-op on other platforms.
 */
export function enforceOwnerOnlyAcl(path: string, deps: OwnerOnlyAclDeps = {}): void {
	const platform = deps.platform ?? process.platform;
	if (platform !== "win32") return;
	const run = deps.run ?? defaultRunner;
	const whoamiBin = windowsSystem32Binary("whoami.exe");
	const whoami = run(whoamiBin, ["/user", "/fo", "csv", "/nh"]);
	const sid = whoami.status === 0 ? parseWhoamiUserSid(whoami.stdout) : null;
	if (!sid) {
		throw new Error(
			`cannot resolve the current user's SID for an owner-only ACL on ${path}: ${whoami.stderr.trim() || `whoami exited ${whoami.status}`}`,
		);
	}
	const icaclsBin = windowsSystem32Binary("icacls.exe");
	const icacls = run(icaclsBin, [path, "/inheritance:r", "/grant:r", `*${sid}:(F)`]);
	if (icacls.status !== 0) {
		throw new Error(
			`icacls failed to set an owner-only ACL on ${path}: ${(icacls.stderr || icacls.stdout).trim() || `exit ${icacls.status}`}`,
		);
	}
}

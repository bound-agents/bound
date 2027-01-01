/**
 * Windows ACLs for secret files (R-CS3). POSIX hosts restrict a secret file
 * with mode `0600`; NTFS ignores the mode bits, so on win32 the file's DACL is
 * rewritten to drop inherited ACEs and name each account that needs the file:
 * the current user, Administrators, the Bound service and its recorded operator.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
	warn?: (message: string) => void;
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

/** The SID SCM gives `NT SERVICE\<name>` (what `sc showsid <name>` prints). */
export function serviceAccountSid(name: string): string {
	const digest = createHash("sha1").update(Buffer.from(name.toUpperCase(), "utf16le")).digest();
	const parts: number[] = [];
	for (let i = 0; i < 20; i += 4) parts.push(digest.readUInt32LE(i));
	return `S-1-5-80-${parts.join("-")}`;
}

/** The Windows service name; its account is `NT SERVICE\Bound`. */
export const BOUND_SERVICE_NAME = "Bound";

/**
 * The operator who installed the service. SCM creates this key with the
 * service and deletes it with `sc.exe delete`. Its inherited permissions let
 * only administrators write it, so the service account cannot name an operator.
 */
export const SERVICE_OPERATOR_KEY = `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${BOUND_SERVICE_NAME}\\Parameters`;
export const SERVICE_OPERATOR_VALUE = "DataDirOperator";
/**
 * The shape of a local, domain or Entra ID account SID, or SYSTEM. Well-known
 * groups such as Everyone or Users do not match; a domain or Entra ID group has
 * the same shape as an account and would.
 */
export const OPERATOR_SID_REGEX = /^S-1-(?:5-21(?:-\d+){4}|12-1(?:-\d+){4}|5-18)$/;

/** The operator record in `reg.exe query` output; null when absent or not an account SID. */
export function parseServiceOperator(stdout: string): { sid: string; fingerprint: string } | null {
	const value = /^[ \t]*DataDirOperator[ \t]+REG_SZ[ \t]+([^\s;]+);(\S+)[ \t]*$/m.exec(stdout);
	if (!value?.[1] || !value[2] || !OPERATOR_SID_REGEX.test(value[1])) return null;
	return { sid: value[1], fingerprint: value[2] };
}

/** Identifies a data directory in the operator record, by its path text. */
export function dataDirFingerprint(dir: string): string {
	const path = win32.resolve(dir).toLowerCase();
	let end = path.length;
	while (end > 0 && (path[end - 1] === "\\" || path[end - 1] === "/")) end--;
	return createHash("sha256").update(path.slice(0, end)).digest("hex");
}

const ADMINISTRATORS_SID = "S-1-5-32-544";

/**
 * What the Bound service and its operator need on a secret file the other one
 * wrote: read it, and delete it, because replacing a file by rename deletes the
 * old one and the service's Modify on the directory does not include deleting
 * its children.
 */
export const SERVICE_SECRET_FILE_RIGHTS = "(R,D)";

/**
 * On win32, replace `path`'s DACL (inheritance removed) with full control for
 * the current user and Administrators. Administrators keep access so an elevated
 * `bound service install` can still grant on a file the service wrote. Throws
 * when the SID cannot be resolved or `icacls` fails, so a caller persisting a
 * secret fails closed rather than leaving the file readable by inherited
 * principals.
 *
 * The service and its operator each get a grant on a file the other writes: with
 * inheritance removed, the grants on the directory never reach this file. The
 * service gets one only when its install record names this file's directory, so
 * it cannot read the key of another account's data directory. Without a record,
 * `bound service install` makes the grant on an existing file. A failed grant
 * only warns. No-op off Windows.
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
	const icacls = run(icaclsBin, [
		path,
		"/inheritance:r",
		"/grant:r",
		`*${sid}:(F)`,
		"/grant:r",
		`*${ADMINISTRATORS_SID}:(F)`,
	]);
	if (icacls.status !== 0) {
		throw new Error(
			`icacls failed to set an owner-only ACL on ${path}: ${(icacls.stderr || icacls.stdout).trim() || `exit ${icacls.status}`}`,
		);
	}
	const serviceSid = serviceAccountSid(BOUND_SERVICE_NAME);
	const query = run(windowsSystem32Binary("reg.exe"), [
		"query",
		SERVICE_OPERATOR_KEY,
		"/v",
		SERVICE_OPERATOR_VALUE,
	]);
	const record = query.status === 0 ? parseServiceOperator(query.stdout) : null;
	if (!record) return;
	if (sid !== serviceSid && record.fingerprint !== dataDirFingerprint(win32.dirname(path))) return;
	const other = sid === serviceSid ? record.sid : serviceSid;
	const granted = run(icaclsBin, [path, "/grant:r", `*${other}:${SERVICE_SECRET_FILE_RIGHTS}`]);
	if (granted.status !== 0) {
		const who = sid === serviceSid ? "the operator who installed the service" : "the Bound service";
		(deps.warn ?? console.warn)(
			`could not give ${who} access to ${path}: ${(granted.stderr || granted.stdout).trim() || `exit ${granted.status}`}`,
		);
	}
}

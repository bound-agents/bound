/**
 * Windows access check for the data directory (#872). The directory holds
 * `bound.db`, host keys, `vault.key` and replicated guest files; NTFS ignores
 * POSIX modes, so on win32 its security descriptor decides who can read them.
 *
 * - A data directory Bound creates is restricted (inheritance removed) to the
 *   current user, SYSTEM, Administrators and the `NT SERVICE\Bound` service
 *   SID, before Bound writes anything into it.
 * - An existing directory is only checked, never rewritten: a rewrite could
 *   lock out a service account or an operator.
 * - The check reads the directory's and its parent's security descriptors as
 *   SDDL, so every principal is a SID and localized names never reach the
 *   parser. An untrusted owner, a grant to another account, or another
 *   account's ability to delete or rename the directory through its parent
 *   makes it `exposed`. Any SDDL the parser does not fully understand, a
 *   missing owner, or a failed, slow or aborted check is `unknown`, never
 *   `private`. Nothing here throws.
 *
 * macOS and Linux are untouched: `prepareDataDir` only creates the directory.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { parseWhoamiUserSid } from "@bound/core";

interface AsyncAclResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface AclRunOptions {
	signal?: AbortSignal;
	/** Extra environment variables for the child; paths travel here, never in script text. */
	env?: Record<string, string>;
}

/** Runs a Windows system binary; injectable so tests run on every platform. */
export type AsyncAclRunner = (
	command: string,
	args: readonly string[],
	options: AclRunOptions,
) => Promise<AsyncAclResult>;

export interface DataDirAclDeps {
	platform?: NodeJS.Platform;
	run?: AsyncAclRunner;
	/** Per-step budget for the Windows commands; default 5s. */
	timeoutMs?: number;
	/** Aborts the check: no further step or warning runs and the child is killed. */
	signal?: AbortSignal;
}

export interface Finding {
	sid: string;
	/** `owner`: owns the directory; `directory`: granted on it; `parent`: can delete or rename it. */
	via: "owner" | "directory" | "parent";
	read: boolean;
	write: boolean;
}

export type DataDirAccessReport =
	| { status: "skipped" }
	| { status: "private" }
	| { status: "exposed"; userSid: string; findings: Finding[] }
	| { status: "unknown"; reason: string };

const DEFAULT_TIMEOUT_MS = 5_000;
const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const CREATOR_OWNER_SID = "S-1-3-0";
const OWNER_RIGHTS_SID = "S-1-3-4";
const SERVICE_NAME = "Bound";

/** SDDL two-letter aliases for well-known SIDs; any other alias is unparsed. */
const SID_ALIASES: Record<string, string> = {
	AC: "S-1-15-2-1",
	AN: "S-1-5-7",
	AU: "S-1-5-11",
	BA: "S-1-5-32-544",
	BG: "S-1-5-32-546",
	BO: "S-1-5-32-551",
	BU: "S-1-5-32-545",
	CG: "S-1-3-1",
	CO: "S-1-3-0",
	ED: "S-1-5-9",
	IU: "S-1-5-4",
	LS: "S-1-5-19",
	NO: "S-1-5-32-556",
	NS: "S-1-5-20",
	NU: "S-1-5-2",
	OW: "S-1-3-4",
	PS: "S-1-5-10",
	PU: "S-1-5-32-547",
	RC: "S-1-5-12",
	RD: "S-1-5-32-555",
	RU: "S-1-5-32-554",
	SO: "S-1-5-32-549",
	SU: "S-1-5-6",
	SY: "S-1-5-18",
	WD: "S-1-1-0",
	WR: "S-1-5-33",
};

/** SDDL access-right codes as file access masks; any other code is unparsed. */
const RIGHT_CODES: Record<string, number> = {
	GA: 0x10000000,
	GR: 0x80000000,
	GW: 0x40000000,
	GX: 0x20000000,
	FA: 0x1f01ff,
	FR: 0x120089,
	FW: 0x120116,
	FX: 0x1200a0,
	RC: 0x20000,
	SD: 0x10000,
	WD: 0x40000,
	WO: 0x80000,
	CC: 0x1,
	DC: 0x2,
	LC: 0x4,
	SW: 0x8,
	RP: 0x10,
	WP: 0x20,
	DT: 0x40,
	LO: 0x80,
	CR: 0x100,
};
const ACE_FLAGS = new Set(["OI", "CI", "NP", "IO", "ID", "SA", "FA"]);
/** Allow and deny ACEs only; object, conditional and callback ACEs are unparsed. */
const ACE_TYPES = new Set(["A", "D"]);

/** List folder / read data, or generic read or all. */
const READ_MASK = 0x1 | 0x80000000 | 0x10000000;
/** Add file or subfolder, delete, change permissions or owner, or generic write or all. */
const WRITE_MASK = 0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;
/** On the parent: delete child, or change its permissions or owner to grant that. */
const PARENT_REPLACE_MASK = 0x40 | 0x40000 | 0x80000 | 0x10000000;

/** The SID SCM gives `NT SERVICE\<name>` (what `sc showsid <name>` prints). */
export function serviceAccountSid(name: string): string {
	const digest = createHash("sha1").update(Buffer.from(name.toUpperCase(), "utf16le")).digest();
	const parts: number[] = [];
	for (let i = 0; i < 20; i += 4) parts.push(digest.readUInt32LE(i));
	return `S-1-5-80-${parts.join("-")}`;
}

interface Ace {
	type: string;
	flags: string;
	mask: number;
	sid: string;
}

export interface SecurityDescriptor {
	/** null when the SDDL names no owner. */
	owner: string | null;
	dacl: Ace[];
}

/** Domain-relative aliases (LA, DA, ...) Windows itself resolved for this host. */
type AliasMap = Readonly<Record<string, string>>;

function parseSid(token: string, aliases: AliasMap): string {
	if (/^S-1(-\d+)+$/.test(token)) return token;
	const sid = SID_ALIASES[token] ?? (Object.hasOwn(aliases, token) ? aliases[token] : undefined);
	if (!sid) throw new Error(`unrecognized SID ${JSON.stringify(token)} in SDDL`);
	return sid;
}

function parseMask(rights: string): number {
	if (/^0x[0-9a-f]+$/i.test(rights)) return Number.parseInt(rights.slice(2), 16) >>> 0;
	if (rights.length === 0 || rights.length % 2 !== 0) {
		throw new Error(`unrecognized access rights ${JSON.stringify(rights)} in SDDL`);
	}
	let mask = 0;
	for (let i = 0; i < rights.length; i += 2) {
		const bits = RIGHT_CODES[rights.slice(i, i + 2)];
		if (bits === undefined) {
			throw new Error(`unrecognized access rights ${JSON.stringify(rights)} in SDDL`);
		}
		mask |= bits;
	}
	return mask >>> 0;
}

function parseAce(body: string, aliases: AliasMap): Ace {
	const fields = body.split(";");
	const [type = "", flags = "", rights = "", objectGuid, inheritGuid, sid = ""] = fields;
	if (fields.length !== 6 || !ACE_TYPES.has(type) || objectGuid || inheritGuid) {
		throw new Error(`unsupported ACE (${body}) in SDDL`);
	}
	for (let i = 0; i < flags.length; i += 2) {
		if (!ACE_FLAGS.has(flags.slice(i, i + 2))) throw new Error(`unsupported ACE (${body}) in SDDL`);
	}
	return { type, flags, mask: parseMask(rights), sid: parseSid(sid, aliases) };
}

/**
 * Owner and DACL of an SDDL security descriptor. Throws on anything it does
 * not fully parse, so a caller can never mistake unread text for "private".
 * `aliases` adds domain-relative aliases such as `LA` (the local
 * Administrator account), as Windows resolved them on the host that printed
 * the SDDL; an alias neither table holds still throws.
 */
export function parseSddl(sddl: string, aliases: AliasMap = {}): SecurityDescriptor {
	let rest = sddl.trim();
	let owner: string | null = null;
	let dacl: Ace[] | null = null;
	while (rest.length > 0) {
		const section = /^([OGDS]):/.exec(rest);
		if (!section) throw new Error(`unparsed SDDL text ${JSON.stringify(rest.slice(0, 40))}`);
		const kind = section[1];
		rest = rest.slice(2);
		if (kind === "O" || kind === "G") {
			const token = /^(S-1(?:-\d+)+|[A-Z]{2})/.exec(rest)?.[1];
			if (!token) throw new Error(`unparsed SDDL ${kind}: field`);
			const sid = parseSid(token, aliases);
			if (kind === "O") owner = sid;
			rest = rest.slice(token.length);
			continue;
		}
		const flags = /^(?:P|AI|AR|NO_ACCESS_CONTROL)*/.exec(rest)?.[0] ?? "";
		rest = rest.slice(flags.length);
		const aces: Ace[] = [];
		for (let ace = /^\(([^()]*)\)/.exec(rest); ace; ace = /^\(([^()]*)\)/.exec(rest)) {
			// The SACL is only scanned: its entries never grant access.
			if (kind === "D") aces.push(parseAce(ace[1] ?? "", aliases));
			rest = rest.slice(ace[0].length);
		}
		if (kind === "D") {
			// A NULL DACL grants everyone full control.
			dacl = flags.includes("NO_ACCESS_CONTROL")
				? [{ type: "A", flags: "", mask: RIGHT_CODES.FA ?? 0, sid: "S-1-1-0" }]
				: aces;
		}
	}
	if (dacl === null) throw new Error("the security descriptor carries no DACL");
	return { owner, dacl };
}

/**
 * Principals other than the user, SYSTEM, Administrators and the service
 * account that own the directory, may read or write it (or what it inherits
 * to), or may delete or rename it through its parent. OWNER RIGHTS counts as
 * the actual owner; CREATOR OWNER, deny ACEs and AppContainer SIDs are
 * ignored. Throws when either descriptor names no owner.
 */
export function assessSecurity(
	dir: SecurityDescriptor,
	parent: SecurityDescriptor | null,
	allowed: { userSid: string; serviceSid: string },
): Finding[] {
	const trusted = new Set([allowed.userSid, allowed.serviceSid, SYSTEM_SID, ADMINISTRATORS_SID]);
	const trustedOwner = (sid: string) => trusted.has(sid) || sid === TRUSTED_INSTALLER_SID;
	if (!dir.owner) throw new Error("the data directory's owner is unknown");
	if (parent && !parent.owner) throw new Error("the parent directory's owner is unknown");
	const found = new Map<string, Finding>();
	const add = (f: Finding) => {
		const key = `${f.via}:${f.sid}`;
		const prior = found.get(key);
		if (prior) {
			prior.read ||= f.read;
			prior.write ||= f.write;
		} else found.set(key, f);
	};
	// An owner can always rewrite the DACL, so an untrusted one has full access.
	if (!trustedOwner(dir.owner)) add({ sid: dir.owner, via: "owner", read: true, write: true });
	for (const ace of dir.dacl) {
		if (ace.type !== "A" || ace.sid === CREATOR_OWNER_SID) continue;
		const sid = ace.sid === OWNER_RIGHTS_SID ? dir.owner : ace.sid;
		if (trusted.has(sid) || sid.startsWith("S-1-15-")) continue;
		const read = (ace.mask & READ_MASK) !== 0;
		const write = (ace.mask & WRITE_MASK) !== 0;
		if (read || write) add({ sid, via: "directory", read, write });
	}
	if (parent?.owner) {
		const parentOwner = parent.owner;
		if (!trustedOwner(parentOwner)) {
			add({ sid: parentOwner, via: "parent", read: false, write: true });
		}
		for (const ace of parent.dacl) {
			if (ace.type !== "A" || ace.flags.includes("IO") || ace.sid === CREATOR_OWNER_SID) continue;
			const sid = ace.sid === OWNER_RIGHTS_SID ? parentOwner : ace.sid;
			if (trustedOwner(sid) || sid.startsWith("S-1-15-")) continue;
			if ((ace.mask & PARENT_REPLACE_MASK) !== 0) {
				add({ sid, via: "parent", read: false, write: true });
			}
		}
	}
	return [...found.values()];
}

function windowsSystem32Binary(...parts: string[]): string {
	return win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}

/** The real runner: `execFile` with a timeout, killed when `options.signal` aborts. */
export function createAclRunner(timeoutMs: number): AsyncAclRunner {
	return (command, args, options) =>
		new Promise((resolve) => {
			execFile(
				command,
				[...args],
				{
					encoding: "utf8",
					windowsHide: true,
					timeout: timeoutMs,
					killSignal: "SIGKILL",
					...(options.signal && { signal: options.signal }),
					...(options.env && { env: { ...process.env, ...options.env } }),
				},
				(error, stdout, stderr) => {
					const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
					resolve({ status: code, stdout: stdout ?? "", stderr: stderr || error?.message || "" });
				},
			);
		});
}

class Aborted extends Error {}

/** Settles with `promise`, or rejects on timeout or abort. */
function bounded<T>(
	promise: Promise<T>,
	ms: number,
	what: string,
	signal: AbortSignal | undefined,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const stop = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
		timer.unref?.();
		onAbort = () => reject(new Aborted("aborted"));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([promise, stop]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function outputText(result: AsyncAclResult): string {
	return (result.stderr || result.stdout).trim() || `exit ${result.status}`;
}

interface Resolved {
	run: AsyncAclRunner;
	timeoutMs: number;
	signal: AbortSignal | undefined;
}

function resolveDeps(deps: DataDirAclDeps): Resolved {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return { run: deps.run ?? createAclRunner(timeoutMs), timeoutMs, signal: deps.signal };
}

/** One bounded command; checks the signal first. */
function step(
	r: Resolved,
	command: string,
	args: readonly string[],
	what: string,
	env?: Record<string, string>,
): Promise<AsyncAclResult> {
	if (r.signal?.aborted) return Promise.reject(new Aborted("aborted"));
	const options: AclRunOptions = { ...(r.signal && { signal: r.signal }), ...(env && { env }) };
	return bounded(r.run(command, args, options), r.timeoutMs, what, r.signal);
}

async function currentUserSid(r: Resolved): Promise<string> {
	const whoami = await step(
		r,
		windowsSystem32Binary("whoami.exe"),
		["/user", "/fo", "csv", "/nh"],
		"whoami",
	);
	const sid = whoami.status === 0 ? parseWhoamiUserSid(whoami.stdout) : null;
	if (!sid) throw new Error(`cannot resolve the current user's SID: ${outputText(whoami)}`);
	return sid;
}

/**
 * Domain-relative SDDL aliases. Get-Acl prints, for example, `LA` for the
 * local Administrator account (the elevated account on a CI runner); Windows
 * resolves each one here, and an alias it cannot resolve is left out.
 */
const DOMAIN_ALIASES = [
	"LA",
	"LG",
	"DA",
	"DD",
	"DU",
	"DC",
	"DG",
	"CA",
	"SA",
	"EA",
	"PA",
	"RS",
	"RO",
	"CN",
	"AP",
];

/** Reads the directory's and its parent's SDDL; both paths travel in the environment. */
const READ_SDDL_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"'DIR:' + (Get-Acl -LiteralPath $env:BOUND_ACL_DIR).Sddl",
	"if ($env:BOUND_ACL_PARENT) { 'PARENT:' + (Get-Acl -LiteralPath $env:BOUND_ACL_PARENT).Sddl }",
	`foreach ($a in ${DOMAIN_ALIASES.map((a) => `'${a}'`).join(",")}) { try { 'ALIAS:' + $a + '=' + (New-Object System.Security.Principal.SecurityIdentifier $a).Value } catch {} }`,
	// A caught lookup failure on the last alias still leaves $? false, and
	// `-Command` then exits 1. A Get-Acl failure stops the script before this.
	"exit 0",
].join("; ");

/** `ALIAS:LA=S-1-5-21-...-500` lines; anything malformed is dropped, leaving the alias unparsed. */
function aliasesFrom(lines: string[]): Record<string, string> {
	const aliases: Record<string, string> = {};
	for (const line of lines) {
		const m = /^ALIAS:([A-Z]{2})=(S-1(?:-\d+)+)$/.exec(line.trim());
		if (m?.[1] && m[2] && DOMAIN_ALIASES.includes(m[1])) aliases[m[1]] = m[2];
	}
	return aliases;
}

function parentOf(dir: string): string | null {
	const parent = win32.dirname(dir);
	return parent === dir ? null : parent;
}

async function assess(dir: string, r: Resolved, userSid: string): Promise<DataDirAccessReport> {
	const parent = parentOf(dir);
	const env: Record<string, string> = { BOUND_ACL_DIR: dir };
	if (parent) env.BOUND_ACL_PARENT = parent;
	const read = await step(
		r,
		windowsSystem32Binary("WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", READ_SDDL_SCRIPT],
		"Get-Acl",
		env,
	);
	if (read.status !== 0) throw new Error(`Get-Acl failed: ${outputText(read)}`);
	const lines = psLines(read.stdout);
	const dirSddl = lines.find((l) => l.startsWith("DIR:"))?.slice(4);
	const parentSddl = lines.find((l) => l.startsWith("PARENT:"))?.slice(7);
	if (dirSddl === undefined) throw new Error("Get-Acl printed no security descriptor");
	if (parent && parentSddl === undefined) {
		throw new Error("Get-Acl printed no security descriptor for the parent directory");
	}
	const aliases = aliasesFrom(lines);
	const findings = assessSecurity(
		parseSddl(dirSddl, aliases),
		parentSddl === undefined ? null : parseSddl(parentSddl, aliases),
		{ userSid, serviceSid: serviceAccountSid(SERVICE_NAME) },
	);
	return findings.length === 0 ? { status: "private" } : { status: "exposed", userSid, findings };
}

/** Who besides the trusted principals can reach `dir`; `skipped` off Windows. Never throws. */
export async function checkDataDirAccess(
	dir: string,
	deps: DataDirAclDeps = {},
): Promise<DataDirAccessReport> {
	if ((deps.platform ?? process.platform) !== "win32") return { status: "skipped" };
	const r = resolveDeps(deps);
	try {
		return await assess(dir, r, await currentUserSid(r));
	} catch (error) {
		return { status: "unknown", reason: errorText(error) };
	}
}

/**
 * The protected DACL a new data directory gets. Applied as SDDL, not through
 * icacls: icacls looks every `*SID` up and refuses the `NT SERVICE\Bound` SID
 * ("No mapping between account names and security IDs was done") until the
 * service is installed. Modify (0x1301bf) is what icacls `M` grants.
 */
export function restrictedDacl(userSid: string): string {
	const serviceSid = serviceAccountSid(SERVICE_NAME);
	const aces = [userSid, SYSTEM_SID, ADMINISTRATORS_SID].map((sid) => `(A;OICI;FA;;;${sid})`);
	if (userSid !== serviceSid) aces.push(`(A;OICI;0x1301bf;;;${serviceSid})`);
	return `D:PAI${aces.join("")}`;
}

/** Replaces only the DACL (owner untouched), protected from inheritance; inputs travel in the environment. */
const RESTRICT_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$s = New-Object System.Security.AccessControl.DirectorySecurity",
	"$s.SetSecurityDescriptorSddlForm($env:BOUND_ACL_RESTRICT_SDDL, 'Access')",
	"[IO.Directory]::SetAccessControl($env:BOUND_ACL_RESTRICT_DIR, $s)",
].join("; ");

/** A path icacls reads the same in both shells: no trailing backslash, `D:\.` for a root. */
function pastePath(dir: string): string {
	const trimmed = dir.replace(/[\\/]+$/, "");
	return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\.` : trimmed || dir;
}

/**
 * PowerShell single-quoted string. PowerShell ends one at ' and at U+2018-U+201B
 * alike; doubling escapes each. Typographic double quotes are plain text inside.
 */
function psQuote(s: string): string {
	return `'${s.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}

/** Paths Command Prompt would expand or end a quoted argument on. */
function cmdSafePath(path: string): boolean {
	return !/[%$`"]/.test(path);
}

/** Command Prompt and PowerShell forms of one command; cmd is null when unsafe there. */
function shellForms(dir: string, build: (quote: (s: string) => string) => string) {
	const path = pastePath(dir);
	const ps = build(psQuote);
	const cmd = cmdSafePath(path) ? build((s) => `"${s}"`) : null;
	return { cmd, ps, path };
}

/**
 * The printed fix: restrictedDacl() applied as SDDL, the way a new directory
 * is restricted. Not icacls `/grant`: icacls refuses the `NT SERVICE\Bound`
 * SID until the service is installed and then changes nothing, and leaving
 * the service grant to a second command would let a skipped step lock an
 * installed service out. Set-Acl, not `[IO.Directory]::SetAccessControl`,
 * which PowerShell 7 lacks. Only the DACL is replaced; Windows propagates it
 * to what inherits from the directory, while explicit entries on files inside
 * stay as they are.
 */
function restrictCommand(path: string, userSid: string): string {
	return `$s = New-Object System.Security.AccessControl.DirectorySecurity; $s.SetSecurityDescriptorSddlForm('${restrictedDacl(userSid)}', 'Access'); Set-Acl -LiteralPath ${psQuote(path)} -AclObject $s`;
}

function pasteHint(cmd: string | null, ps: string): string {
	return cmd ? `in Command Prompt: ${cmd}  or in PowerShell: ${ps}` : `in PowerShell: ${ps}`;
}

function describeFinding(f: Finding, parent: string): string {
	if (f.via === "owner") return `${f.sid} owns it and can change its permissions`;
	if (f.via === "parent") return `${f.sid} can delete or rename it through ${parent}`;
	return `${f.sid} (${[f.read ? "read" : "", f.write ? "write" : ""].filter(Boolean).join(", ")})`;
}

/** The operator-facing warning for a report; null when there is nothing to say. */
export function formatDataDirWarning(dir: string, report: DataDirAccessReport): string | null {
	if (report.status === "unknown") {
		const icacls = shellForms(dir, (q) => `icacls ${q(pastePath(dir))}`);
		const getAcl = shellForms(
			dir,
			(q) => `Get-Acl -LiteralPath ${q(pastePath(dir))} | Format-List`,
		);
		return `Could not check who can access the Bound data directory ${dir}, so whether other local users can read it is unknown (${report.reason}). Inspect it ${pasteHint(icacls.cmd, getAcl.ps)}`;
	}
	if (report.status !== "exposed") return null;
	const path = pastePath(dir);
	const parent = win32.dirname(path);
	const ownerFixNeeded = report.findings.some((f) => f.via === "owner");
	// The user's own SID always resolves, so icacls can set it as owner.
	const owner = shellForms(dir, (q) => `icacls ${q(path)} /setowner ${q(`*${report.userSid}`)}`);
	const fix = restrictCommand(path, report.userSid);
	const ps = ownerFixNeeded ? `${owner.ps}; ${fix}` : fix;
	const cmdFix = `powershell.exe -NoProfile -Command "${fix}"`;
	const cmd = owner.cmd === null ? null : ownerFixNeeded ? `${owner.cmd} && ${cmdFix}` : cmdFix;
	const parentNote = report.findings.some((f) => f.via === "parent")
		? ` Accounts that can delete or rename it through ${parent} can replace it; limit write access to ${parent} as well.`
		: "";
	return `Other local accounts can access the Bound data directory ${dir}, which holds the database, host keys and vault key: ${report.findings.map((f) => describeFinding(f, parent)).join("; ")}. Bound does not change permissions on an existing directory. To limit it to you, SYSTEM, Administrators and the Bound service, run from an elevated prompt ${pasteHint(cmd, ps)}.${parentNote}`;
}

export interface PrepareDataDirDeps extends DataDirAclDeps {
	warn?: (message: string) => void;
	/** Lists a directory's entry names; injectable so tests can fail it. */
	listDir?: (dir: string) => string[];
	/** How long a start waits for another start's unfinished data directory; default 3 steps. */
	waitMs?: number;
}

/** PowerShell 5.1 may open UTF-8 output with a byte order mark. */
function psLines(stdout: string): string[] {
	return stdout.replace(/^\uFEFF/, "").split(/\r?\n/);
}

/** Every entry name, hidden ones included; links and junctions are not followed. */
const LIST_NAMES_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"[Console]::OutputEncoding = [Text.Encoding]::UTF8",
	"Get-ChildItem -LiteralPath $env:BOUND_ACL_LIST_DIR -Force | ForEach-Object { 'NAME:' + $_.Name }",
	"'END'",
].join("; ");

async function listNames(dir: string, r: Resolved): Promise<string[]> {
	const listed = await step(
		r,
		windowsSystem32Binary("WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LIST_NAMES_SCRIPT],
		"listing the new data directory",
		{ BOUND_ACL_LIST_DIR: dir },
	);
	if (listed.status !== 0) throw new Error(outputText(listed));
	const lines = psLines(listed.stdout);
	if (!lines.includes("END")) throw new Error("the listing ended early");
	return lines.filter((l) => l.startsWith("NAME:")).map((l) => l.slice(5));
}

/**
 * A new data directory is built under `<dir>.bound-new-<id>` and renamed to
 * `dir` only once it is restricted and confirmed empty, so `dir` never names
 * a directory another account could have written into. A staging directory
 * left behind (a stop, a crash, a kill) is the quarantine: no later start or
 * `bound init` creates `dir` while one exists, and none is ever deleted for
 * the operator.
 */
const STAGING_MARK = ".bound-new-";

function pathExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function stagingDirsOf(dir: string): string[] {
	const parent = dirname(dir);
	const prefix = `${basename(dir)}${STAGING_MARK}`.toLowerCase();
	let names: string[];
	try {
		names = readdirSync(parent);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return names.filter((n) => n.toLowerCase().startsWith(prefix)).map((n) => join(parent, n));
}

type EntryKind = "link" | "file" | "directory" | "missing" | "unreadable";

/** What `path` itself is; links and junctions are never followed (Node reports a junction as a link). */
function entryKind(path: string): EntryKind {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return "link";
		return stat.isDirectory() ? "directory" : "file";
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
	}
}

/**
 * Win32 drops a trailing dot or space from each path component and refuses
 * control characters, so a command naming such a path would act on a
 * different entry, or none.
 */
function commandCanName(path: string): boolean {
	if ([...path].some((c) => c.charCodeAt(0) < 0x20)) return false;
	return !path.split(/[\\/]/).some((part) => part !== "." && part !== ".." && /[. ]$/.test(part));
}

/**
 * How to remove a staging entry, chosen by what it is now. Nothing printed
 * recurses through a link: Windows PowerShell 5.1's `Remove-Item -Recurse`
 * follows a junction and empties its target, so it is never used.
 * - A link or junction: `.Delete()` on the item itself, non-recursive, so it
 *   removes only the link. No cmd form: `rmdir` refuses a file link and `del`
 *   on a directory link deletes the files behind it.
 * - A file: `[IO.File]::Delete`, which refuses a directory. No cmd form: `del`
 *   on a path swapped for a junction deletes the files behind it.
 * - A directory: cmd's `rmdir /s /q`, which removes a reparse point without
 *   entering it, or a PowerShell walk that lists a directory only if it is
 *   not a reparse point and removes each reparse point with a non-recursive
 *   `[IO.Directory]::Delete`, the top-level one included. Not .NET
 *   Framework's `Directory.Delete(path, $true)`: it calls
 *   DeleteVolumeMountPoint on a nested junction and fails with "The parameter
 *   is incorrect". The PowerShell form never runs cmd, so `%` reaches no cmd
 *   parser; the cmd form is offered only when the path holds no `%`, `!`,
 *   `$`, backtick or `"`.
 * Anything else, or a path no command names exactly, gets no command.
 */
function removalHint(path: string): string {
	const kind = entryKind(path);
	const byHand = `inspect and remove ${JSON.stringify(path)} by hand; Bound cannot print a command for it that is certain to remove only that entry`;
	if (!commandCanName(path) || kind === "missing" || kind === "unreadable") return byHand;
	const forms = (build: (q: (s: string) => string) => string) => shellForms(path, build);
	if (kind === "link") {
		const { ps } = forms((q) => `(Get-Item -LiteralPath ${q(path)} -Force).Delete()`);
		return `remove the link itself, which leaves what it points to alone, in PowerShell: ${ps}`;
	}
	if (kind === "file") {
		return `remove it in PowerShell: ${forms((q) => `[IO.File]::Delete(${q(path)})`).ps}`;
	}
	const { ps } = forms((q) => `${REMOVE_TREE_PS} ${q(path)}`);
	const cmd = /[!]/.test(path) ? null : forms((q) => `rmdir /s /q ${q(path)}`).cmd;
	return `remove it ${pasteHint(cmd, ps)}`;
}

/**
 * Removes a directory tree; a reparse point (junction, link) is removed itself, never entered.
 * The function name avoids `r`, a built-in alias (Invoke-History) that outranks functions.
 */
const REMOVE_TREE_PS =
	"& { param($p) function Remove-StagingTree($d) { if (-not ([IO.File]::GetAttributes($d) -band 1024)) { foreach ($e in [IO.Directory]::GetFileSystemEntries($d)) { if ([IO.File]::GetAttributes($e) -band 16) { Remove-StagingTree $e } else { [IO.File]::Delete($e) } } }; [IO.Directory]::Delete($d) }; Remove-StagingTree $p }";

/** Entry names of a real directory; nothing behind a link is listed. */
function namesIn(dir: string): string[] {
	if (entryKind(dir) !== "directory") return [];
	try {
		const names = readdirSync(dir);
		// Swapped for a link while being read: what was listed is not its contents.
		return entryKind(dir) === "directory" ? names : [];
	} catch {
		return [];
	}
}

function quoted(names: string[]): string {
	return names.map((n) => JSON.stringify(n)).join(", ");
}

function leftoverMessage(dir: string, staging: string): string {
	const kind = entryKind(staging);
	const names = namesIn(staging);
	const contents =
		kind === "link"
			? "; it is a link or junction, and Bound did not look behind it"
			: kind === "file"
				? "; it is a file, not a directory"
				: names.length > 0
					? `; it holds ${quoted(names)}`
					: "";
	return `Bound stopped: the data directory ${dir} does not exist yet, and ${staging} is still being created by another Bound start or was left by one that stopped before finishing${contents}. Until its permissions were limited, other local accounts could place files in it, so Bound will not use it, and will not delete it for you. If no other Bound start is running, find out who created anything in it, then ${removalHint(staging)}, and start Bound again.`;
}

/** Throws if `staging` is no longer the directory Bound created. */
function ensureStillDirectory(staging: string): void {
	if (entryKind(staging) === "directory") return;
	throw new Error(
		`Bound stopped: the new data directory ${staging} was replaced, for example by a link or junction, before its permissions were limited. Bound did not look behind it. Bound will not start while it exists. Find out who replaced it, then ${removalHint(staging)}, and start Bound again.`,
	);
}

/**
 * Throws, naming them, if the new directory holds anything: nobody else
 * writes into a staging directory, so every entry, whoever owns it and
 * whatever it links to, may have been planted. The names checked are the
 * union of Node's and PowerShell's listings. Nothing is deleted.
 */
async function confirmEmpty(
	staging: string,
	r: Resolved,
	restrictError: string | null,
	listDir: (dir: string) => string[],
): Promise<void> {
	ensureStillDirectory(staging);
	let names: string[];
	try {
		names = [...listDir(staging)];
	} catch (error) {
		throw new Error(
			`Bound stopped: it cannot read the new data directory ${staging} to confirm nobody placed files in it before its permissions were limited (${errorText(error)}). Bound will not start while this directory exists. Find out why, then ${removalHint(staging)}, and start Bound again.`,
		);
	}
	let listError: string | null = null;
	try {
		for (const name of await listNames(staging, r)) if (!names.includes(name)) names.push(name);
	} catch (error) {
		// Aborting means this node is stopping; Node's listing still decides.
		if (!(error instanceof Aborted)) listError = errorText(error);
	}
	// Swapped for a link mid-listing: the names are not its contents.
	ensureStillDirectory(staging);
	if (names.length === 0 && !listError) return;
	const listNote = listError ? ` PowerShell could not list it (${listError}).` : "";
	const next = `Bound will not start while this directory exists. Find out who created its contents, then ${removalHint(staging)}, and start Bound again.`;
	if (names.length === 0) {
		throw new Error(
			`Bound stopped: it could not confirm that nobody placed files in the new data directory ${staging} before its permissions were limited.${listNote} ${next}`,
		);
	}
	const why = restrictError
		? `while limiting its permissions failed (${restrictError})`
		: "before its permissions were limited";
	throw new Error(
		`Bound stopped: entries appeared in the new data directory ${staging} ${why}: ${quoted(names)}.${listNote} Another local account may have placed them there, for example as a hard link to, or a moved-in copy of, a file it can still open. Bound did not open, trust or delete them. ${next}`,
	);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Windows: build, restrict and confirm a staging directory, then rename it to `dir`. */
async function createRestricted(
	dir: string,
	r: Resolved,
	deps: PrepareDataDirDeps,
	warn: (message: string) => void,
): Promise<{ created: boolean; userSid: string | null }> {
	const deadline = performance.now() + (deps.waitMs ?? r.timeoutMs * 3);
	for (;;) {
		if (pathExists(dir)) return { created: false, userSid: null };
		const [leftover] = stagingDirsOf(dir);
		if (!leftover) break;
		if (performance.now() >= deadline) throw new Error(leftoverMessage(dir, leftover));
		await sleep(25);
	}
	mkdirSync(dirname(dir), { recursive: true });
	const staging = `${dir}${STAGING_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
	mkdirSync(staging);
	let userSid: string | null = null;
	let restrictError: string | null = null;
	try {
		userSid = await currentUserSid(r);
		const restricted = await step(
			r,
			windowsSystem32Binary("WindowsPowerShell", "v1.0", "powershell.exe"),
			["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", RESTRICT_SCRIPT],
			"restricting the new data directory",
			{ BOUND_ACL_RESTRICT_DIR: staging, BOUND_ACL_RESTRICT_SDDL: restrictedDacl(userSid) },
		);
		if (restricted.status !== 0) throw new Error(outputText(restricted));
	} catch (error) {
		restrictError = errorText(error);
	}
	await confirmEmpty(staging, r, restrictError, deps.listDir ?? readdirSync);
	try {
		renameSync(staging, dir);
	} catch (error) {
		// Verified empty and ours, so removing it is safe.
		try {
			rmdirSync(staging);
		} catch {
			// The next start reports it.
		}
		// A concurrent start finished first.
		if (pathExists(dir)) return { created: false, userSid };
		throw new Error(
			`Bound stopped: it could not move the new data directory into place at ${dir} (${errorText(error)}).`,
		);
	}
	if (restrictError) {
		warn(
			`Bound could not restrict the new data directory ${dir}: ${restrictError}. Startup continues; the directory keeps the permissions it inherited.`,
		);
	}
	return { created: true, userSid };
}

/** Creates `dir`'s parents, then the leaf alone, so EEXIST means it already existed. */
function createLeaf(dir: string): boolean {
	mkdirSync(dirname(dir), { recursive: true });
	try {
		mkdirSync(dir);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

/**
 * Creates `dir` if needed. On Windows a new directory appears at `dir` only
 * after it is restricted (each step bounded by the timeout; a failure warns
 * and startup continues) and confirmed empty; otherwise this rejects, naming
 * what it found and how to recover, and keeps rejecting while the staging
 * directory remains. A start that finds another start's staging directory
 * waits up to `waitMs`, then rejects. An existing `dir`, including a dangling
 * link or junction, is never created or rewritten. The access check then
 * runs in the background: `report` settles later and never rejects.
 */
export async function prepareDataDir(
	dir: string,
	deps: PrepareDataDirDeps = {},
): Promise<{ created: boolean; report: Promise<DataDirAccessReport> }> {
	if ((deps.platform ?? process.platform) !== "win32") {
		return { created: createLeaf(dir), report: Promise.resolve({ status: "skipped" }) };
	}
	const r = resolveDeps(deps);
	const rawWarn = deps.warn ?? ((m: string) => console.warn(m));
	const warn = (message: string) => {
		if (r.signal?.aborted) return;
		try {
			rawWarn(message);
		} catch {
			// A closed logger must not turn into an unhandled rejection.
		}
	};
	const aborted: DataDirAccessReport = { status: "unknown", reason: "aborted" };
	if (r.signal?.aborted) return { created: false, report: Promise.resolve(aborted) };

	const { created, userSid } = await createRestricted(dir, r, deps, warn);

	const report = (async (): Promise<DataDirAccessReport> => {
		try {
			const result = await assess(dir, r, userSid ?? (await currentUserSid(r)));
			const message = formatDataDirWarning(dir, result);
			if (message) warn(message);
			return result;
		} catch (error) {
			if (r.signal?.aborted || error instanceof Aborted) return aborted;
			const result: DataDirAccessReport = { status: "unknown", reason: errorText(error) };
			warn(formatDataDirWarning(dir, result) ?? "");
			return result;
		}
	})();
	return { created, report };
}

/** `bound init`: on Windows, create, restrict and check the data directory; elsewhere nothing. */
export async function initDataDirAccess(dir: string, deps: PrepareDataDirDeps = {}): Promise<void> {
	if ((deps.platform ?? process.platform) !== "win32") return;
	await (
		await prepareDataDir(dir, deps)
	).report;
}

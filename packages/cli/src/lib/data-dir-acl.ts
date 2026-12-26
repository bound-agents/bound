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
 * - The check reads SDDL for the directory and its parent, then in a second,
 *   bounded step for its ancestors, files and config directory. An untrusted
 *   owner or grant, or another account's ability to replace an ancestor, makes
 *   it `exposed`. A failed first step is `unknown`; a second step that cannot
 *   finish keeps every finding and is never `private`.
 * - `bound service install` records the operator's SID, so a check made by the
 *   service account neither reports nor removes the operator's own access.
 *
 * macOS and Linux are untouched: `prepareDataDir` only creates the directory.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";
import { parseWhoamiUserSid } from "@bound/core";
import { isPidAlive } from "./pid.js";

interface AsyncAclResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface AclRunOptions {
	signal?: AbortSignal;
	/** Extra environment variables for the child; paths travel here, never in script text. */
	env?: Record<string, string>;
	/** Budget for this command, over the runner's default. */
	timeoutMs?: number;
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
	/** The config directory is a separate security boundary; absent when unknown to the caller. */
	configDir?: string;
	/** Budget for every Windows command; by default 5s, 30s for the deep scan and 60s to create. */
	timeoutMs?: number;
	/** Aborts the check: no further step or warning runs and the child is killed. */
	signal?: AbortSignal;
}

export interface Finding {
	sid: string;
	via: "owner" | "directory" | "parent" | "file" | "ancestor" | "config";
	path?: string;
	read: boolean;
	write: boolean;
}

export type DataDirAccessReport =
	| { status: "skipped" }
	| { status: "private" }
	| {
			status: "exposed";
			userSid: string;
			findings: Finding[];
			/** The operator recorded at service install, whose access a repair keeps. */
			operatorSid?: string;
			/** The service account checked and knows no operator, so no repair is safe to print. */
			operatorUnknown?: true;
			/** Further files carry the same exposing permissions as the reported ones. */
			moreFiles?: true;
			/** What the deep scan could not check. */
			incomplete?: string[];
	  }
	/** The directory and its parent are fine, but the deep scan did not finish. */
	| { status: "partial"; incomplete: string[] }
	| { status: "unknown"; reason: string };

const DEFAULT_TIMEOUT_MS = 5_000;
/** The deep scan reads one security descriptor per file. */
const SCAN_TIMEOUT_MS = 30_000;
/** Add-Type runs the C# compiler, which is slow on a cold or scanned machine. */
const CREATE_TIMEOUT_MS = 60_000;
/** An empty staging directory this old has no live creator, whatever its PID now names. */
const STAGING_OVERDUE_MS = 10 * 60_000;
/** Output kept from one command; past it the command is killed. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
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
/**
 * On the parent: delete child, rename or delete the parent itself, or change
 * its permissions or owner to grant either.
 */
const PARENT_REPLACE_MASK = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000;
/** A drive or share root cannot be renamed or deleted, so DELETE on it grants nothing. */
const ROOT_REPLACE_MASK = PARENT_REPLACE_MASK & ~0x10000;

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

interface Allowed {
	userSid: string;
	serviceSid: string;
	operatorSid?: string;
}

/**
 * Principals other than the user, the recorded operator, SYSTEM,
 * Administrators and the service account that own the directory, may read or
 * write it (or what it inherits to), or may delete or rename it through its
 * parent. OWNER RIGHTS counts as the actual owner; CREATOR OWNER, deny ACEs
 * and AppContainer SIDs are ignored. Throws when either descriptor names no
 * owner.
 */
export function assessSecurity(
	dir: SecurityDescriptor,
	parent: SecurityDescriptor | null,
	allowed: Allowed,
	parentIsRoot = false,
): Finding[] {
	const trusted = new Set([allowed.userSid, allowed.serviceSid, SYSTEM_SID, ADMINISTRATORS_SID]);
	if (allowed.operatorSid) trusted.add(allowed.operatorSid);
	const replaceMask = parentIsRoot ? ROOT_REPLACE_MASK : PARENT_REPLACE_MASK;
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
			if ((ace.mask & replaceMask) !== 0) {
				add({ sid, via: "parent", read: false, write: true });
			}
		}
	}
	return [...found.values()];
}

function windowsSystem32Binary(...parts: string[]): string {
	return win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...parts);
}

/** Why `execFile` failed, without echoing the command line and its script. */
function failureText(
	error: { killed?: boolean; code?: unknown; message: string },
	timeoutMs: number,
): string {
	if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
		return `the output passed ${MAX_OUTPUT_BYTES} bytes`;
	if (error.killed) return `timed out after ${timeoutMs}ms`;
	if (typeof error.code === "number") return `exit ${error.code}`;
	return error.message.startsWith("Command failed") ? "the command failed" : error.message;
}

/**
 * This process's environment plus `extra`, without PSModulePath in any case:
 * PowerShell 7 sets it to its own modules, which Windows PowerShell 5.1 cannot
 * load. Without it, 5.1 builds its default.
 */
function childEnv(extra: Record<string, string> | undefined): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries({ ...process.env, ...extra }).filter(
			([key]) => key.toLowerCase() !== "psmodulepath",
		),
	);
}

/**
 * The real runner: `execFile` with a timeout, killed when `options.signal`
 * aborts. A command that times out or prints too much still returns what it
 * printed first, with a non-zero status.
 */
export function createAclRunner(defaultTimeoutMs: number): AsyncAclRunner {
	return (command, args, options) =>
		new Promise((resolve) => {
			const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
			execFile(
				command,
				[...args],
				{
					encoding: "utf8",
					windowsHide: true,
					timeout: timeoutMs,
					killSignal: "SIGKILL",
					maxBuffer: MAX_OUTPUT_BYTES,
					...(options.signal && { signal: options.signal }),
					env: childEnv(options.env),
				},
				(error, stdout, stderr) => {
					const code = error && typeof error.code === "number" ? error.code : error ? 1 : 0;
					resolve({
						status: code,
						stdout: stdout ?? "",
						stderr: stderr || (error ? failureText(error, timeoutMs) : ""),
					});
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
	scanTimeoutMs: number;
	createTimeoutMs: number;
	signal: AbortSignal | undefined;
}

function resolveDeps(deps: DataDirAclDeps): Resolved {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return {
		run: deps.run ?? createAclRunner(timeoutMs),
		timeoutMs,
		scanTimeoutMs: deps.timeoutMs ?? SCAN_TIMEOUT_MS,
		createTimeoutMs: deps.timeoutMs ?? CREATE_TIMEOUT_MS,
		signal: deps.signal,
	};
}

/** One bounded command; checks the signal first. */
function step(
	r: Resolved,
	command: string,
	args: readonly string[],
	what: string,
	env?: Record<string, string>,
	timeoutMs: number = r.timeoutMs,
): Promise<AsyncAclResult> {
	if (r.signal?.aborted) return Promise.reject(new Aborted("aborted"));
	const options: AclRunOptions = {
		timeoutMs,
		...(r.signal && { signal: r.signal }),
		...(env && { env }),
	};
	// The runner kills the command at `timeoutMs` and returns its output so far;
	// this later limit only covers a runner that never settles.
	const backstop = timeoutMs + Math.min(timeoutMs, 1_000);
	return bounded(r.run(command, args, options), backstop, what, r.signal);
}

/** One bounded PowerShell script; its inputs travel in `env`. */
function powershell(
	r: Resolved,
	script: string,
	what: string,
	env: Record<string, string>,
	timeoutMs?: number,
): Promise<AsyncAclResult> {
	return step(
		r,
		windowsSystem32Binary("WindowsPowerShell", "v1.0", "powershell.exe"),
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
		what,
		env,
		timeoutMs,
	);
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
 * The operator who installed the service. SCM creates this key with the
 * service and deletes it with `sc.exe delete`. Its inherited permissions let
 * only administrators write it, so the service account cannot name an operator.
 */
const OPERATOR_KEY = `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${SERVICE_NAME}\\Parameters`;
const OPERATOR_VALUE = "DataDirOperator";
/**
 * The shape of a local, domain or Entra ID account SID, or SYSTEM. Well-known
 * groups such as Everyone or Users do not match; a domain or Entra ID group has
 * the same shape as an account and would.
 */
const OPERATOR_SID = /^S-1-(?:5-21(?:-\d+){4}|12-1(?:-\d+){4}|5-18)$/;

function dirFingerprint(dir: string): string {
	const path = win32
		.resolve(dir)
		.replace(/[\\/]+$/, "")
		.toLowerCase();
	return createHash("sha256").update(path).digest("hex");
}

interface Principals {
	userSid: string;
	operatorSid?: string;
	operatorUnknown?: true;
}

/**
 * The current account plus the recorded operator. The service account accepts
 * its own service's record; anyone else only one made for this directory.
 */
async function resolvePrincipals(dir: string, r: Resolved): Promise<Principals> {
	const userSid = await currentUserSid(r);
	const isService = userSid === serviceAccountSid(SERVICE_NAME);
	let recorded: { sid: string; fingerprint: string } | null = null;
	try {
		const query = await step(
			r,
			windowsSystem32Binary("reg.exe"),
			["query", OPERATOR_KEY, "/v", OPERATOR_VALUE],
			"reading the recorded operator",
		);
		const value = /^\s*DataDirOperator\s+REG_SZ\s+(\S+);(\S+)\s*$/m.exec(query.stdout);
		if (query.status === 0 && value?.[1] && value[2] && OPERATOR_SID.test(value[1]))
			recorded = { sid: value[1], fingerprint: value[2] };
	} catch (error) {
		if (error instanceof Aborted) throw error;
	}
	if (recorded && (isService || recorded.fingerprint === dirFingerprint(dir)))
		return recorded.sid === userSid ? { userSid } : { userSid, operatorSid: recorded.sid };
	return isService ? { userSid, operatorUnknown: true } : { userSid };
}

/**
 * Records the current account as the operator of `dir`, for later checks by the
 * service account. The service must exist. Returns why it failed, or null.
 */
export async function recordDataDirOperator(
	dir: string,
	deps: DataDirAclDeps = {},
): Promise<string | null> {
	if ((deps.platform ?? process.platform) !== "win32") return null;
	const r = resolveDeps(deps);
	try {
		const sid = await currentUserSid(r);
		if (!OPERATOR_SID.test(sid)) throw new Error(`${sid} is not an operator account`);
		const value = `${sid};${dirFingerprint(dir)}`;
		const added = await step(
			r,
			windowsSystem32Binary("reg.exe"),
			["add", OPERATOR_KEY, "/v", OPERATOR_VALUE, "/t", "REG_SZ", "/d", value, "/f"],
			"recording the operator",
		);
		if (added.status !== 0) throw new Error(outputText(added));
		return null;
	} catch (error) {
		return `could not record the installing operator (${errorText(error)}); access checks by the service will report your own access and print no repair command`;
	}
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

const ENCODE_PS =
	"function B64($t) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$t)) }";

/** Reads SDDL for the directory and its parent. A parent that cannot be read keeps the first line. */
const READ_SDDL_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"'DIR:' + (Get-Acl -LiteralPath $env:BOUND_ACL_DIR).Sddl",
	ENCODE_PS,
	"if ($env:BOUND_ACL_PARENT) { try { 'PARENT:' + (Get-Acl -LiteralPath $env:BOUND_ACL_PARENT).Sddl } catch { 'PARENT-FAIL:' + (B64 $_.Exception.Message) } }",
	`foreach ($a in ${DOMAIN_ALIASES.map((a) => `'${a}'`).join(",")}) { try { 'ALIAS:' + $a + '=' + (New-Object System.Security.Principal.SecurityIdentifier $a).Value } catch {} }`,
	"exit 0",
].join("; ");

/** Files printed per distinct security descriptor, and links or failures printed in all. */
const SCAN_SAMPLES = 20;
/** Distinct file security descriptors read before the scan stops. */
const SCAN_DISTINCT = 2_000;

/**
 * Reads SDDL for the config directory, the ancestors above the parent, and
 * everything inside the directory. It never enters a link or junction, and one
 * unreadable entry does not end it. Most files share one inherited descriptor,
 * so files past the samples of a descriptor are dropped, never a new
 * descriptor. A file deleted during the scan is skipped. It stops itself
 * before the caller's time limit.
 */
const SCAN_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$clock = [Diagnostics.Stopwatch]::StartNew()",
	"$limit = [int]$env:BOUND_ACL_SCAN_MS",
	"$seen = @{}",
	"$count = @{ LINK = 0; FAIL = 0 }",
	ENCODE_PS,
	"function Gone($p) { try { [void][IO.File]::GetAttributes($p); $false } catch [IO.FileNotFoundException] { $true } catch [IO.DirectoryNotFoundException] { $true } catch { $false } }",
	`function Fail($p, $m) { $count.FAIL++; if ($count.FAIL -le ${SCAN_SAMPLES}) { 'FAIL:' + (B64 $p) + ':' + (B64 $m) } }`,
	"function Emit($k, $p) { try { $k + ':' + (B64 $p) + ':' + (Get-Acl -LiteralPath $p).Sddl } catch { Fail $p $_.Exception.Message } }",
	`function EmitFile($p) { try { $s = (Get-Acl -LiteralPath $p).Sddl; $n = [int]$seen[$s] + 1; $seen[$s] = $n; if ($n -le ${SCAN_SAMPLES}) { 'FILE:' + (B64 $p) + ':' + $s } elseif ($n -eq ${SCAN_SAMPLES + 1}) { 'MORE:' + $s } } catch { if (-not (Gone $p)) { Fail $p $_.Exception.Message } } }`,
	"if ($env:BOUND_ACL_SCAN_CONFIG) { Emit 'CONFIG' $env:BOUND_ACL_SCAN_CONFIG }",
	"$up = if ($env:BOUND_ACL_SCAN_PARENT) { [IO.Directory]::GetParent($env:BOUND_ACL_SCAN_PARENT) } else { $null }",
	"while ($up) { Emit 'ANCESTOR' $up.FullName; $up = $up.Parent }",
	"$stop = ''",
	"$dirs = New-Object System.Collections.Stack",
	"$dirs.Push($env:BOUND_ACL_SCAN_DIR)",
	`while ($dirs.Count -gt 0 -and -not $stop) { $d = $dirs.Pop(); try { foreach ($e in [IO.Directory]::EnumerateFileSystemEntries($d)) { if ($clock.ElapsedMilliseconds -gt $limit) { $stop = 'time'; break }; if ($seen.Count -gt ${SCAN_DISTINCT}) { $stop = 'output'; break }; try { $a = [IO.File]::GetAttributes($e) } catch { if (-not (Gone $e)) { Fail $e $_.Exception.Message }; continue }; if ($a -band [IO.FileAttributes]::ReparsePoint) { $count.LINK++; if ($count.LINK -le ${SCAN_SAMPLES}) { 'LINK:' + (B64 $e) } } else { EmitFile $e; if ($a -band [IO.FileAttributes]::Directory) { $dirs.Push($e) } } } } catch { if (-not (Gone $d)) { Fail $d $_.Exception.Message } } }`,
	"if ($stop) { 'STOP:' + $stop }",
	"'SCAN-END'",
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

function isRoot(path: string): boolean {
	return parentOf(path) === null;
}

function decode(encoded: string): string {
	return Buffer.from(encoded, "base64").toString("utf8");
}

interface ScanResult {
	findings: Finding[];
	moreFiles: boolean;
	incomplete: string[];
}

/** Ancestors above the parent, files inside and the config directory. Rejects only when aborted. */
async function deepScan(
	dir: string,
	r: Resolved,
	directory: SecurityDescriptor,
	allowed: Allowed,
	aliases: AliasMap,
	configDir: string | undefined,
): Promise<ScanResult> {
	const out: ScanResult = { findings: [], moreFiles: false, incomplete: [] };
	let scan: AsyncAclResult;
	try {
		scan = await powershell(
			r,
			SCAN_SCRIPT,
			"the deep scan",
			{
				BOUND_ACL_SCAN_DIR: dir,
				BOUND_ACL_SCAN_PARENT: parentOf(dir) ?? "",
				BOUND_ACL_SCAN_CONFIG: configDir ?? "",
				BOUND_ACL_SCAN_MS: String(Math.floor(r.scanTimeoutMs * 0.7)),
			},
			r.scanTimeoutMs,
		);
	} catch (error) {
		if (error instanceof Aborted) throw error;
		out.incomplete.push(errorText(error));
		return out;
	}
	// A killed scan can end mid-line; text after the last line break is not a record.
	const lines = psLines(scan.stdout).slice(0, -1);
	for (const line of lines) {
		const [kind = "", first = ""] = line.split(":", 2);
		const rest = line.slice(kind.length + first.length + 2);
		if (kind === "LINK") {
			out.incomplete.push(`${decode(first)} is a link or junction and was not followed`);
		} else if (kind === "FAIL") {
			out.incomplete.push(`${decode(first)}: ${decode(rest)}`);
		} else if (kind === "STOP") {
			out.incomplete.push(
				first === "time"
					? "the scan reached its time limit"
					: "the files have too many different permissions to list",
			);
		} else if (kind === "MORE") {
			try {
				const sd = parseSddl(line.slice("MORE:".length), aliases);
				if (assessSecurity(sd, null, allowed).length > 0) out.moreFiles = true;
			} catch {
				// The sampled files with this descriptor are already reported as unread.
			}
		} else if (kind === "FILE" || kind === "ANCESTOR" || kind === "CONFIG") {
			const path = decode(first);
			try {
				const sd = parseSddl(rest, aliases);
				if (kind === "ANCESTOR") {
					for (const f of assessSecurity(directory, sd, allowed, isRoot(path)))
						if (f.via === "parent") out.findings.push({ ...f, via: "ancestor", path });
				} else {
					const via = kind === "CONFIG" ? "config" : "file";
					for (const f of assessSecurity(sd, null, allowed)) out.findings.push({ ...f, via, path });
				}
			} catch (error) {
				out.incomplete.push(`${path}: ${errorText(error)}`);
			}
		}
	}
	if (scan.status !== 0) out.incomplete.push(outputText(scan).slice(0, 500));
	else if (!lines.includes("SCAN-END")) out.incomplete.push("the scan ended early");
	return out;
}

async function assess(
	dir: string,
	r: Resolved,
	who: Principals,
	configDir?: string,
): Promise<DataDirAccessReport> {
	const parent = parentOf(dir);
	const read = await powershell(r, READ_SDDL_SCRIPT, "Get-Acl", {
		BOUND_ACL_DIR: dir,
		BOUND_ACL_PARENT: parent ?? "",
	});
	if (read.status !== 0) throw new Error(`Get-Acl failed: ${outputText(read)}`);
	const lines = psLines(read.stdout);
	const dirSddl = lines.find((l) => l.startsWith("DIR:"))?.slice(4);
	if (dirSddl === undefined) throw new Error("Get-Acl printed no security descriptor");
	const aliases = aliasesFrom(lines);
	const allowed: Allowed = {
		userSid: who.userSid,
		serviceSid: serviceAccountSid(SERVICE_NAME),
		...(who.operatorSid && { operatorSid: who.operatorSid }),
	};
	const directory = parseSddl(dirSddl, aliases);
	const findings = assessSecurity(directory, null, allowed);

	let parentProblem: string | null = null;
	if (parent) {
		try {
			const parentSddl = lines.find((l) => l.startsWith("PARENT:"))?.slice(7);
			if (parentSddl === undefined) {
				const failure = lines.find((l) => l.startsWith("PARENT-FAIL:"))?.slice(12);
				throw new Error(
					failure
						? `Get-Acl failed for the parent directory: ${decode(failure)}`
						: "Get-Acl printed no security descriptor for the parent directory",
				);
			}
			const sd = parseSddl(parentSddl, aliases);
			for (const f of assessSecurity(directory, sd, allowed, isRoot(parent)))
				if (f.via === "parent") findings.push(f);
		} catch (error) {
			parentProblem = errorText(error);
		}
	}

	const scan = await deepScan(dir, r, directory, allowed, aliases, configDir);
	findings.push(...scan.findings);
	if (findings.length === 0) {
		if (parentProblem) throw new Error(parentProblem);
		return scan.incomplete.length === 0
			? { status: "private" }
			: { status: "partial", incomplete: scan.incomplete };
	}
	const incomplete = parentProblem ? [parentProblem, ...scan.incomplete] : scan.incomplete;
	return {
		status: "exposed",
		userSid: who.userSid,
		findings,
		...(who.operatorSid && { operatorSid: who.operatorSid }),
		...(who.operatorUnknown && { operatorUnknown: true }),
		...(scan.moreFiles && { moreFiles: true }),
		...(incomplete.length > 0 && { incomplete }),
	};
}

/** Who besides the trusted principals can reach `dir`; `skipped` off Windows. Never throws. */
export async function checkDataDirAccess(
	dir: string,
	deps: DataDirAclDeps = {},
): Promise<DataDirAccessReport> {
	if ((deps.platform ?? process.platform) !== "win32") return { status: "skipped" };
	const r = resolveDeps(deps);
	try {
		return await assess(dir, r, await resolvePrincipals(dir, r), deps.configDir);
	} catch (error) {
		return { status: "unknown", reason: errorText(error) };
	}
}

/**
 * The protected DACL a new data directory gets. Applied as SDDL, not through
 * icacls: icacls looks every `*SID` up and refuses the `NT SERVICE\Bound` SID
 * ("No mapping between account names and security IDs was done") until the
 * service is installed. Modify (0x1301bf) is what icacls `M` grants. A
 * recorded operator other than the current account keeps full access.
 */
export function restrictedDacl(userSid: string, operatorSid?: string): string {
	const serviceSid = serviceAccountSid(SERVICE_NAME);
	const full = new Set([userSid, SYSTEM_SID, ADMINISTRATORS_SID]);
	if (operatorSid) full.add(operatorSid);
	const aces = [...full].map((sid) => `(A;OICI;FA;;;${sid})`);
	if (userSid !== serviceSid) aces.push(`(A;OICI;0x1301bf;;;${serviceSid})`);
	return `D:PAI${aces.join("")}`;
}

/**
 * CreateDirectoryW accepts SECURITY_ATTRIBUTES on the creation call and refuses
 * EEXIST. The struct size and error code are read in C#: Windows PowerShell
 * binds `SizeOf([T])` to the generic overload and fails (KB 2909958), and can
 * overwrite the last error before a script reads it.
 */
const CREATE_DIRECTORY_CS = [
	"using System; using System.Runtime.InteropServices;",
	"[StructLayout(LayoutKind.Sequential)] public struct BoundSecurityAttributes { public int nLength; public IntPtr lpSecurityDescriptor; [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle; }",
	"public static class BoundNative {",
	'[DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true, EntryPoint="CreateDirectoryW")] [return: MarshalAs(UnmanagedType.Bool)] static extern bool CreateDirectoryW(string path, ref BoundSecurityAttributes attributes);',
	"public static int Create(string path, byte[] descriptor) { IntPtr p = Marshal.AllocHGlobal(descriptor.Length); try { Marshal.Copy(descriptor, 0, p, descriptor.Length); BoundSecurityAttributes a = new BoundSecurityAttributes(); a.nLength = Marshal.SizeOf(typeof(BoundSecurityAttributes)); a.lpSecurityDescriptor = p; return CreateDirectoryW(path, ref a) ? 0 : Marshal.GetLastWin32Error(); } finally { Marshal.FreeHGlobal(p); } }",
	"}",
].join(" ");

const RESTRICT_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	`Add-Type -TypeDefinition '${CREATE_DIRECTORY_CS}'`,
	"$s = New-Object System.Security.AccessControl.DirectorySecurity",
	"$s.SetSecurityDescriptorSddlForm($env:BOUND_ACL_RESTRICT_SDDL, 'Access')",
	"$code = [BoundNative]::Create($env:BOUND_ACL_RESTRICT_DIR, $s.GetSecurityDescriptorBinaryForm())",
	"if ($code -ne 0) { throw ('CreateDirectoryW failed: ' + $code) }",
	"exit 0",
].join("; ");

/** This FileStream constructor passes the access list to the call that creates the file, and CreateNew refuses an existing one. */
const PRIVATE_FILE_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$s = New-Object System.Security.AccessControl.FileSecurity",
	"$s.SetSecurityDescriptorSddlForm($env:BOUND_ACL_PRIVATE_SDDL, 'Access')",
	"$f = New-Object System.IO.FileStream($env:BOUND_ACL_PRIVATE_FILE, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $s)",
	"$f.Dispose()",
	"exit 0",
].join("; ");

/**
 * Windows: creates `path` empty, readable from the start only by the current
 * account, SYSTEM, Administrators and the Bound service. Throws if it exists or
 * cannot be created.
 */
export async function createPrivateFile(path: string, deps: DataDirAclDeps = {}): Promise<void> {
	const r = resolveDeps(deps);
	const full = new Set([await currentUserSid(r), SYSTEM_SID, ADMINISTRATORS_SID]);
	const aces = [...full].map((sid) => `(A;;FA;;;${sid})`).join("");
	const env = {
		BOUND_ACL_PRIVATE_FILE: path,
		BOUND_ACL_PRIVATE_SDDL: `D:P${aces}(A;;FR;;;${serviceAccountSid(SERVICE_NAME)})`,
	};
	const what = "creating a protected file";
	// Install stops if this fails, so a slow machine gets the longer creation limit.
	const created = await powershell(r, PRIVATE_FILE_SCRIPT, what, env, r.createTimeoutMs);
	if (created.status !== 0) {
		throw new Error(`creating a protected file failed: ${outputText(created)}`);
	}
}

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
	return !/[%!$`\"]/.test(path);
}

/** Command Prompt and PowerShell forms of one command; cmd is null when unsafe there. */
function shellForms(dir: string, build: (quote: (s: string) => string) => string) {
	const path = pastePath(dir);
	const ps = build(psQuote);
	const cmd = cmdSafePath(path) ? build((s) => `"${s}"`) : null;
	return { cmd, ps, path };
}

/** The printed fix changes the DACL on an existing directory, retaining its SACL and owner. */
function restrictCommand(path: string, dacl: string): string {
	const quoted = psQuote(path);
	return `$i = Get-Item -LiteralPath ${quoted} -Force; if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a link or junction' }; $s = Get-Acl -LiteralPath ${quoted} -Audit; $s.SetSecurityDescriptorSddlForm('${dacl}', 'Access'); Set-Acl -LiteralPath ${quoted} -AclObject $s`;
}

function pasteHint(cmd: string | null, ps: string): string {
	return cmd ? `in Command Prompt: ${cmd}  or in PowerShell: ${ps}` : `in PowerShell: ${ps}`;
}

function describeFinding(f: Finding, parent: string): string {
	if (f.via === "owner") return `${f.sid} owns it and can change its permissions`;
	if (f.via === "parent") return `${f.sid} can delete or rename it through ${parent}`;
	if (f.via === "ancestor") return `${f.sid} can replace a path above it through ${f.path}`;
	const rights = [f.read ? "read" : "", f.write ? "write" : ""].filter(Boolean).join(", ");
	if (f.via === "file" || f.via === "config") return `${f.sid} (${rights}) on ${f.via} ${f.path}`;
	return `${f.sid} (${rights})`;
}

/** Files, and unchecked items, named in one warning. */
const MAX_LISTED_FILES = 10;
const MAX_LISTED_PROBLEMS = 5;

function listProblems(problems: string[]): string {
	const more = problems.length - MAX_LISTED_PROBLEMS;
	return `${problems.slice(0, MAX_LISTED_PROBLEMS).join("; ")}${more > 0 ? `; and ${more} more` : ""}`;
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
	if (report.status === "partial") {
		return `The Bound data directory ${dir} itself is limited to trusted accounts, but the check of its files, ancestors and config directory was not complete, so whether other local users can reach those is unknown: ${listProblems(report.incomplete)}.`;
	}
	if (report.status !== "exposed") return null;
	const path = pastePath(dir);
	const parent = win32.dirname(path);
	const ownerFixNeeded = report.findings.some((f) => f.via === "owner");
	// Check for a reparse point before the optional owner change as well as before Set-Acl.
	const quoted = psQuote(path);
	const guard = `if ((Get-Item -LiteralPath ${quoted} -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a link or junction' }`;
	const ownerSid = report.operatorSid ?? report.userSid;
	const owner = shellForms(dir, (q) => `icacls ${q(path)} /setowner ${q(`*${ownerSid}`)}`);
	const fix = restrictCommand(path, restrictedDacl(report.userSid, report.operatorSid));
	const ps = ownerFixNeeded
		? `${guard}; ${owner.ps}; if ($LASTEXITCODE -ne 0) { throw 'Changing the owner failed' }; ${fix}`
		: fix;
	const cmdFix = `powershell.exe -NoProfile -Command "${fix}"`;
	// cmd's separate owner command cannot safely guard a replaced junction.
	const cmd = ownerFixNeeded ? null : cmdSafePath(path) ? cmdFix : null;
	const parentNote = report.findings.some((f) => f.via === "parent")
		? ` Accounts that can delete or rename it through ${parent} can replace it; limit write access to ${parent} as well.`
		: "";
	const scopeNote = report.findings.some((f) => ["file", "ancestor", "config"].includes(f.via))
		? " This command repairs only the data directory itself; inspect and protect each reported file, ancestor, or config directory separately."
		: "";
	const files = report.findings.filter((f) => f.via === "file");
	const listed = [
		...report.findings.filter((f) => f.via !== "file"),
		...files.slice(0, MAX_LISTED_FILES),
	].map((f) => describeFinding(f, parent));
	if (files.length > MAX_LISTED_FILES)
		listed.push(`and ${files.length - MAX_LISTED_FILES} more file entries`);
	const moreNote = report.moreFiles ? " Other files have the same permissions." : "";
	const incompleteNote = report.incomplete?.length
		? ` The check was not complete: ${listProblems(report.incomplete)}.`
		: "";
	const intro = `Other local accounts can access the Bound data directory ${dir}, which holds the database, host keys and vault key: ${listed.join("; ")}.${moreNote}${incompleteNote} Bound does not change permissions on an existing directory.${parentNote}`;
	if (report.operatorUnknown) {
		return `${intro} The Bound service made this check and has no record of the operator who installed it, so an account listed here may be your own. Bound prints no repair command, because it could remove your access. Run \`bound service install\` again from an elevated terminal as the operator to record your account.`;
	}
	// The command comes last, so it can be copied to the end of the message.
	return `${intro}${scopeNote} To limit it to ${report.operatorSid ? "the installing operator" : "you"}, SYSTEM, Administrators and the Bound service, run from an elevated prompt ${pasteHint(cmd, ps)}`;
}

export interface PrepareDataDirDeps extends DataDirAclDeps {
	warn?: (message: string) => void;
	/** Lists a directory's entry names; injectable so tests can fail it. */
	listDir?: (dir: string) => string[];
	/** How long a start waits for another start's unfinished data directory; default one creation. */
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
	const listed = await powershell(r, LIST_NAMES_SCRIPT, "listing the new data directory", {
		BOUND_ACL_LIST_DIR: dir,
	});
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
 * `bound init` creates `dir` while one exists. The only one Bound removes is an
 * empty directory it named itself whose creator is gone, so a killed creation
 * does not block every later start; anything holding an entry stays.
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

/**
 * Removes `staging` if it is an empty directory named by a Bound start that has
 * exited or is long overdue. `rmdir` never recurses and fails on any entry, so
 * nothing planted is deleted, and it never enters a junction.
 */
function clearAbandoned(staging: string): boolean {
	const name = staging.slice(staging.lastIndexOf(STAGING_MARK) + STAGING_MARK.length);
	const pid = /^(\d+)-[0-9a-f]{8}$/.exec(name)?.[1];
	if (!pid || entryKind(staging) !== "directory") return false;
	try {
		const overdue = Date.now() - lstatSync(staging).mtimeMs > STAGING_OVERDUE_MS;
		if (!overdue && isPidAlive(Number(pid))) return false;
		rmdirSync(staging);
		return true;
	} catch {
		return false;
	}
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

/*
 * A leftover staging directory is never offered a recursive removal command:
 * another account could replace it with a junction after the warning. A link
 * or plain file gets a non-recursive, type-specific PowerShell command; an
 * unnameable path gets manual inspection guidance.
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
	// A directory may be replaced after this warning. Never print a recursive
	// deletion command for a path another account can still change.
	return `isolate it from other writers, inspect ${JSON.stringify(path)} and remove it manually only after confirming its identity and contents`;
}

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
	return `Bound stopped: the data directory ${dir} does not exist yet, and ${staging} is still being created by another Bound start or was left by one that stopped before finishing${contents}. Bound cannot trust a leftover staging entry or anything another account may have moved into it, and will not use it. A later start may remove it if it is an empty directory; Bound never deletes one that holds anything. If no other Bound start is running, find out who created anything in it, then ${removalHint(staging)}, and start Bound again.`;
}

/** Throws if `staging` is no longer the directory Bound created. */
function ensureStillDirectory(staging: string): void {
	if (entryKind(staging) === "directory") return;
	throw new Error(
		`Bound stopped: the new data directory ${staging} was replaced, for example by a link or junction, before its permissions were limited. Bound did not look behind it. Bound will not start while it exists. Find out who replaced it, then ${removalHint(staging)}, and start Bound again.`,
	);
}

/**
 * Rejects anything in the newly created staging directory. Even with a final
 * DACL at creation, a trusted process or account able to replace a parent
 * could have moved in a file or hard link. Check both Node and PowerShell
 * listings; do not open or delete the entries.
 */
async function confirmEmpty(
	staging: string,
	r: Resolved,
	listDir: (dir: string) => string[],
): Promise<void> {
	ensureStillDirectory(staging);
	let names: string[];
	try {
		names = [...listDir(staging)];
	} catch (error) {
		throw new Error(
			`Bound stopped: it cannot read the new data directory ${staging} to confirm it is empty (${errorText(error)}). Bound will not start while this directory exists. Find out why, then ${removalHint(staging)}, and start Bound again.`,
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
			`Bound stopped: it could not confirm that the new data directory ${staging} is empty.${listNote} ${next}`,
		);
	}
	throw new Error(
		`Bound stopped: entries appeared in the new data directory ${staging} after protected creation: ${quoted(names)}.${listNote} Another local account may have moved in a file or hard-linked one it can still open. Bound did not open, trust or delete them. ${next}`,
	);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Windows: create a restricted staging directory, confirm empty, then rename it to `dir`. */
async function createRestricted(
	dir: string,
	r: Resolved,
	deps: PrepareDataDirDeps,
): Promise<{ created: boolean; who: Principals | null }> {
	const deadline = performance.now() + (deps.waitMs ?? r.createTimeoutMs + r.timeoutMs * 2);
	for (;;) {
		if (pathExists(dir)) return { created: false, who: null };
		const leftover = stagingDirsOf(dir).find((s) => !clearAbandoned(s));
		if (!leftover) break;
		if (performance.now() >= deadline) throw new Error(leftoverMessage(dir, leftover));
		await sleep(25);
	}
	mkdirSync(dirname(dir), { recursive: true });
	const staging = `${dir}${STAGING_MARK}${process.pid}-${randomBytes(4).toString("hex")}`;
	const who = await resolvePrincipals(dir, r);
	try {
		const restricted = await powershell(
			r,
			RESTRICT_SCRIPT,
			"creating the protected data directory",
			{
				BOUND_ACL_RESTRICT_DIR: staging,
				BOUND_ACL_RESTRICT_SDDL: restrictedDacl(who.userSid, who.operatorSid),
			},
			r.createTimeoutMs,
		);
		if (restricted.status !== 0) throw new Error(outputText(restricted));
	} catch (error) {
		// The command may have made the directory before it was killed. Only an empty
		// one goes; a later start clears one that appears after this.
		try {
			rmdirSync(staging);
		} catch {
			// Absent, or it holds something: the next start reports it.
		}
		if (error instanceof Aborted) throw error;
		throw new Error(`creating the protected data directory failed: ${errorText(error)}`);
	}
	await confirmEmpty(staging, r, deps.listDir ?? readdirSync);
	try {
		renameSync(staging, dir);
	} catch (error) {
		// Verified empty and ours, so removing it is safe.
		try {
			rmdirSync(staging);
		} catch {
			// The next start reports it.
		}
		if (pathExists(dir)) return { created: false, who };
		throw new Error(
			`Bound stopped: it could not move the new data directory into place at ${dir} (${errorText(error)}).`,
		);
	}
	return { created: true, who };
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
 * Creates `dir` if needed. Windows creates the staging directory with its
 * final DACL in the CreateDirectoryW call, confirms it is empty, then renames
 * it into place. A failed creation stops startup; a leftover staging entry
 * that is not empty blocks later starts until an operator removes it. Existing
 * directories are never rewritten. The access report runs in the background
 * and never rejects.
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

	const { created, who } = await createRestricted(dir, r, deps);

	const report = (async (): Promise<DataDirAccessReport> => {
		try {
			const principals = who ?? (await resolvePrincipals(dir, r));
			const result = await assess(dir, r, principals, deps.configDir);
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

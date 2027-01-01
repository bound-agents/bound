import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { serviceAccountSid } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type AclRunOptions,
	type AsyncAclRunner,
	assessSecurity,
	checkDataDirAccess,
	createAclRunner,
	formatDataDirWarning,
	initDataDirAccess,
	parseSddl,
	prepareDataDir,
	recordDataDirOperator,
	restrictedDacl,
} from "../data-dir-acl";

const USER = "S-1-5-21-1004336348-1177238915-682003330-1001";
const OTHER_USER = "S-1-5-21-1004336348-1177238915-682003330-1002";
const BOUND_SERVICE = serviceAccountSid("Bound");
const SYSTEM32 = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const ICACLS = win32.join(SYSTEM32, "icacls.exe");
const POWERSHELL = win32.join(SYSTEM32, "WindowsPowerShell", "v1.0", "powershell.exe");
const TRUSTED_ACES = `(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${USER})`;
/** A data dir under the user profile: owned by the user, user + SYSTEM + Administrators. */
const PRIVATE_SD = `O:${USER}G:${USER}D:PAI${TRUSTED_ACES}`;
/** The user profile folder the data dir sits in. */
const PARENT_SD = `O:${USER}G:${USER}D:PAI${TRUSTED_ACES}`;
/** What a folder created directly under C:\ inherits: Users read + create, Authenticated Users modify. */
const ROOT_CHILD_DACL =
	"D:AI(A;OICIID;FA;;;BA)(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;BU)(A;CIID;DC;;;BU)(A;OICIIOID;SDGXGWGR;;;AU)(A;ID;0x1301bf;;;AU)";
/** C:\ itself: TrustedInstaller owns it, Authenticated Users may only add subfolders. */
const DRIVE_ROOT_SD =
	"O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SYD:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)(A;;LC;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;OICIIO;GA;;;CO)";

interface Call {
	command: string;
	args: readonly string[];
	options: AclRunOptions;
}

interface FakeOptions {
	whoami?: { status: number; stdout?: string; stderr?: string };
	/** SDDL the fake security read prints for the directory and its parent, or a failure. */
	dirSd?: string;
	parentSd?: string;
	read?: { status: number; stdout?: string; stderr: string };
	restrict?: { status: number; stderr: string };
	restrictDelayMs?: number;
	hang?: boolean;
	hangRead?: boolean;
	hangRestrict?: boolean;
	throws?: boolean;
	/** Runs when the restriction starts, before it hangs, fails or succeeds; gets the path restricted. */
	onRestrict?: (target: string) => void;
	/** Owner SID the fake listing reports for each non-link entry; default the user. */
	listOwner?: string;
	/** Text the fake PowerShell prints first, e.g. a byte order mark. */
	listPrefix?: string;
	/** Replaces the fake listing's result. */
	list?: { status: number; stdout?: string; stderr: string };
	/** Lines the fake security read prints after the SDDL. */
	aliasLines?: string[];
	/** Lines the fake deep scan prints before its end marker. */
	extraLines?: string[];
	/** Replaces the fake deep scan's result. */
	scan?: { status: number; stdout: string; stderr: string };
	hangScan?: boolean;
	/** What `reg.exe query` prints for the operator record; absent means no record. */
	operatorRecord?: string;
}

/** The restriction step: PowerShell applying SDDL to the staging directory. */
const isRestrict = (c: Call) => c.options.env?.BOUND_ACL_RESTRICT_DIR !== undefined;

const never = () => new Promise<never>(() => {});

function fakeRunner(opts: FakeOptions = {}) {
	const calls: Call[] = [];
	const done: string[] = [];
	const run: AsyncAclRunner = async (command, args, options) => {
		calls.push({ command, args, options });
		if (opts.throws) throw new Error("spawn ENOENT");
		if (opts.hang) return never();
		if (/whoami\.exe$/i.test(command)) {
			const w = opts.whoami ?? { status: 0, stdout: `"DESKTOP\\user","${USER}"\r\n` };
			return { status: w.status, stdout: w.stdout ?? "", stderr: w.stderr ?? "" };
		}
		if (/reg\.exe$/i.test(command)) {
			if (!opts.operatorRecord) return { status: 1, stdout: "", stderr: "not found" };
			const line = `    DataDirOperator    REG_SZ    ${opts.operatorRecord}`;
			return { status: 0, stdout: `\r\nHKEY_LOCAL_MACHINE\\...\r\n${line}\r\n\r\n`, stderr: "" };
		}
		if (options.env?.BOUND_ACL_SCAN_DIR) {
			if (opts.hangScan) return never();
			if (opts.scan) return opts.scan;
			const lines = [...(opts.extraLines ?? []), "SCAN-END"];
			return { status: 0, stdout: `${lines.join("\r\n")}\r\n`, stderr: "" };
		}
		const restrictTarget = options.env?.BOUND_ACL_RESTRICT_DIR;
		if (/powershell\.exe$/i.test(command) && restrictTarget === undefined) {
			const listDir = options.env?.BOUND_ACL_LIST_DIR;
			if (listDir) {
				if (opts.list) return { stdout: "", ...opts.list };
				const lines = readdirSync(listDir).map((name) => `NAME:${name}`);
				const stdout = `${opts.listPrefix ?? ""}${[...lines, "END"].join("\r\n")}\r\n`;
				return { status: 0, stdout, stderr: "" };
			}
			if (opts.hangRead) return never();
			if (opts.read) return { stdout: "", ...opts.read };
			const lines = [`${opts.listPrefix ?? ""}DIR:${opts.dirSd ?? PRIVATE_SD}`];
			if (options.env?.BOUND_ACL_PARENT) lines.push(`PARENT:${opts.parentSd ?? PARENT_SD}`);
			lines.push(...(opts.aliasLines ?? []));
			return { status: 0, stdout: `${lines.join("\r\n")}\r\n`, stderr: "" };
		}
		const target = restrictTarget ?? args[0] ?? "";
		if (restrictTarget !== undefined && !existsSync(target)) mkdirSync(target);
		opts.onRestrict?.(target);
		if (opts.hangRestrict) return never();
		if (opts.restrictDelayMs) await Bun.sleep(opts.restrictDelayMs);
		done.push("restrict");
		const r = opts.restrict ?? { status: 0, stderr: "" };
		return { status: r.status, stdout: "", stderr: r.stderr };
	};
	return { run, calls, done };
}

describe("serviceAccountSid", () => {
	it("derives the virtual account SID the way SCM does (sc showsid)", () => {
		expect(serviceAccountSid("TrustedInstaller")).toBe(
			"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
		);
		expect(BOUND_SERVICE).toMatch(/^S-1-5-80(-\d+){5}$/);
	});
});

/** Get-Acl output from a windows-2022 runner (CI run 51789991698): it names the elevated account LA. */
const RUNNER_DOMAIN = "S-1-5-21-1415638094-3867127699-1520483032";
const RUNNER_ADMIN = `${RUNNER_DOMAIN}-500`;
const RUNNER_SDDL = `O:LAG:${RUNNER_DOMAIN}-513D:(A;OICIID;FA;;;SY)(A;OICIID;FA;;;BA)(A;OICIID;FA;;;LA)`;
/** Not runner output: a protected parent written in the same alias form. */
const RUNNER_PARENT_SDDL = `O:LAG:${RUNNER_DOMAIN}-513D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;LA)`;

describe("domain-relative SDDL aliases from a real runner", () => {
	it("resolves LA only through the alias table Windows printed", () => {
		expect(() => parseSddl(RUNNER_SDDL)).toThrow('unrecognized SID "LA" in SDDL');
		const sd = parseSddl(RUNNER_SDDL, { LA: RUNNER_ADMIN });
		expect(sd.owner).toBe(RUNNER_ADMIN);
		expect(sd.dacl.map((a) => a.sid)).toEqual(["S-1-5-18", "S-1-5-32-544", RUNNER_ADMIN]);
	});

	const runnerCheck = (aliasLines: string[]) =>
		checkDataDirAccess("C:\\bound\\data", {
			platform: "win32",
			run: fakeRunner({
				whoami: { status: 0, stdout: `"HOST\\operator","${RUNNER_ADMIN}"\r\n` },
				dirSd: RUNNER_SDDL,
				parentSd: RUNNER_PARENT_SDDL,
				aliasLines,
			}).run,
		});

	it("reads the elevated runner account's own directory as private", async () => {
		expect(await runnerCheck([`ALIAS:LA=${RUNNER_ADMIN}`])).toEqual({ status: "private" });
	});

	it("stays unknown when Windows printed no SID for the alias, or a malformed one", async () => {
		for (const lines of [
			[],
			["ALIAS:LA="],
			["ALIAS:LA=Administrator"],
			[`ALIAS:XX=${RUNNER_ADMIN}`],
		]) {
			expect(await runnerCheck(lines), JSON.stringify(lines)).toEqual({
				status: "unknown",
				reason: 'unrecognized SID "LA" in SDDL',
			});
		}
	});

	it("ends both security reads with exit 0, after the reads that must be able to fail them", async () => {
		const { run, calls } = fakeRunner();
		await checkDataDirAccess("C:\\d", { platform: "win32", run });
		const script = calls.find((c) => c.options.env?.BOUND_ACL_DIR)?.args.at(-1) ?? "";
		expect(script).toStartWith("$ErrorActionPreference = 'Stop'; 'DIR:' + (Get-Acl ");
		expect(script).toEndWith("catch {} }; exit 0");
		const scan = calls.find((c) => c.options.env?.BOUND_ACL_SCAN_DIR)?.args.at(-1) ?? "";
		expect(scan).toEndWith("'SCAN-END'; exit 0");
	});
	it("clears an inherited parent variable at the drive root", async () => {
		const { run, calls } = fakeRunner();
		await checkDataDirAccess("C:\\", { platform: "win32", run });
		expect(calls.find((c) => c.options.env?.BOUND_ACL_DIR)?.options.env?.BOUND_ACL_PARENT).toBe("");
	});

	it("still reports another account the alias table does not make trusted", async () => {
		const report = await checkDataDirAccess("C:\\d", {
			platform: "win32",
			run: fakeRunner({
				dirSd: `O:${USER}D:PAI${TRUSTED_ACES}(A;OICI;FR;;;LA)`,
				aliasLines: [`ALIAS:LA=${RUNNER_ADMIN}`],
			}).run,
		});
		expect(report).toEqual({
			status: "exposed",
			userSid: USER,
			findings: [{ sid: RUNNER_ADMIN, via: "directory", read: true, write: false }],
		});
	});
});

describe("restrictedDacl", () => {
	it("grants the uninstalled service SID by SDDL, never through an icacls name lookup", () => {
		// icacls refused this SID on the runner, leaving the directory inherited.
		const dacl = restrictedDacl(RUNNER_ADMIN);
		expect(dacl).toBe(
			`D:PAI(A;OICI;FA;;;${RUNNER_ADMIN})(A;OICI;FA;;;S-1-5-18)(A;OICI;FA;;;S-1-5-32-544)(A;OICI;0x1301bf;;;${BOUND_SERVICE})`,
		);
		const sd = parseSddl(`O:${RUNNER_ADMIN}${dacl}`);
		expect(assessSecurity(sd, null, { userSid: RUNNER_ADMIN, serviceSid: BOUND_SERVICE })).toEqual(
			[],
		);
	});
});

describe("parseSddl", () => {
	it("reads the owner and the DACL's ACEs with well-known aliases resolved", () => {
		const sd = parseSddl(`O:BAG:SY${ROOT_CHILD_DACL}`);
		expect(sd.owner).toBe("S-1-5-32-544");
		expect(sd.dacl.map((a) => [a.type, a.sid])).toEqual([
			["A", "S-1-5-32-544"],
			["A", "S-1-5-18"],
			["A", "S-1-5-32-545"],
			["A", "S-1-5-32-545"],
			["A", "S-1-5-11"],
			["A", "S-1-5-11"],
		]);
	});
	it("reads an owner SID and a missing owner", () => {
		expect(parseSddl(PRIVATE_SD).owner).toBe(USER);
		expect(parseSddl(`D:PAI${TRUSTED_ACES}`).owner).toBeNull();
	});
	it("reads a NULL DACL as everyone with full control", () => {
		expect(parseSddl(`O:${USER}D:NO_ACCESS_CONTROL`).dacl).toEqual([
			{ type: "A", flags: "", mask: 0x1f01ff, sid: "S-1-1-0" },
		]);
	});
	it("reads an empty DACL as no entries", () => {
		expect(parseSddl(`O:${USER}D:P`).dacl).toEqual([]);
		expect(parseSddl(`O:${USER}D:`).dacl).toEqual([]);
	});
	it("distinguishes the WD and WO right codes from the WD alias", () => {
		expect(parseSddl(`O:${USER}D:(A;;WD;;;WD)(A;;WO;;;BU)`).dacl).toEqual([
			{ type: "A", flags: "", mask: 0x40000, sid: "S-1-1-0" },
			{ type: "A", flags: "", mask: 0x80000, sid: "S-1-5-32-545" },
		]);
	});
	it("ignores a trailing SACL it can scan", () => {
		expect(parseSddl(`${PRIVATE_SD}S:(ML;;NW;;;LW)`).dacl).toHaveLength(3);
	});
	it("throws on anything it cannot fully parse", () => {
		const bad = [
			"garbage",
			`O:${USER}`,
			`O:${USER}D:PAI${TRUSTED_ACES}junk`,
			`O:${USER}D:(XA;;FA;;;WD;(Member_of {SID(BA)}))`,
			`O:${USER}D:(ZA;;FA;;;WD;)`,
			`O:${USER}D:(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;WD)`,
			`O:${USER}D:(A;;ZZ;;;WD)`,
			`O:${USER}D:(A;;F;;;WD)`,
			`O:${USER}D:(A;;FA;;;XX)`,
			`O:${USER}D:(A;QQ;FA;;;WD)`,
			`O:XXD:${TRUSTED_ACES}`,
		];
		for (const sddl of bad) expect(() => parseSddl(sddl), sddl).toThrow();
	});
});

describe("assessSecurity", () => {
	const allowed = { userSid: USER, serviceSid: BOUND_SERVICE };
	const parent = parseSddl(PARENT_SD);
	it("treats the user, SYSTEM, Administrators and the service account as allowed", () => {
		const sd = parseSddl(`${PRIVATE_SD}(A;OICI;0x1301bf;;;${BOUND_SERVICE})(A;OICIIO;FA;;;CO)`);
		expect(assessSecurity(sd, parent, allowed)).toEqual([]);
	});
	it("reports other principals with what they can do", () => {
		expect(assessSecurity(parseSddl(`O:${USER}${ROOT_CHILD_DACL}`), parent, allowed)).toEqual([
			{ sid: "S-1-5-32-545", via: "directory", read: true, write: true },
			{ sid: "S-1-5-11", via: "directory", read: true, write: true },
		]);
		const sd = parseSddl(`${PRIVATE_SD}(A;OICI;FR;;;${OTHER_USER})(A;;FA;;;WD)`);
		expect(assessSecurity(sd, parent, allowed)).toEqual([
			{ sid: OTHER_USER, via: "directory", read: true, write: false },
			{ sid: "S-1-1-0", via: "directory", read: true, write: true },
		]);
	});
	it("counts WRITE_DAC or WRITE_OWNER alone as write", () => {
		const sd = parseSddl(`${PRIVATE_SD}(A;;WD;;;WD)(A;;WO;;;BU)`);
		expect(assessSecurity(sd, parent, allowed)).toEqual([
			{ sid: "S-1-1-0", via: "directory", read: false, write: true },
			{ sid: "S-1-5-32-545", via: "directory", read: false, write: true },
		]);
	});
	it("ignores deny ACEs, traverse-only grants and AppContainer SIDs", () => {
		const sd = parseSddl(`${PRIVATE_SD}(D;OICI;FA;;;BU)(A;;0x100020;;;BU)(A;OICI;FR;;;S-1-15-2-1)`);
		expect(assessSecurity(sd, parent, allowed)).toEqual([]);
	});
	it("reports an untrusted owner as able to write, even with a private DACL", () => {
		const sd = parseSddl(`O:${OTHER_USER}D:PAI${TRUSTED_ACES}`);
		expect(assessSecurity(sd, parent, allowed)).toEqual([
			{ sid: OTHER_USER, via: "owner", read: true, write: true },
		]);
	});
	it("counts OWNER RIGHTS entries against the actual owner", () => {
		const trustedOwner = parseSddl(`${PRIVATE_SD}(A;OICI;FA;;;OW)`);
		expect(assessSecurity(trustedOwner, parent, allowed)).toEqual([]);
		const otherOwner = parseSddl(`O:${OTHER_USER}D:PAI${TRUSTED_ACES}(A;OICI;FR;;;OW)`);
		expect(assessSecurity(otherOwner, parent, allowed)).toEqual([
			{ sid: OTHER_USER, via: "owner", read: true, write: true },
			{ sid: OTHER_USER, via: "directory", read: true, write: false },
		]);
	});
	it("reports accounts that can delete or rename the directory through its parent", () => {
		const sd = parseSddl(PRIVATE_SD);
		// DT (delete child) and WRITE_DAC replace it; DC/LC (add file, add subfolder) do not.
		const loose = parseSddl(`${PARENT_SD}(A;;DT;;;BU)(A;;DCLC;;;BG)(A;OICIIO;FA;;;AU)(A;;WD;;;IU)`);
		expect(assessSecurity(sd, loose, allowed)).toEqual([
			{ sid: "S-1-5-32-545", via: "parent", read: false, write: true },
			{ sid: "S-1-5-4", via: "parent", read: false, write: true },
		]);
		const foreign = parseSddl(`O:${OTHER_USER}D:PAI${TRUSTED_ACES}`);
		expect(assessSecurity(sd, foreign, allowed)).toEqual([
			{ sid: OTHER_USER, via: "parent", read: false, write: true },
		]);
	});
	it("reports an account that can rename the parent itself", () => {
		const sd = parseSddl(PRIVATE_SD);
		for (const rights of ["SD", "0x1301bf"]) {
			const loose = parseSddl(`${PARENT_SD}(A;;${rights};;;BU)`);
			expect(assessSecurity(sd, loose, allowed), rights).toEqual([
				{ sid: "S-1-5-32-545", via: "parent", read: false, write: true },
			]);
		}
	});
	it("accepts a drive root parent owned by TrustedInstaller", () => {
		const sd = parseSddl(PRIVATE_SD);
		expect(assessSecurity(sd, parseSddl(DRIVE_ROOT_SD), allowed)).toEqual([]);
	});
	it("throws when an owner is missing", () => {
		expect(() => assessSecurity(parseSddl(`D:PAI${TRUSTED_ACES}`), parent, allowed)).toThrow();
		expect(() => assessSecurity(parseSddl(PRIVATE_SD), parseSddl("D:P"), allowed)).toThrow();
	});
});
describe("checkDataDirAccess", () => {
	it("does nothing off Windows", async () => {
		const { run, calls } = fakeRunner();
		expect(await checkDataDirAccess("/srv/bound/data", { platform: "linux", run })).toEqual({
			status: "skipped",
		});
		expect(await checkDataDirAccess("/srv/bound/data", { platform: "darwin", run })).toEqual({
			status: "skipped",
		});
		expect(calls).toEqual([]);
	});
	it("reports a private directory by SID, reading it and its parent", async () => {
		const { run, calls } = fakeRunner();
		const report = await checkDataDirAccess("C:\\bound\\data", { platform: "win32", run });
		expect(report).toEqual({ status: "private" });
		expect(calls.map((c) => c.command.split("\\").at(-1))).toEqual([
			"whoami.exe",
			"reg.exe",
			"powershell.exe",
			"powershell.exe",
		]);
		// The path travels in the environment, never inside the script text.
		expect(calls[2]?.options.env).toEqual({
			BOUND_ACL_DIR: "C:\\bound\\data",
			BOUND_ACL_PARENT: "C:\\bound",
		});
		expect(calls[3]?.options.env).toMatchObject({
			BOUND_ACL_SCAN_DIR: "C:\\bound\\data",
			BOUND_ACL_SCAN_PARENT: "C:\\bound",
			BOUND_ACL_SCAN_CONFIG: "",
		});
		for (const c of calls) expect(c.args.join(" ")).not.toContain("C:\\bound");
	});

	it("reports an explicitly readable file, a replaceable ancestor and an exposed config directory", async () => {
		const { run, calls } = fakeRunner({
			extraLines: [
				`FILE:${Buffer.from("C:\\bound\\data\\vault.key").toString("base64")}:O:${USER}D:PAI(A;;FR;;;BU)`,
				`ANCESTOR:${Buffer.from("C:\\").toString("base64")}:O:${USER}D:PAI(A;;DT;;;BU)`,
				`CONFIG:${Buffer.from("C:\\bound\\config").toString("base64")}:O:${USER}D:PAI(A;;FR;;;BU)`,
			],
		});
		const report = await checkDataDirAccess("C:\\bound\\data", {
			platform: "win32",
			run,
			configDir: "C:\\bound\\config",
		});
		const scan = calls.find((c) => c.options.env?.BOUND_ACL_SCAN_DIR);
		expect(scan?.options.env?.BOUND_ACL_SCAN_CONFIG).toBe("C:\\bound\\config");
		expect(report.status).toBe("exposed");
		if (report.status === "exposed") {
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "file", path: "C:\\bound\\data\\vault.key" }),
			);
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "ancestor", path: "C:\\" }),
			);
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "config", path: "C:\\bound\\config" }),
			);
		}
	});
	it("identifies accounts by SID on a non-English system", async () => {
		// German Windows: localized account names never reach the parser.
		const { run } = fakeRunner({
			whoami: { status: 0, stdout: `"MEIN-PC\\Jürgen Müller","${USER}"\r\n` },
			dirSd: `${PRIVATE_SD}(A;OICI;0x1200a9;;;BU)`,
		});
		const report = await checkDataDirAccess("D:\\Daten\\bound", { platform: "win32", run });
		expect(report).toEqual({
			status: "exposed",
			userSid: USER,
			findings: [{ sid: "S-1-5-32-545", via: "directory", read: true, write: false }],
		});
		const message = formatDataDirWarning("D:\\Daten\\bound", report) ?? "";
		expect(message).toContain("S-1-5-32-545");
		expect(message).not.toContain("Jürgen");
	});

	it("reads empty and NULL DACLs", async () => {
		const empty = fakeRunner({ dirSd: `O:${USER}D:P` });
		expect(await checkDataDirAccess("C:\\b\\d", { platform: "win32", run: empty.run })).toEqual({
			status: "private",
		});
		const nul = fakeRunner({ dirSd: `O:${USER}D:NO_ACCESS_CONTROL` });
		const report = await checkDataDirAccess("C:\\b\\d", { platform: "win32", run: nul.run });
		expect(report.status === "exposed" && report.findings).toEqual([
			{ sid: "S-1-1-0", via: "directory", read: true, write: true },
		]);
		const foreign = fakeRunner({ dirSd: `O:${OTHER_USER}D:P` });
		expect(
			(await checkDataDirAccess("C:\\b\\d", { platform: "win32", run: foreign.run })).status,
		).toBe("exposed");
	});

	it("reports unknown, never private, for a missing owner or unparsed SDDL", async () => {
		const sds = [
			`D:PAI${TRUSTED_ACES}`,
			`${PRIVATE_SD}(XA;;FA;;;WD;(Member_of {SID(BA)}))`,
			`${PRIVATE_SD}(A;;ZZ;;;WD)`,
			`${PRIVATE_SD}(A;;FA;;;XX)`,
			`${PRIVATE_SD} trailing`,
		];
		for (const dirSd of sds) {
			const { run } = fakeRunner({ dirSd });
			const report = await checkDataDirAccess("C:\\b\\d", { platform: "win32", run });
			expect(report.status, dirSd).toBe("unknown");
		}
		const { run } = fakeRunner({ parentSd: "D:P" });
		expect((await checkDataDirAccess("C:\\b\\d", { platform: "win32", run })).status).toBe(
			"unknown",
		);
	});

	it("reports unknown, never private, when a command fails, throws or hangs", async () => {
		const cases: FakeOptions[] = [
			{ whoami: { status: 1, stderr: "Zugriff verweigert" } },
			{ read: { status: 1, stderr: "Zugriff verweigert" } },
			{ read: { status: 0, stdout: "Erfolgreich", stderr: "" } },
			{ throws: true },
			{ hang: true },
		];
		for (const opts of cases) {
			const { run } = fakeRunner(opts);
			const report = await checkDataDirAccess("C:\\bound\\data", {
				platform: "win32",
				run,
				timeoutMs: 50,
			});
			expect(report.status).toBe("unknown");
		}
	});
});

const b64 = (text: string) => Buffer.from(text).toString("base64");

describe("deep scan failures", () => {
	const DIR = "C:\\bound\\data";
	const check = (opts: FakeOptions, timeoutMs = 50) =>
		checkDataDirAccess(DIR, { platform: "win32", run: fakeRunner(opts).run, timeoutMs });
	const exposedDir = `${PRIVATE_SD}(A;OICI;0x1200a9;;;BU)`;
	const usersRead = { sid: "S-1-5-32-545", via: "directory", read: true, write: false };
	const link = `LINK:${b64(`${DIR}\\cache`)}`;
	const fileLine = (name: string) =>
		`FILE:${b64(`${DIR}\\${name}`)}:O:${USER}D:PAI(A;;FR;;;${OTHER_USER})`;

	it("keeps the directory finding and the repair when the scan meets a link, fails or hangs", async () => {
		const cases: FakeOptions[] = [
			{ extraLines: [link] },
			{ scan: { status: 1, stdout: "", stderr: "maxBuffer length exceeded" } },
			{ hangScan: true },
			{ extraLines: [`FAIL:${b64(`${DIR}\\x`)}:${b64("Access is denied")}`] },
			{ extraLines: ["STOP:time"] },
			{ extraLines: [`FILE:${b64(`${DIR}\\x`)}:O:${USER}D:(A;;ZZ;;;WD)`] },
		];
		for (const opts of cases) {
			const report = await check({ ...opts, dirSd: exposedDir });
			const seen = JSON.stringify([opts, report]);
			expect(report.status, seen).toBe("exposed");
			if (report.status !== "exposed") continue;
			expect(report.findings, seen).toEqual([usersRead] as typeof report.findings);
			expect(report.incomplete?.length, seen).toBe(1);
			const message = formatDataDirWarning(DIR, report) ?? "";
			expect(message).toContain("Set-Acl -LiteralPath 'C:\\bound\\data'");
			expect(message).toContain("not complete");
		}
	});

	it("reports findings made before the scan stopped, and drops a line cut off mid-record", async () => {
		const cut = fileLine("second.db").slice(0, -4);
		const report = await check({
			scan: { status: 1, stdout: `${fileLine("vault.key")}\r\n${cut}`, stderr: "timed out" },
		});
		expect(report.status, JSON.stringify(report)).toBe("exposed");
		if (report.status !== "exposed") return;
		expect(report.findings).toEqual([
			{ sid: OTHER_USER, via: "file", path: `${DIR}\\vault.key`, read: true, write: false },
		]);
		expect(report.incomplete?.join()).toContain("timed out");
	});

	it("calls a private directory partly checked, never private, when the scan is incomplete", async () => {
		const report = await check({ extraLines: [link] });
		expect(report.status).toBe("partial");
		const message = formatDataDirWarning(DIR, report) ?? "";
		expect(message).toContain(`${DIR}\\cache`);
		expect(message).toContain("itself is limited");
	});

	it("keeps the directory finding when only the parent is unreadable", async () => {
		const report = await check({ dirSd: exposedDir, parentSd: "D:P" });
		expect(report.status, JSON.stringify(report)).toBe("exposed");
	});

	it("names a bounded number of files and says there are more", async () => {
		const lines = Array.from({ length: 60 }, (_, i) => fileLine(`f${i}`));
		const sddl = `O:${USER}D:PAI(A;;FR;;;${OTHER_USER})`;
		const report = await check({ extraLines: [...lines, `MORE:${sddl}`] });
		const message = formatDataDirWarning(DIR, report) ?? "";
		expect(message.match(/on file /g)?.length).toBe(10);
		expect(message).toContain("50 more");
		expect(message).toContain("Other files have the same permissions");
	});

	it("does not count DELETE on a drive root, which nobody can rename", async () => {
		const parentSd = `${PARENT_SD}(A;OICI;0x1301bf;;;AU)`;
		const root = fakeRunner({ parentSd });
		expect(await checkDataDirAccess("D:\\data", { platform: "win32", run: root.run })).toEqual({
			status: "private",
		});
		expect((await check({ parentSd })).status).toBe("exposed");
	});
});

describe("checks made by the service account", () => {
	const whoami = { status: 0, stdout: `"NT SERVICE\\Bound","${BOUND_SERVICE}"\r\n` };
	const asService = (opts: FakeOptions) =>
		checkDataDirAccess("C:\\bound\\data", {
			platform: "win32",
			run: fakeRunner({ whoami, ...opts }).run,
		});
	const record = `${USER};${"0".repeat(64)}`;

	it("does not report the recorded operator's own grant", async () => {
		expect(await asService({ operatorRecord: record })).toEqual({ status: "private" });
	});

	it("keeps the operator's access in the printed repair", async () => {
		const report = await asService({
			operatorRecord: record,
			dirSd: `${PRIVATE_SD}(A;OICI;FR;;;BU)`,
		});
		expect(report.status === "exposed" && report.findings.map((f) => f.sid)).toEqual([
			"S-1-5-32-545",
		]);
		const message = formatDataDirWarning("C:\\bound\\data", report) ?? "";
		expect(message).toContain("Set-Acl");
		expect(message).toContain(`(A;OICI;FA;;;${USER})`);
	});

	it("prints no repair when the operator is unknown, and says how to record it", async () => {
		for (const operatorRecord of [undefined, "S-1-1-0;x", "garbage"]) {
			const report = await asService({ operatorRecord });
			expect(report.status).toBe("exposed");
			const message = formatDataDirWarning("C:\\bound\\data", report) ?? "";
			expect(message).toContain(USER);
			expect(message).not.toContain("Set-Acl");
			expect(message).toContain("bound service install");
		}
	});

	it("ignores the record when another user checks an unrelated directory", async () => {
		const run = fakeRunner({
			operatorRecord: `${OTHER_USER};${"0".repeat(64)}`,
			dirSd: `${PRIVATE_SD}(A;OICI;FR;;;${OTHER_USER})`,
		}).run;
		const report = await checkDataDirAccess("C:\\mine\\data", { platform: "win32", run });
		expect(report.status).toBe("exposed");
	});

	it("round-trips the record written at install, for that data directory only", async () => {
		let value = "";
		const write: AsyncAclRunner = async (command, args, options) => {
			if (args[0] === "add") {
				value = String(args[args.indexOf("/d") + 1]);
				return { status: 0, stdout: "", stderr: "" };
			}
			return fakeRunner().run(command, args, options);
		};
		await recordDataDirOperator("C:\\Bound\\data", { platform: "win32", run: write });
		expect(value).toStartWith(`${USER};`);
		const asOther = (dir: string) =>
			checkDataDirAccess(dir, {
				platform: "win32",
				run: fakeRunner({
					whoami: { status: 0, stdout: `"H\\b","${OTHER_USER}"\r\n` },
					operatorRecord: value,
					parentSd: "O:SYD:PAI(A;OICI;FA;;;SY)",
				}).run,
			});
		expect((await asOther("c:\\bound\\DATA\\")).status).toBe("private");
		expect((await asOther("C:\\elsewhere")).status).toBe("exposed");
	});
});

/** The PowerShell repair is the last thing in the message, so it can be copied to the end. */
const psFixCommand = (message: string) => {
	const start = message.lastIndexOf("in PowerShell: ");
	expect(start, message).toBeGreaterThanOrEqual(0);
	return message.slice(start + "in PowerShell: ".length);
};

describe("formatDataDirWarning", () => {
	const exposed = {
		status: "exposed" as const,
		userSid: USER,
		findings: [{ sid: "S-1-5-32-545", via: "directory" as const, read: true, write: false }],
	};
	/** The printed PowerShell fix for a PowerShell-quoted path. */
	const psFix = (psPath: string) =>
		`$i = Get-Item -LiteralPath ${psPath} -Force; if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a link or junction' }; $s = Get-Acl -LiteralPath ${psPath} -Audit; $s.SetSecurityDescriptorSddlForm('${restrictedDacl(USER)}', 'Access'); Set-Acl -LiteralPath ${psPath} -AclObject $s`;

	it("preserves the existing audit rules and refuses junctions before changing the DACL", () => {
		const message = formatDataDirWarning("C:\\Bound Data", exposed) ?? "";
		expect(message).toContain("ReparsePoint");
		expect(message).toContain("Get-Acl -LiteralPath 'C:\\Bound Data' -Audit");
		expect(message).not.toContain("New-Object System.Security.AccessControl.DirectorySecurity");
	});
	it("prints one SDDL fix that grants the service SID without an icacls name lookup, in both shells", () => {
		const message = formatDataDirWarning("C:\\Bound Data", exposed) ?? "";
		const ps = psFix("'C:\\Bound Data'");
		expect(message).toContain(
			`run from an elevated prompt in Command Prompt: powershell.exe -NoProfile -Command "${ps}"  or in PowerShell: ${ps}`,
		);
		expect(message).toContain(`;0x1301bf;;;${BOUND_SERVICE})`);
		// icacls looks every *SID up and changes nothing when the service is not installed.
		expect(message).not.toContain("/grant");
		expect(message).not.toContain("icacls");
	});
	it("ends with the command, with every note before it", () => {
		for (const via of ["directory", "parent", "file", "ancestor", "config"] as const) {
			const message =
				formatDataDirWarning("C:\\d", {
					...exposed,
					findings: [{ sid: "S-1-5-32-545", via, path: "C:\\p", read: true, write: true }],
					incomplete: ["a link"],
				}) ?? "";
			expect(psFixCommand(message), via).toBe(psFix("'C:\\d'"));
		}
	});
	it("doubles single quotes for PowerShell and drops a trailing backslash", () => {
		const message = formatDataDirWarning("C:\\Kara's data\\", exposed) ?? "";
		expect(message).toContain(`-Command "${psFix("'C:\\Kara''s data'")}"`);
		expect(psFixCommand(message)).toBe(psFix("'C:\\Kara''s data'"));
		expect(message).not.toContain("data\\'");
		const root = formatDataDirWarning("D:\\", exposed) ?? "";
		expect(root).toEndWith(`Set-Acl -LiteralPath 'D:\\.' -AclObject $s`);
	});
	it("doubles every quote PowerShell reads as a single quote", () => {
		for (const c of ["'", "\u2018", "\u2019", "\u201A", "\u201B"]) {
			const dir = `C:\\Kara${c}s data`;
			const exposedMsg = formatDataDirWarning(dir, exposed) ?? "";
			expect(exposedMsg, c).toContain(`-Command "${psFix(`'C:\\Kara${c}${c}s data'`)}"`);
			expect(psFixCommand(exposedMsg), c).toBe(psFix(`'C:\\Kara${c}${c}s data'`));
			const unknownMsg = formatDataDirWarning(dir, { status: "unknown", reason: "x" }) ?? "";
			expect(unknownMsg, c).toContain(`Get-Acl -LiteralPath 'C:\\Kara${c}${c}s data' |`);
		}
	});
	it("leaves typographic double quotes alone in both forms", () => {
		// Inside a single-quoted PowerShell string, and in Command Prompt, they are plain text.
		for (const c of ["\u201C", "\u201D", "\u201E"]) {
			const message = formatDataDirWarning(`C:\\a${c}b`, exposed) ?? "";
			expect(message, c).toContain(`-Command "${psFix(`'C:\\a${c}b'`)}"`);
			expect(psFixCommand(message), c).toBe(psFix(`'C:\\a${c}b'`));
		}
	});
	it("prints only the PowerShell form when the path holds %, !, $ or a backtick", () => {
		for (const dir of ["C:\\100%data", "C:\\bang!data", "C:\\$data", "C:\\a`b"]) {
			const message = formatDataDirWarning(dir, exposed) ?? "";
			expect(message, dir).not.toContain("Command Prompt");
			expect(psFixCommand(message), dir).toBe(psFix(`'${dir}'`));
		}
	});
	it("tells an untrusted owner and a loose parent apart", () => {
		const message =
			formatDataDirWarning("C:\\d", {
				status: "exposed",
				userSid: USER,
				findings: [
					{ sid: OTHER_USER, via: "owner", read: true, write: true },
					{ sid: "S-1-5-32-545", via: "parent", read: false, write: true },
				],
			}) ?? "";
		expect(message).toContain(`${OTHER_USER} owns it`);
		expect(message).toContain("$LASTEXITCODE -ne 0");
		expect(message).toContain("throw 'Changing the owner failed'");
		expect(message).toContain(`icacls 'C:\\d' /setowner '*${USER}'`);
		expect(message).toContain("S-1-5-32-545 can delete or rename it");
	});
	it("gives quoted inspection commands for the unknown state", () => {
		const message =
			formatDataDirWarning("C:\\Kara's data", { status: "unknown", reason: "timed out" }) ?? "";
		expect(message).toContain("unknown (timed out)");
		expect(message).toContain(`icacls "C:\\Kara's data"`);
		expect(message).toContain(`Get-Acl -LiteralPath 'C:\\Kara''s data' | Format-List`);
		const ps = formatDataDirWarning("C:\\$d", { status: "unknown", reason: "x" }) ?? "";
		expect(ps).not.toContain(`icacls "`);
	});
	it("formats nothing for private and skipped reports", () => {
		expect(formatDataDirWarning("C:\\x", { status: "private" })).toBeNull();
		expect(formatDataDirWarning("/x", { status: "skipped" })).toBeNull();
	});
});

describe("createAclRunner", () => {
	it("kills the child process on abort", async () => {
		const controller = new AbortController();
		const run = createAclRunner(30_000);
		const started = performance.now();
		const pending = run(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 50);
		const result = await pending;
		expect(result.status).not.toBe(0);
		expect(performance.now() - started).toBeLessThan(10_000);
	});
	it("returns what a timed-out command printed, without echoing its script", async () => {
		const script = "process.stdout.write('FIRST\\n'); setTimeout(() => {}, 30000)";
		const result = await createAclRunner(30_000)(process.execPath, ["-e", script], {
			timeoutMs: 1_500,
		});
		expect(result.status).not.toBe(0);
		expect(result.stdout).toBe("FIRST\n");
		expect(result.stderr).toContain("timed out");
		expect(result.stderr).not.toContain("setTimeout");
	});
	it("accepts output over 1 MiB and cuts off runaway output", async () => {
		const run = createAclRunner(30_000);
		const print = (mib: number) =>
			run(process.execPath, ["-e", `process.stdout.write('x'.repeat(${mib} * 1048576))`], {});
		const fits = await print(2);
		expect(fits.status).toBe(0);
		expect(fits.stdout.length).toBe(2 * 1048576);
		const runaway = await print(12);
		expect(runaway.status).not.toBe(0);
		expect(runaway.stdout.length).toBeLessThan(12 * 1048576);
	});
	it("drops PSModulePath in any case, so PowerShell 7's modules never reach Windows PowerShell (#877)", async () => {
		const names = ["PSModulePath", "psmodulepath"];
		const saved = names.map((name) => [name, process.env[name]] as const);
		const script =
			"process.stdout.write(JSON.stringify([Object.keys(process.env).filter((k) => k.toLowerCase() === 'psmodulepath'), process.env.BOUND_ACL_T ?? null, !!process.env.PATH]))";
		try {
			for (const name of names) process.env[name] = "from-powershell-7";
			const run = createAclRunner(30_000);
			const bare = await run(process.execPath, ["-e", script], {});
			expect(JSON.parse(bare.stdout)).toEqual([[], null, true]);
			const withEnv = await run(process.execPath, ["-e", script], { env: { BOUND_ACL_T: "x" } });
			expect(JSON.parse(withEnv.stdout)).toEqual([[], "x", true]);
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});
});

describe("prepareDataDir", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "data-dir-acl-"));
	});
	afterEach(() => cleanupTmpDirSync(root));

	it("creates staging with its final ACL in one command, never exposing an inherited directory", async () => {
		const dir = join(root, "nested", "data");
		const { run, calls } = fakeRunner();
		let absentAtCall = false;
		const guarded: AsyncAclRunner = (command, args, options) => {
			if (options.env?.BOUND_ACL_RESTRICT_DIR) {
				absentAtCall = !existsSync(options.env.BOUND_ACL_RESTRICT_DIR);
				expect(args.at(-1)).toContain("CreateDirectoryW");
				expect(args.at(-1)).toContain("GetLastWin32Error");
				expect(args.at(-1)).not.toContain("SetAccessControl");
			}
			return run(command, args, options);
		};
		const prep = await prepareDataDir(dir, { platform: "win32", run: guarded, warn: () => {} });
		expect(prep.created).toBe(true);
		expect(absentAtCall).toBe(true);
		expect(await prep.report).toEqual({ status: "private" });
		expect(calls.find(isRestrict)?.options.env?.BOUND_ACL_RESTRICT_SDDL).toBe(restrictedDacl(USER));
	});

	it("never asks PowerShell to pick a Marshal.SizeOf overload, and gives Add-Type time to compile", async () => {
		const { run, calls } = fakeRunner();
		await (
			await prepareDataDir(join(root, "data"), { platform: "win32", run, warn: () => {} })
		).report;
		const create = calls.find(isRestrict);
		// KB 2909958: Windows PowerShell binds SizeOf([T]) to SizeOf<T>(T) and fails on RuntimeType.
		expect(create?.args.at(-1)).not.toContain("::SizeOf(");
		expect(create?.args.at(-1)).toContain("Marshal.SizeOf(typeof(BoundSecurityAttributes))");
		expect(create?.options.timeoutMs).toBeGreaterThanOrEqual(30_000);
	});

	it("keeps the recorded operator's access when the service account creates the directory", async () => {
		const { run, calls } = fakeRunner({
			whoami: { status: 0, stdout: `"NT SERVICE\\Bound","${BOUND_SERVICE}"\r\n` },
			operatorRecord: `${USER};${"0".repeat(64)}`,
		});
		await (
			await prepareDataDir(join(root, "data"), { platform: "win32", run, warn: () => {} })
		).report;
		const sddl = calls.find(isRestrict)?.options.env?.BOUND_ACL_RESTRICT_SDDL;
		expect(sddl).toContain(`(A;OICI;FA;;;${USER})`);
		expect(sddl).toContain(`(A;OICI;FA;;;${BOUND_SERVICE})`);
	});

	it("retains the service identity when the service creates the directory", async () => {
		const dir = join(root, "data");
		const { run, calls } = fakeRunner({
			whoami: { status: 0, stdout: `"NT SERVICE\\Bound","${BOUND_SERVICE}"\r\n` },
			dirSd: `O:${BOUND_SERVICE}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${BOUND_SERVICE})`,
			parentSd: "O:SYG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)",
		});
		const prep = await prepareDataDir(dir, { platform: "win32", run, warn: () => {} });
		expect(calls.find(isRestrict)?.options.env?.BOUND_ACL_RESTRICT_SDDL).toBe(
			restrictedDacl(BOUND_SERVICE),
		);
		expect(await prep.report).toEqual({ status: "private" });
	});

	it("never rewrites the permissions of an existing directory", async () => {
		const dir = join(root, "data");
		mkdirSync(dir);
		const { run, calls } = fakeRunner({ dirSd: `O:${USER}${ROOT_CHILD_DACL}` });
		const warnings: string[] = [];
		const prep = await prepareDataDir(dir, {
			platform: "win32",
			run,
			warn: (m) => warnings.push(m),
		});
		expect(prep.created).toBe(false);
		expect((await prep.report).status).toBe("exposed");
		expect(calls.some((c) => isRestrict(c) || c.args.includes("/grant"))).toBe(false);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(dir);
	});

	it.skipIf(process.platform === "win32")(
		"treats a dangling link as existing and does not restrict through it",
		async () => {
			const dir = join(root, "data");
			symlinkSync(join(root, "missing-target"), dir);
			const { run, calls } = fakeRunner({ read: { status: 1, stderr: "Cannot find path" } });
			const prep = await prepareDataDir(dir, { platform: "win32", run, warn: () => {} });
			expect(prep.created).toBe(false);
			expect(existsSync(join(root, "missing-target"))).toBe(false);
			expect(calls.some(isRestrict)).toBe(false);
			expect((await prep.report).status).toBe("unknown");
		},
	);

	it("stops instead of publishing an unprotected directory when atomic creation fails or times out", async () => {
		const failed = fakeRunner({ restrict: { status: 5, stderr: "Access is denied." } });
		const dir = join(root, "a");
		await expect(
			prepareDataDir(dir, { platform: "win32", run: failed.run, warn: () => {} }),
		).rejects.toThrow("Access is denied");
		expect(existsSync(dir)).toBe(false);
		const slow = fakeRunner({ hangRestrict: true });
		await expect(
			prepareDataDir(join(root, "b"), {
				platform: "win32",
				run: slow.run,
				timeoutMs: 50,
				warn: () => {},
			}),
		).rejects.toThrow("timed out");
	});

	it("returns before a slow check finishes", async () => {
		const { run } = fakeRunner({ hangRead: true });
		const warnings: string[] = [];
		const prep = await prepareDataDir(join(root, "data"), {
			platform: "win32",
			run,
			timeoutMs: 200,
			warn: (m) => warnings.push(m),
		});
		expect(warnings).toEqual([]);
		expect((await prep.report).status).toBe("unknown");
		expect(warnings.join("\n")).toContain("unknown");
	});

	it("stops the check and stays silent once aborted", async () => {
		const controller = new AbortController();
		const { run, calls } = fakeRunner({ hangRead: true });
		const warnings: string[] = [];
		const prep = await prepareDataDir(join(root, "data"), {
			platform: "win32",
			run,
			timeoutMs: 5_000,
			signal: controller.signal,
			warn: (m) => warnings.push(m),
		});
		controller.abort();
		const started = performance.now();
		expect((await prep.report).status).toBe("unknown");
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(warnings).toEqual([]);
		expect(calls.every((c) => c.options.signal === controller.signal)).toBe(true);

		const before = fakeRunner();
		const aborted = AbortSignal.abort();
		const late = await prepareDataDir(join(root, "late"), {
			platform: "win32",
			run: before.run,
			signal: aborted,
			warn: (m) => warnings.push(m),
		});
		expect((await late.report).status).toBe("unknown");
		expect(before.calls).toEqual([]);
		expect(warnings).toEqual([]);
	});

	it("survives a warn that throws", async () => {
		const rejections: unknown[] = [];
		const onRejection = (reason: unknown) => rejections.push(reason);
		process.on("unhandledRejection", onRejection);
		try {
			const { run } = fakeRunner({ dirSd: `${PRIVATE_SD}(A;;FA;;;WD)` });
			const prep = await prepareDataDir(join(root, "data"), {
				platform: "win32",
				run,
				warn: () => {
					throw new Error("logger closed");
				},
			});
			expect((await prep.report).status).toBe("exposed");
			await Bun.sleep(10);
			expect(rejections).toEqual([]);
		} finally {
			process.off("unhandledRejection", onRejection);
		}
	});

	it("stays silent after an aborted permission check", async () => {
		const controller = new AbortController();
		const warnings: string[] = [];
		const { run } = fakeRunner({ hangRead: true });
		const prep = await prepareDataDir(join(root, "data"), {
			platform: "win32",
			run,
			signal: controller.signal,
			warn: (m) => warnings.push(m),
		});
		controller.abort();
		expect((await prep.report).status).toBe("unknown");
		expect(warnings).toEqual([]);
	});

	const rejection = (p: Promise<unknown>) =>
		p.then(
			() => null,
			(e: unknown) => (e instanceof Error ? e : new Error(String(e))),
		);
	const plant = (target: string) => {
		writeFileSync(join(target, "bound.db"), "");
		mkdirSync(join(target, "keys"));
		symlinkSync(root, join(target, "link"), "junction");
	};
	const stagingOf = (dir: string) =>
		readdirSync(dirname(dir))
			.filter((n) => n.startsWith("data.bound-new-"))
			.map((n) => join(dirname(dir), n));

	it("stops, naming them, when entries appear in a new directory before it is restricted", async () => {
		const dir = join(root, "data");
		const { run } = fakeRunner({ onRestrict: plant, listOwner: OTHER_USER });
		const warnings: string[] = [];
		const error = await rejection(
			prepareDataDir(dir, { platform: "win32", run, warn: (m) => warnings.push(m) }),
		);
		expect(error?.message).toContain(dir);
		for (const name of ['"bound.db"', '"keys"', '"link"']) expect(error?.message).toContain(name);
		// Nothing is deleted, nothing appears at the data directory, nothing is reported private.
		expect(existsSync(dir)).toBe(false);
		const [staging] = stagingOf(dir);
		expect(readdirSync(staging ?? "").sort()).toEqual(["bound.db", "keys", "link"]);
		expect(warnings.join("\n")).not.toContain("private");
	});

	it("stops when the new directory cannot be read or listed", async () => {
		const unreadable = await rejection(
			prepareDataDir(join(root, "a", "data"), {
				platform: "win32",
				run: fakeRunner().run,
				warn: () => {},
				listDir: () => {
					throw new Error("EPERM: operation not permitted");
				},
			}),
		);
		expect(unreadable?.message).toContain("EPERM");

		const denied = fakeRunner({ list: { status: 1, stderr: "Zugriff verweigert" } });
		const listError = await rejection(
			prepareDataDir(join(root, "b", "data"), {
				platform: "win32",
				run: denied.run,
				warn: () => {},
			}),
		);
		expect(listError?.message).toContain("Zugriff verweigert");

		const partial = fakeRunner({ list: { status: 0, stdout: "NAME:x\r\n", stderr: "" } });
		const cut = await rejection(
			prepareDataDir(join(root, "c", "data"), {
				platform: "win32",
				run: partial.run,
				warn: () => {},
			}),
		);
		expect(cut?.message).toContain("ended early");
	});

	it("stops when restricting fails or times out while the directory is not empty", async () => {
		const failed = fakeRunner({
			onRestrict: plant,
			restrict: { status: 5, stderr: "Access is denied." },
		});
		const failError = await rejection(
			prepareDataDir(join(root, "a", "data"), {
				platform: "win32",
				run: failed.run,
				warn: () => {},
			}),
		);
		expect(failError?.message).toContain("Access is denied.");
		expect(existsSync(join(root, "a", "data"))).toBe(false);

		const slow = fakeRunner({ onRestrict: plant, hangRestrict: true });
		const slowError = await rejection(
			prepareDataDir(join(root, "b", "data"), {
				platform: "win32",
				run: slow.run,
				timeoutMs: 50,
				warn: () => {},
			}),
		);
		expect(slowError?.message).toContain("timed out");
		expect(existsSync(join(root, "b", "data"))).toBe(false);
	});

	it("stops on entries owned by a trusted account too", async () => {
		const { run } = fakeRunner({
			onRestrict: (target) => writeFileSync(join(target, "bound.pid"), "123"),
		});
		const error = await rejection(
			prepareDataDir(join(root, "data"), { platform: "win32", run, warn: () => {} }),
		);
		expect(error?.message).toContain('"bound.pid"');
	});

	it("init stops the same way on planted entries", async () => {
		const { run } = fakeRunner({ onRestrict: plant, listOwner: OTHER_USER });
		const error = await rejection(
			initDataDirAccess(join(root, "data"), { platform: "win32", run, warn: () => {} }),
		);
		expect(error?.message).toContain('"bound.db"');
	});

	it("only creates the directory on macOS and Linux", async () => {
		const dir = join(root, "nested", "data");
		const { run, calls } = fakeRunner();
		const warnings: string[] = [];
		const prep = await prepareDataDir(dir, {
			platform: "linux",
			run,
			warn: (m) => warnings.push(m),
		});
		expect(prep.created).toBe(true);
		expect(existsSync(dir)).toBe(true);
		expect(await prep.report).toEqual({ status: "skipped" });
		expect((await prepareDataDir(dir, { platform: "darwin", run })).created).toBe(false);
		expect(calls).toEqual([]);
		expect(warnings).toEqual([]);
	});

	it("init leaves macOS and Linux untouched", async () => {
		const dir = join(root, "data");
		const { run, calls } = fakeRunner();
		await initDataDirAccess(dir, { platform: "darwin", run, warn: () => {} });
		expect(existsSync(dir)).toBe(false);
		expect(calls).toEqual([]);
	});

	it("init creates, restricts and checks the data directory on Windows", async () => {
		const dir = join(root, "data");
		const { run, calls } = fakeRunner();
		await initDataDirAccess(dir, { platform: "win32", run, warn: () => {} });
		expect(existsSync(dir)).toBe(true);
		expect(calls.some(isRestrict)).toBe(true);
		expect(calls.some((c) => /powershell\.exe$/i.test(c.command))).toBe(true);
	});
});

describe("prepareDataDir planted entries and retries", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "data-dir-acl-r4-"));
	});
	afterEach(() => cleanupTmpDirSync(root));
	const rejection = (p: Promise<unknown>) =>
		p.then(
			() => null,
			(e: unknown) => (e instanceof Error ? e : new Error(String(e))),
		);
	/** What a listing of a file owned by Administrators but granted to another user prints. */
	const adminOwned = (name: string) => `ENTRY:0:S-1-5-32-544:${name}\r\nNAME:${name}\r\nEND\r\n`;

	it("stops on a hard-linked or moved-in file whose owner is trusted", async () => {
		const outside = join(root, "outside");
		writeFileSync(outside, "");
		const linked = fakeRunner({
			onRestrict: (target) => linkSync(outside, join(target, "bound.db")),
			list: { status: 0, stdout: adminOwned("bound.db"), stderr: "" },
		});
		const linkError = await rejection(
			prepareDataDir(join(root, "a"), { platform: "win32", run: linked.run, warn: () => {} }),
		);
		expect(linkError?.message).toContain('"bound.db"');

		const moved = fakeRunner({
			onRestrict: (target) => {
				writeFileSync(join(root, "vault"), "");
				renameSync(join(root, "vault"), join(target, "vault.key"));
			},
			list: { status: 0, stdout: adminOwned("vault.key"), stderr: "" },
		});
		const moveError = await rejection(
			prepareDataDir(join(root, "b"), { platform: "win32", run: moved.run, warn: () => {} }),
		);
		expect(moveError?.message).toContain('"vault.key"');
	});

	it("keeps refusing on the next start and init until the planted files are removed", async () => {
		const dir = join(root, "data");
		const first = fakeRunner({
			onRestrict: (target) => writeFileSync(join(target, "bound.db"), ""),
			listOwner: OTHER_USER,
		});
		expect(
			await rejection(prepareDataDir(dir, { platform: "win32", run: first.run, warn: () => {} })),
		).not.toBeNull();
		const quick = { platform: "win32" as const, timeoutMs: 50, warn: () => {} };
		const retry = await rejection(prepareDataDir(dir, { ...quick, run: fakeRunner().run }));
		expect(retry?.message).toContain("remove it manually");
		expect(retry?.message).toContain('"bound.db"');
		expect(existsSync(join(dir, "bound.db"))).toBe(false);
		const init = await rejection(initDataDirAccess(dir, { ...quick, run: fakeRunner().run }));
		expect(init?.message).toContain("remove it manually");
	});

	it("refuses after a start was killed between creating the directory and checking it", async () => {
		const dir = join(root, "data");
		const controller = new AbortController();
		const restrictionStarted = Promise.withResolvers<string>();
		const killed = fakeRunner({ hangRestrict: true, onRestrict: restrictionStarted.resolve });
		const interrupted = rejection(
			prepareDataDir(dir, {
				platform: "win32",
				run: killed.run,
				signal: controller.signal,
				warn: () => {},
			}),
		);
		try {
			const target = await restrictionStarted.promise;
			writeFileSync(join(target, "bound.db"), "");
			const retry = await rejection(
				prepareDataDir(dir, {
					platform: "win32",
					run: fakeRunner().run,
					timeoutMs: 50,
					warn: () => {},
				}),
			);
			expect(retry?.message).toContain("remove it manually");
		} finally {
			controller.abort();
			await interrupted;
		}
	});

	it("makes a second start wait for one still restricting, then stop without writing", async () => {
		const dir = join(root, "data");
		const controller = new AbortController();
		const restrictionStarted = Promise.withResolvers<string>();
		const slow = fakeRunner({ hangRestrict: true, onRestrict: restrictionStarted.resolve });
		const first = rejection(
			prepareDataDir(dir, {
				platform: "win32",
				run: slow.run,
				signal: controller.signal,
				warn: () => {},
			}),
		);
		try {
			await restrictionStarted.promise;
			const second = fakeRunner();
			const started = performance.now();
			const error = await rejection(
				prepareDataDir(dir, { platform: "win32", run: second.run, timeoutMs: 50, warn: () => {} }),
			);
			expect(error?.message).toContain("still being created");
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(second.calls.some(isRestrict)).toBe(false);
			expect(existsSync(dir)).toBe(false);
		} finally {
			controller.abort();
			await first;
		}
	});

	it("lets a second start through once the first finishes within the wait", async () => {
		const dir = join(root, "data");
		const started = Promise.withResolvers<void>();
		const first = prepareDataDir(dir, {
			platform: "win32",
			run: fakeRunner({ restrictDelayMs: 40, onRestrict: () => started.resolve() }).run,
			warn: () => {},
		});
		await started.promise;
		const second = prepareDataDir(dir, {
			platform: "win32",
			run: fakeRunner().run,
			warn: () => {},
		});
		expect((await first).created).toBe(true);
		expect((await second).created).toBe(false);
	});

	it("starts an existing installation with loose permissions, warning only", async () => {
		const dir = join(root, "data");
		mkdirSync(join(dir, "keys"), { recursive: true });
		writeFileSync(join(dir, "bound.db"), "");
		const warnings: string[] = [];
		const prep = await prepareDataDir(dir, {
			platform: "win32",
			run: fakeRunner({ dirSd: `O:${USER}${ROOT_CHILD_DACL}` }).run,
			warn: (m) => warnings.push(m),
		});
		expect(prep.created).toBe(false);
		expect((await prep.report).status).toBe("exposed");
		expect(warnings).toHaveLength(1);
	});

	it("recovers from a creation killed after it made the directory", async () => {
		const dir = join(root, "data");
		const quick = { platform: "win32" as const, timeoutMs: 50, warn: () => {} };
		const error = await rejection(
			prepareDataDir(dir, { ...quick, run: fakeRunner({ hangRestrict: true }).run }),
		);
		expect(error?.message).toContain("timed out");
		expect((await prepareDataDir(dir, { ...quick, run: fakeRunner().run })).created).toBe(true);
	});

	it("clears an empty staging directory whose creator is gone or long overdue, and nothing else", async () => {
		const quick = { platform: "win32" as const, timeoutMs: 50, warn: () => {} };
		const start = (dir: string) => prepareDataDir(dir, { ...quick, run: fakeRunner().run });
		const DEAD = 999_999_999;

		const dead = join(root, "dead");
		mkdirSync(`${dead}.bound-new-${DEAD}-deadbeef`);
		expect((await start(dead)).created).toBe(true);

		const overdue = join(root, "overdue");
		const old = `${overdue}.bound-new-${process.pid}-deadbeef`;
		mkdirSync(old);
		utimesSync(old, new Date(0), new Date(0));
		expect((await start(overdue)).created).toBe(true);

		const busy = join(root, "busy");
		mkdirSync(`${busy}.bound-new-${process.pid}-deadbeef`);
		const busyError = await rejection(start(busy));
		expect(busyError?.message).toContain("still being created");
		// A later start does remove an empty one, so the message must not deny it (#877).
		expect(busyError?.message).not.toContain("will not delete it");
		expect(busyError?.message).toContain("A later start may remove it if it is an empty directory");

		const planted = join(root, "planted");
		mkdirSync(`${planted}.bound-new-${DEAD}-deadbeef`);
		writeFileSync(join(`${planted}.bound-new-${DEAD}-deadbeef`, "bound.db"), "");
		expect((await rejection(start(planted)))?.message).toContain('"bound.db"');

		const linked = join(root, "linked");
		mkdirSync(join(root, "target"));
		symlinkSync(join(root, "target"), `${linked}.bound-new-${DEAD}-deadbeef`, "junction");
		expect((await rejection(start(linked)))?.message).toContain("remove the link itself");
		expect(existsSync(join(root, "target"))).toBe(true);
	});

	it("strips a byte order mark from PowerShell output", async () => {
		const report = await checkDataDirAccess(join(root, "data"), {
			platform: "win32",
			run: fakeRunner({ listPrefix: "\uFEFF" }).run,
		});
		expect(report).toEqual({ status: "private" });
	});

	it("stops on a name only PowerShell lists", async () => {
		const error = await rejection(
			prepareDataDir(join(root, "data"), {
				platform: "win32",
				run: fakeRunner({
					list: { status: 0, stdout: "NAME:ghost\r\nENTRY:0::ghost\r\nEND\r\n", stderr: "" },
				}).run,
				warn: () => {},
				listDir: () => [],
			}),
		);
		expect(error?.message).toContain('"ghost"');
	});
});

describe("prepareDataDir removal commands never follow a link", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "data-dir-acl-r5-"));
	});
	afterEach(() => cleanupTmpDirSync(root));
	const quick = { platform: "win32" as const, timeoutMs: 50, warn: () => {} };
	const refusal = async (dir: string, run = fakeRunner().run) => {
		const error = await prepareDataDir(dir, { ...quick, run }).then(
			() => null,
			(e: Error) => e,
		);
		return error?.message ?? "";
	};
	/** A directory another account owns, holding a file that must survive. */
	const victim = () => {
		const target = join(root, "victim");
		mkdirSync(target);
		writeFileSync(join(target, "precious.txt"), "keep");
		return target;
	};

	it("prints only a non-recursive removal of a staging entry that is a link or junction", async () => {
		const target = victim();
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		symlinkSync(target, staging, "junction");
		const message = await refusal(dir);
		expect(message).toContain(
			`in PowerShell: (Get-Item -LiteralPath '${staging}' -Force).Delete()`,
		);
		expect(message).not.toContain("-Recurse");
		expect(message).not.toContain("rmdir /s");
		expect(message).not.toContain("precious.txt");
		expect(existsSync(join(target, "precious.txt"))).toBe(true);
	});

	it("prints a removal that does not recurse through a link inside a real staging directory", async () => {
		const target = victim();
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		mkdirSync(staging);
		symlinkSync(target, join(staging, "bound.db"), "junction");
		const message = await refusal(dir);
		expect(message).toContain("inspect");
		expect(message).not.toContain("rmdir /s");
		expect(message).not.toContain("Remove-StagingTree");
		expect(message).toContain('"bound.db"');
		expect(message).not.toContain("-Recurse");
		expect(message).not.toContain("precious.txt");
	});

	it("prints a file removal for a staging entry that is a plain file", async () => {
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		writeFileSync(staging, "");
		const message = await refusal(dir);
		expect(message).toContain(`in PowerShell: [IO.File]::Delete('${staging}')`);
		expect(message).not.toContain("-Recurse");
		expect(message).not.toContain("rmdir");
	});

	it("never lists through a staging directory replaced by a junction during the restriction", async () => {
		const target = victim();
		let staging = "";
		const swap = fakeRunner({
			onRestrict: (t) => {
				staging = t;
				rmdirSync(t);
				symlinkSync(target, t, "junction");
			},
		});
		const message = await refusal(join(root, "data"), swap.run);
		expect(message).toContain(`(Get-Item -LiteralPath '${staging}' -Force).Delete()`);
		expect(message).not.toContain("precious.txt");
		expect(message).not.toContain("-Recurse");
	});

	it("prints no command for a name Windows would silently shorten, and names the entry", async () => {
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa.`;
		mkdirSync(staging);
		const message = await refusal(dir);
		expect(message).toContain(`inspect and remove ${JSON.stringify(staging)} by hand`);
		expect(message).not.toContain("Delete(");
		expect(message).not.toContain("rmdir");
	});

	it("keeps %, $, backticks and quotes literal: PowerShell only, with no cmd step", async () => {
		const parent = join(root, "a%PATH%$x`y’z");
		mkdirSync(parent);
		const dir = join(parent, "data");
		const staging = `${dir}.bound-new-1-aa`;
		mkdirSync(staging);
		const message = await refusal(dir);
		expect(message).toContain(`inspect ${JSON.stringify(staging)}`);
		expect(message).not.toContain("Command Prompt");
		expect(message).not.toContain("rmdir /s");
	});
});

describe.skipIf(process.platform !== "win32")("data directory ACL on real Windows", () => {
	let root: string;
	beforeEach(() => {
		// The runner's tmpdir is an 8.3 short path; the scan reports ancestors by their long names.
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "data-dir-acl-win-")));
	});
	afterEach(() => cleanupTmpDirSync(root));

	const sddlOf = (path: string) =>
		spawnSync(
			POWERSHELL,
			["-NoProfile", "-NonInteractive", "-Command", "(Get-Acl -LiteralPath $env:P).Sddl"],
			{ encoding: "utf8", windowsHide: true, env: { ...process.env, P: path } },
		).stdout.trim();

	it("creates the directory with the final DACL in one Windows call", async () => {
		const dir = join(root, "data");
		const warnings: string[] = [];
		const prep = await prepareDataDir(dir, { warn: (m) => warnings.push(m) });
		expect(prep.created).toBe(true);
		const sddl = sddlOf(dir);
		const seen = `${sddl}\n${JSON.stringify(warnings)}`;
		expect(sddl, seen).toMatch(/D:P(AI)?\(/);
		expect(sddl, seen).toContain(`;0x1301bf;;;${BOUND_SERVICE})`);
		expect(await prep.report, seen).toEqual({ status: "private" });
		expect(warnings, seen).toEqual([]);
	});
	it("refuses a preexisting staging entry rather than adopting its ACL", async () => {
		const dir = join(root, "data");
		const real = createAclRunner(5_000);
		const run: AsyncAclRunner = (command, args, options) => {
			const staging = options.env?.BOUND_ACL_RESTRICT_DIR;
			if (staging) mkdirSync(staging);
			return real(command, args, options);
		};
		await expect(prepareDataDir(dir, { run, warn: () => {} })).rejects.toThrow(
			"creating the protected data directory failed",
		);
		expect(existsSync(dir)).toBe(false);
	});
	it("reports a missing directory as unknown with a Get-Acl failure", async () => {
		const report = await checkDataDirAccess(join(root, "missing"));
		expect(report.status).toBe("unknown");
		if (report.status === "unknown") expect(report.reason).toContain("Get-Acl failed");
	});

	it("scans explicit file grants, replaceable ancestors and the supplied config directory", async () => {
		const ancestor = join(root, "ancestor");
		const parent = join(ancestor, "parent");
		const data = join(parent, "data");
		const config = join(root, "config");
		mkdirSync(parent, { recursive: true });
		mkdirSync(config);
		const prep = await prepareDataDir(data, { configDir: config, warn: () => {} });
		await prep.report;
		const file = join(data, "vault.key");
		writeFileSync(file, "test");
		for (const [path, grant] of [
			[file, "*S-1-5-32-545:(R)"],
			[ancestor, "*S-1-5-32-545:(D)"],
			[config, "*S-1-5-32-545:(R)"],
		] as const) {
			const r = spawnSync(ICACLS, [path, "/grant", grant], { encoding: "utf8", windowsHide: true });
			expect(r.status, r.stdout + r.stderr).toBe(0);
		}
		const report = await checkDataDirAccess(data, { configDir: config });
		expect(report.status, JSON.stringify(report)).toBe("exposed");
		if (report.status === "exposed") {
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "file", path: file, sid: "S-1-5-32-545" }),
			);
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "ancestor", path: ancestor, sid: "S-1-5-32-545" }),
			);
			expect(report.findings).toContainEqual(
				expect.objectContaining({ via: "config", path: config, sid: "S-1-5-32-545" }),
			);
		}
	});
	it("reports a directory owned by another account", async () => {
		const dir = join(root, "data");
		await (
			await prepareDataDir(dir, { warn: () => {} })
		).report;
		const setowner = spawnSync(ICACLS, [dir, "/setowner", "*S-1-5-32-545"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(setowner.status, setowner.stdout + setowner.stderr).toBe(0);
		const report = await checkDataDirAccess(dir);
		expect(report.status, `${JSON.stringify(report)}\n${sddlOf(dir)}`).toBe("exposed");
		if (report.status === "exposed") {
			expect(report.findings).toContainEqual({
				sid: "S-1-5-32-545",
				via: "owner",
				read: true,
				write: true,
			});
		}
	});

	it("reports BUILTIN\\Users by SID once granted read, without changing an existing ACL", async () => {
		const dir = join(root, "data");
		mkdirSync(dir);
		const grant = spawnSync(ICACLS, [dir, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(grant.status).toBe(0);
		const before = sddlOf(dir);
		const prep = await prepareDataDir(dir, { warn: () => {} });
		expect(prep.created).toBe(false);
		const report = await prep.report;
		expect(report.status, `${JSON.stringify(report)}\n${sddlOf(dir)}`).toBe("exposed");
		if (report.status === "exposed") {
			expect(report.findings).toContainEqual({
				sid: "S-1-5-32-545",
				via: "directory",
				read: true,
				write: false,
			});
		}
		expect(sddlOf(dir)).toBe(before);
		expect(dirname(dir)).toBe(root);
	});

	/** Plants after the atomic creation succeeds but before the empty-directory check. */
	const racing = (plant: (target: string) => void): AsyncAclRunner => {
		const real = createAclRunner(5_000);
		return async (command, args, options) => {
			const target = options.env?.BOUND_ACL_RESTRICT_DIR;
			const result = await real(command, args, options);
			if (result.status === 0 && target) plant(target);
			return result;
		};
	};
	const setOwner = (path: string, sid: string) => {
		const owner = spawnSync(ICACLS, [path, "/setowner", `*${sid}`], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(owner.status, owner.stdout + owner.stderr).toBe(0);
	};
	const stopped = (p: Promise<unknown>) =>
		p.then(
			() => null,
			(e: Error) => e,
		);

	it("stops on a file planted after atomic creation but before the empty check", async () => {
		const dir = join(root, "data");
		const run = racing((target) => {
			const planted = join(target, "bound.db");
			writeFileSync(planted, "");
			setOwner(planted, "S-1-5-32-545");
		});
		const error = await stopped(prepareDataDir(dir, { run, warn: () => {} }));
		expect(error?.message).toContain('"bound.db"');
		expect(existsSync(dir)).toBe(false);
	});

	it("stops on a hard link to an Administrators-owned file another account can open", async () => {
		const dir = join(root, "data");
		const outside = join(root, "outside.db");
		writeFileSync(outside, "");
		setOwner(outside, "S-1-5-32-544");
		const grant = spawnSync(ICACLS, [outside, "/grant", "*S-1-5-32-545:F"], { windowsHide: true });
		expect(grant.status).toBe(0);
		const run = racing((target) => linkSync(outside, join(target, "bound.db")));
		const error = await stopped(prepareDataDir(dir, { run, warn: () => {} }));
		expect(error?.message).toContain('"bound.db"');
		expect(existsSync(dir)).toBe(false);
	});

	it("stops on a moved-in file, then keeps stopping on retry until it is removed", async () => {
		const dir = join(root, "data");
		const outside = join(root, "vault");
		writeFileSync(outside, "");
		setOwner(outside, "S-1-5-18");
		const run = racing((target) => renameSync(outside, join(target, "vault.key")));
		const first = await stopped(prepareDataDir(dir, { run, warn: () => {} }));
		expect(first?.message).toContain('"vault.key"');
		const retry = await stopped(prepareDataDir(dir, { timeoutMs: 500, warn: () => {} }));
		expect(retry?.message).toContain("remove it manually");
		expect(existsSync(dir)).toBe(false);
		const staging = readdirSync(root).find((n) => n.startsWith("data.bound-new-"));
		cleanupTmpDirSync(join(root, staging ?? ""));
		const clean = await prepareDataDir(dir, { warn: () => {} });
		expect(clean.created).toBe(true);
		const report = await clean.report;
		expect(report, `${JSON.stringify(report)}\n${sddlOf(dir)}`).toEqual({ status: "private" });
	});

	const CMD = win32.join(SYSTEM32, "cmd.exe");
	const between = (text: string, start: string, end: string) => {
		const from = text.indexOf(start);
		expect(from, text).toBeGreaterThanOrEqual(0);
		const rest = text.slice(from + start.length);
		return rest.slice(0, rest.indexOf(end));
	};
	const psCommand = (message: string) =>
		between(message, "in PowerShell: ", ", and start Bound again.");
	const cmdCommand = (message: string) =>
		between(message, "in Command Prompt: ", "  or in PowerShell: ");
	const runPs = (command: string) =>
		spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", command], {
			encoding: "utf8",
			windowsHide: true,
		});
	const runCmd = (command: string) =>
		spawnSync(CMD, ["/d", "/s", "/c", `"${command}"`], {
			encoding: "utf8",
			windowsHide: true,
			windowsVerbatimArguments: true,
		});
	const victim = () => {
		const target = join(root, "victim");
		mkdirSync(target);
		writeFileSync(join(target, "precious.txt"), "keep");
		return target;
	};
	const refusal = async (dir: string) => {
		const error = await stopped(prepareDataDir(dir, { timeoutMs: 500, warn: () => {} }));
		return error?.message ?? "";
	};

	it("removes a junction planted as the staging entry without touching its target", async () => {
		const target = victim();
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		symlinkSync(target, staging, "junction");
		const message = await refusal(dir);
		expect(message).not.toContain("precious.txt");
		const result = runPs(psCommand(message));
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(existsSync(staging)).toBe(false);
		expect(existsSync(join(target, "precious.txt"))).toBe(true);
	});

	it("handles a staging directory that becomes a junction after the warning by its new type", async () => {
		const target = victim();
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		mkdirSync(staging);
		writeFileSync(join(staging, "untrusted.txt"), "");
		const first = await refusal(dir);
		expect(first).toContain("remove it manually");
		expect(first).not.toMatch(/rmdir|Remove-|Delete\(/);
		cleanupTmpDirSync(staging);
		symlinkSync(target, staging, "junction");
		// The next start sees a junction, does not list its target, and prints a link-only removal.
		const second = await refusal(dir);
		expect(second).not.toContain("precious.txt");
		const result = runPs(psCommand(second));
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(existsSync(staging)).toBe(false);
		expect(existsSync(join(target, "precious.txt"))).toBe(true);
		// With the junction gone, a start creates the directory without touching the target.
		const prep = await prepareDataDir(dir, { warn: () => {} });
		expect(prep.created).toBe(true);
		await prep.report;
		expect(readdirSync(target)).toEqual(["precious.txt"]);
	});

	it("removes a plain file planted as the staging entry", async () => {
		const dir = join(root, "data");
		const staging = `${dir}.bound-new-1-aa`;
		writeFileSync(staging, "");
		const result = runPs(psCommand(await refusal(dir)));
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(existsSync(staging)).toBe(false);
	});

	const exposeToUsers = (dir: string) => {
		mkdirSync(dir);
		writeFileSync(join(dir, "bound.db"), "");
		const grant = spawnSync(ICACLS, [dir, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(grant.status, grant.stdout + grant.stderr).toBe(0);
	};

	for (const shell of ["PowerShell", "Command Prompt"] as const) {
		it(`makes an exposed directory private with the printed ${shell} fix and no service installed`, async () => {
			const dir = join(root, "data");
			exposeToUsers(dir);
			const report = await checkDataDirAccess(dir);
			expect(report.status, `${JSON.stringify(report)}\n${sddlOf(dir)}`).toBe("exposed");
			const message = formatDataDirWarning(dir, report) ?? "";
			const result =
				shell === "PowerShell" ? runPs(psFixCommand(message)) : runCmd(cmdCommand(message));
			expect(result.status, `${message}\n${result.stdout}${result.stderr}`).toBe(0);
			const after = await checkDataDirAccess(dir);
			expect(after, `${message}\n${sddlOf(dir)}`).toEqual({ status: "private" });
			// The file inside lost the inherited Users grant too.
			expect(sddlOf(join(dir, "bound.db"))).not.toContain(";;;BU)");
			expect(sddlOf(dir)).toContain(`;0x1301bf;;;${BOUND_SERVICE})`);
		});
	}

	it("makes a directory another account owns private with the printed fix", async () => {
		const dir = join(root, "data");
		exposeToUsers(dir);
		setOwner(dir, "S-1-5-32-545");
		const report = await checkDataDirAccess(dir);
		expect(report.status, JSON.stringify(report)).toBe("exposed");
		const message = formatDataDirWarning(dir, report) ?? "";
		expect(message).toContain("/setowner");
		const result = runPs(psFixCommand(message));
		expect(result.status, `${message}\n${result.stdout}${result.stderr}`).toBe(0);
		expect(await checkDataDirAccess(dir), sddlOf(dir)).toEqual({ status: "private" });
	});
	it("does not apply a DACL when changing the owner fails", () => {
		const dir = join(root, "data");
		mkdirSync(dir);
		const before = sddlOf(dir);
		const message =
			formatDataDirWarning(dir, {
				status: "exposed",
				userSid: "S-1-5-21-987654321-123456789-444444444-999999",
				findings: [{ sid: "S-1-5-32-545", via: "owner", read: true, write: true }],
			}) ?? "";
		const result = runPs(psFixCommand(message));
		expect(result.status, result.stdout + result.stderr).not.toBe(0);
		expect(sddlOf(dir)).toBe(before);
	});

	it("refuses a junction before changing its target's ACL", () => {
		const target = victim();
		const junction = join(root, "data");
		symlinkSync(target, junction, "junction");
		const before = sddlOf(target);
		const message =
			formatDataDirWarning(junction, {
				status: "exposed",
				userSid: USER,
				findings: [{ sid: "S-1-5-32-545", via: "directory", read: true, write: false }],
			}) ?? "";
		const result = runPs(psFixCommand(message));
		expect(result.status, result.stdout + result.stderr).not.toBe(0);
		expect(sddlOf(target)).toBe(before);
		expect(existsSync(join(target, "precious.txt"))).toBe(true);
	});

	it("retains explicit file grants after the printed repair", async () => {
		const dir = join(root, "data");
		exposeToUsers(dir);
		const file = join(dir, "bound.db");
		const grant = spawnSync(ICACLS, [file, "/grant", "*S-1-5-32-545:(R)"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(grant.status, grant.stdout + grant.stderr).toBe(0);
		const report = await checkDataDirAccess(dir);
		const result = runPs(psFixCommand(formatDataDirWarning(dir, report) ?? ""));
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(sddlOf(file)).toContain(";;;BU)");
		const after = await checkDataDirAccess(dir);
		expect(after.status, JSON.stringify(after)).toBe("exposed");
		if (after.status === "exposed")
			expect(after.findings).toContainEqual(expect.objectContaining({ via: "file", path: file }));
	});

	it("runs the printed repair in PowerShell 7", async () => {
		const pwsh = Bun.which("pwsh.exe");
		expect(pwsh, "windows-2022 needs pwsh for this test").not.toBeNull();
		const dir = join(root, "data");
		exposeToUsers(dir);
		const report = await checkDataDirAccess(dir);
		const result = spawnSync(
			pwsh ?? "pwsh.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				psFixCommand(formatDataDirWarning(dir, report) ?? ""),
			],
			{ encoding: "utf8", windowsHide: true },
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect((await checkDataDirAccess(dir)).status).toBe("private");
	});
	it("preserves an existing audit rule when applying the printed fix", async () => {
		const dir = join(root, "data");
		exposeToUsers(dir);
		const setAudit = runPs(
			"$a = Get-Acl -LiteralPath $env:P -Audit; $r = New-Object System.Security.AccessControl.FileSystemAuditRule('Everyone', [System.Security.AccessControl.FileSystemRights]::ReadData, [System.Security.AccessControl.AuditFlags]::Success); $a.AddAuditRule($r); Set-Acl -LiteralPath $env:P -AclObject $a".replaceAll(
				"$env:P",
				`'${dir.replaceAll("'", "''")}'`,
			),
		);
		expect(setAudit.status, setAudit.stdout + setAudit.stderr).toBe(0);
		const auditBefore = runPs(
			`(Get-Acl -LiteralPath '${dir.replaceAll("'", "''")}' -Audit).Sddl`,
		).stdout;
		expect(auditBefore).toContain("S:");
		const report = await checkDataDirAccess(dir);
		const repaired = runPs(psFixCommand(formatDataDirWarning(dir, report) ?? ""));
		expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
		const auditAfter = runPs(
			`(Get-Acl -LiteralPath '${dir.replaceAll("'", "''")}' -Audit).Sddl`,
		).stdout;
		expect(auditAfter.slice(auditAfter.indexOf("S:"))).toBe(
			auditBefore.slice(auditBefore.indexOf("S:")),
		);
	});
});

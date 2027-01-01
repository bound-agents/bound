import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type AclCommandRunner,
	dataDirFingerprint,
	enforceOwnerOnlyAcl,
	parseServiceOperator,
	parseWhoamiUserSid,
	serviceAccountSid,
} from "../owner-only-acl";
import {
	emptyVaultKeyRing,
	loadVaultKeyRingFile,
	mintVaultKey,
	writeVaultKeyRingFile,
} from "../vault-key-ring";

const SID = "S-1-5-21-1004336348-1177238915-682003330-1001";
const SERVICE_SID = serviceAccountSid("Bound");

/** `reg.exe query` output for a service installed by `SID` for `dir`. */
function installRecord(dir: string) {
	return {
		status: 0,
		stdout: `    DataDirOperator    REG_SZ    ${SID};${dataDirFingerprint(dir)}\r\n`,
	};
}

function recordingRunner(
	overrides: Partial<Record<string, { status: number; stdout?: string; stderr?: string }>> = {},
) {
	const calls: { command: string; args: readonly string[] }[] = [];
	const run: AclCommandRunner = (command, args) => {
		calls.push({ command, args });
		const base =
			command
				.split(/[\\/]/)
				.at(-1)
				?.replace(/\.exe$/i, "")
				.toLowerCase() ?? command;
		const o = overrides[base] ?? overrides[command];
		if (o) return { status: o.status, stdout: o.stdout ?? "", stderr: o.stderr ?? "" };
		if (base === "whoami") return { status: 0, stdout: `"DESKTOP\\user","${SID}"\r\n`, stderr: "" };
		return { status: 0, stdout: "processed file", stderr: "" };
	};
	return { run, calls };
}

describe("parseWhoamiUserSid", () => {
	it("extracts the SID from whoami /user /fo csv /nh output", () => {
		expect(parseWhoamiUserSid(`"DESKTOP\\user","${SID}"\r\n`)).toBe(SID);
	});
	it("returns null for empty or malformed output", () => {
		expect(parseWhoamiUserSid("")).toBeNull();
		expect(parseWhoamiUserSid('"DESKTOP\\user","not-a-sid"')).toBeNull();
		expect(parseWhoamiUserSid("garbage")).toBeNull();
	});
});

describe("parseServiceOperator", () => {
	it("reads the record from full reg.exe output with CRLF line endings", () => {
		const stdout = `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\X\r\n    DataDirOperator    REG_SZ    ${SID};abc123\r\n\r\n`;
		expect(parseServiceOperator(stdout)).toEqual({ sid: SID, fingerprint: "abc123" });
	});

	it("ends the SID at the first semicolon", () => {
		const stdout = `    DataDirOperator    REG_SZ    ${SID};abc;def\r\n`;
		expect(parseServiceOperator(stdout)).toEqual({ sid: SID, fingerprint: "abc;def" });
	});

	it("returns null without a separator or a fingerprint", () => {
		expect(parseServiceOperator(`    DataDirOperator    REG_SZ    ${SID}\r\n`)).toBeNull();
		expect(parseServiceOperator(`    DataDirOperator    REG_SZ    ${SID};\r\n`)).toBeNull();
	});
});

describe("dataDirFingerprint", () => {
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");

	it("ignores case, slash direction and trailing separators", () => {
		for (const dir of [
			"C:\\Bound\\data",
			"c:/bound/DATA",
			"C:\\Bound\\data\\",
			"C:\\Bound\\data\\\\//",
		])
			expect(dataDirFingerprint(dir)).toBe(sha("c:\\bound\\data"));
	});

	it("strips the separator of a drive root", () => {
		expect(dataDirFingerprint("C:\\")).toBe(sha("c:"));
	});
});

describe("enforceOwnerOnlyAcl (R-CS3)", () => {
	it("is a no-op off Windows", () => {
		const { run, calls } = recordingRunner();
		enforceOwnerOnlyAcl("/data/vault.key", { platform: "linux", run });
		enforceOwnerOnlyAcl("/data/vault.key", { platform: "darwin", run });
		expect(calls).toEqual([]);
	});

	it("drops inheritance and grants the user, Administrators and this directory's service", () => {
		const { run, calls } = recordingRunner({ reg: installRecord("c:\\DATA\\") });
		enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run });
		expect(calls).toEqual([
			{
				command: expect.stringMatching(/System32\\whoami\.exe$/),
				args: ["/user", "/fo", "csv", "/nh"],
			},
			{
				command: expect.stringMatching(/System32\\icacls\.exe$/),
				args: [
					"C:\\data\\vault.key",
					"/inheritance:r",
					"/grant:r",
					`*${SID}:(F)`,
					"/grant:r",
					"*S-1-5-32-544:(F)",
				],
			},
			{
				command: expect.stringMatching(/System32\\reg\.exe$/),
				args: [
					"query",
					"HKLM\\SYSTEM\\CurrentControlSet\\Services\\Bound\\Parameters",
					"/v",
					"DataDirOperator",
				],
			},
			{
				command: expect.stringMatching(/System32\\icacls\.exe$/),
				args: ["C:\\data\\vault.key", "/grant:r", `*${SERVICE_SID}:(R,D)`],
			},
		]);
	});

	it("gives the service nothing without an install record for this directory", () => {
		for (const reg of [{ status: 1 }, installRecord("C:\\other\\data")]) {
			const { run, calls } = recordingRunner({ reg });
			const warnings: string[] = [];
			enforceOwnerOnlyAcl("C:\\data\\vault.key", {
				platform: "win32",
				run,
				warn: (m) => warnings.push(m),
			});
			expect(calls.some((c) => c.args.some((a) => a.includes(SERVICE_SID)))).toBe(false);
			expect(warnings).toEqual([]);
		}
	});

	it("warns and still succeeds when the service cannot be granted access", () => {
		const { run: ok } = recordingRunner({ reg: installRecord("C:\\data") });
		const run: AclCommandRunner = (command, args) =>
			args.some((a) => a.includes(SERVICE_SID))
				? { status: 5, stdout: "", stderr: "grant refused" }
				: ok(command, args);
		const warnings: string[] = [];
		enforceOwnerOnlyAcl("C:\\data\\vault.key", {
			platform: "win32",
			run,
			warn: (m) => warnings.push(m),
		});
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("the Bound service");
		expect(warnings[0]).toContain("grant refused");
	});

	it("keeps the recorded operator's access when the service writes the file", () => {
		const { run, calls } = recordingRunner({
			whoami: { status: 0, stdout: `"NT SERVICE\\Bound","${SERVICE_SID}"\r\n` },
			reg: { status: 0, stdout: `    DataDirOperator    REG_SZ    ${SID};fingerprint\r\n` },
		});
		enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run });
		const acls = calls.filter((c) => /icacls\.exe$/.test(c.command));
		expect(acls).toHaveLength(2);
		expect(acls[0]?.args).toContain(`*${SERVICE_SID}:(F)`);
		expect(acls[0]?.args).toContain("*S-1-5-32-544:(F)");
		expect(acls[1]?.args).toEqual(["C:\\data\\vault.key", "/grant:r", `*${SID}:(R,D)`]);
	});

	it("grants nobody else when the recorded operator is missing or a group", () => {
		for (const reg of [
			{ status: 1 },
			{ status: 0, stdout: "    DataDirOperator    REG_SZ    S-1-1-0;fingerprint\r\n" },
		]) {
			const { run, calls } = recordingRunner({
				whoami: { status: 0, stdout: `"NT SERVICE\\Bound","${SERVICE_SID}"\r\n` },
				reg,
			});
			enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run });
			expect(calls.filter((c) => /icacls\.exe$/.test(c.command))).toHaveLength(1);
		}
	});

	it("fails closed when the SID cannot be resolved", () => {
		const { run, calls } = recordingRunner({ whoami: { status: 1, stderr: "access denied" } });
		expect(() => enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run })).toThrow(
			/access denied/,
		);
		expect(calls.map((c) => c.command)).toEqual([expect.stringMatching(/System32\\whoami\.exe$/)]);
	});

	it("fails closed when icacls fails", () => {
		const { run } = recordingRunner({ icacls: { status: 5, stderr: "Access is denied." } });
		expect(() => enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run })).toThrow(
			/icacls failed.*Access is denied/,
		);
	});
});

describe("writeVaultKeyRingFile owner-only ACL (R-CS3)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "vault-acl-"));
	});
	afterEach(() => cleanupTmpDirSync(dir));

	it("applies the ACL to the temp file before the rename on win32", () => {
		const path = join(dir, "vault.key");
		const { run, calls } = recordingRunner();
		const { ring } = mintVaultKey(emptyVaultKeyRing());
		writeVaultKeyRingFile(path, ring, { platform: "win32", run });
		const icacls = calls.find((c) => /icacls\.exe$/i.test(c.command));
		expect(icacls).toBeDefined();
		const target = icacls?.args[0] ?? "";
		expect(target).not.toBe(path);
		expect(target.startsWith(join(dir, ".vault.key."))).toBe(true);
		expect(loadVaultKeyRingFile(path)).toEqual(ring);
		expect(readdirSync(dir)).toEqual(["vault.key"]);
	});

	it("leaves neither the key file nor a temp file when the ACL cannot be applied", () => {
		const path = join(dir, "vault.key");
		const { run } = recordingRunner({ icacls: { status: 5, stderr: "denied" } });
		const { ring } = mintVaultKey(emptyVaultKeyRing());
		expect(() => writeVaultKeyRingFile(path, ring, { platform: "win32", run })).toThrow(/icacls/);
		expect(existsSync(path)).toBe(false);
		expect(readdirSync(dir)).toEqual([]);
	});

	it("does not invoke the ACL runner off Windows", () => {
		const path = join(dir, "vault.key");
		const { run, calls } = recordingRunner();
		writeVaultKeyRingFile(path, mintVaultKey(emptyVaultKeyRing()).ring, { platform: "linux", run });
		expect(calls).toEqual([]);
		expect(existsSync(path)).toBe(true);
	});
});

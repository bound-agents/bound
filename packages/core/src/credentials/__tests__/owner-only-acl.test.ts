import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { type AclCommandRunner, enforceOwnerOnlyAcl, parseWhoamiUserSid } from "../owner-only-acl";
import {
	emptyVaultKeyRing,
	loadVaultKeyRingFile,
	mintVaultKey,
	writeVaultKeyRingFile,
} from "../vault-key-ring";

const SID = "S-1-5-21-1004336348-1177238915-682003330-1001";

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

describe("enforceOwnerOnlyAcl (R-CS3)", () => {
	it("is a no-op off Windows", () => {
		const { run, calls } = recordingRunner();
		enforceOwnerOnlyAcl("/data/vault.key", { platform: "linux", run });
		enforceOwnerOnlyAcl("/data/vault.key", { platform: "darwin", run });
		expect(calls).toEqual([]);
	});

	it("drops inheritance and grants full control to the current user's SID only", () => {
		const { run, calls } = recordingRunner();
		enforceOwnerOnlyAcl("C:\\data\\vault.key", { platform: "win32", run });
		expect(calls).toEqual([
			{
				command: expect.stringMatching(/System32\\whoami\.exe$/),
				args: ["/user", "/fo", "csv", "/nh"],
			},
			{
				command: expect.stringMatching(/System32\\icacls\.exe$/),
				args: ["C:\\data\\vault.key", "/inheritance:r", "/grant:r", `*${SID}:(F)`],
			},
		]);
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

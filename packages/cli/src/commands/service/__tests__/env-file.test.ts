import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	parseEnvAssignment,
	parseServiceEnv,
	readServiceEnvFile,
	serializeServiceEnv,
	writeServiceEnvFile,
} from "../env-file";

const posixIt = it.skipIf(process.platform === "win32");

describe("parseServiceEnv", () => {
	it("parses KEY=VALUE lines, skipping blanks and comments", () => {
		const r = parseServiceEnv("# header\n\nA=1\n  # indented comment\nB_2=two words\n");
		expect(r.ok && [...r.value]).toEqual([
			["A", "1"],
			["B_2", "two words"],
		]);
	});

	it("keeps everything after the first = literally", () => {
		const r = parseServiceEnv('URL=https://x?a=b&c=d\nQ="quoted" $HOME\nEMPTY=\n');
		expect(r.ok && Object.fromEntries(r.value)).toEqual({
			URL: "https://x?a=b&c=d",
			Q: '"quoted" $HOME',
			EMPTY: "",
		});
	});

	it("accepts CRLF line endings", () => {
		const r = parseServiceEnv("A=1\r\nB=2\r\n");
		expect(r.ok && Object.fromEntries(r.value)).toEqual({ A: "1", B: "2" });
	});

	it("rejects a line without =", () => {
		const r = parseServiceEnv("A=1\nBROKEN\n");
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toContain("line 2");
	});

	it("rejects a bad key, including an export prefix", () => {
		for (const text of ["1A=x", "export A=x", "A-B=x", " A=x"]) {
			const r = parseServiceEnv(text);
			expect(r.ok).toBe(false);
			expect(!r.ok && r.error).toContain("invalid environment variable name");
		}
	});
});

describe("serializeServiceEnv", () => {
	it("sorts keys and round-trips through the parser", () => {
		const env = new Map([
			["Z", "last"],
			["A", "x=y"],
		]);
		const text = serializeServiceEnv(env);
		expect(text).toBe("A=x=y\nZ=last\n");
		const back = parseServiceEnv(text);
		expect(back.ok && Object.fromEntries(back.value)).toEqual({ A: "x=y", Z: "last" });
	});

	it("renders an empty map as an empty file", () => {
		expect(serializeServiceEnv(new Map())).toBe("");
	});

	it("rejects a value with a line break and a bad key", () => {
		expect(() => serializeServiceEnv(new Map([["A", "1\n2"]]))).toThrow("line break");
		expect(() => serializeServiceEnv(new Map([["A", "1\r"]]))).toThrow("line break");
		expect(() => serializeServiceEnv(new Map([["bad key", "1"]]))).toThrow(
			"invalid environment variable name",
		);
	});
});

describe("parseEnvAssignment", () => {
	it("takes KEY=VALUE as written", () => {
		const r = parseEnvAssignment("TOKEN=a=b", {});
		expect(r.ok && r.value).toEqual(["TOKEN", "a=b"]);
	});

	it("copies a bare KEY from the process environment", () => {
		const r = parseEnvAssignment("TOKEN", { TOKEN: "secret" });
		expect(r.ok && r.value).toEqual(["TOKEN", "secret"]);
	});

	it("names both forms when a bare KEY is unset", () => {
		const r = parseEnvAssignment("TOKEN", {});
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toBe(
			"--env TOKEN: TOKEN is not set in the current environment; pass --env TOKEN=<value> or export TOKEN first",
		);
	});

	it("says an existing service.env value is kept when the flag is omitted", () => {
		const r = parseEnvAssignment("TOKEN", {}, new Map([["TOKEN", "old"]]));
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toBe(
			"--env TOKEN: TOKEN is not set in the current environment; pass --env TOKEN=<value> or export TOKEN first (service.env already sets TOKEN; omit --env TOKEN to keep that value)",
		);
		// The existing value is never echoed back: it may be a secret.
		expect(!r.ok && r.error).not.toContain("old");
	});

	it("prefers the current environment over an existing service.env value", () => {
		const r = parseEnvAssignment("TOKEN", { TOKEN: "new" }, new Map([["TOKEN", "old"]]));
		expect(r.ok && r.value).toEqual(["TOKEN", "new"]);
	});

	it("rejects an invalid key", () => {
		expect(parseEnvAssignment("9X=1", {}).ok).toBe(false);
		expect(parseEnvAssignment("", {}).ok).toBe(false);
	});
});

describe("service.env file I/O", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-service-env-"));
	});
	afterEach(() => cleanupTmpDirSync(dir));

	it("reads a missing file as an empty environment", () => {
		const r = readServiceEnvFile(join(dir, "absent.env"));
		expect(r.ok && r.value.size).toBe(0);
	});

	it("writes atomically, creating the directory and leaving no tmp file", () => {
		const path = join(dir, "nested", "service.env");
		writeServiceEnvFile(path, new Map([["A", "1"]]));
		expect(readFileSync(path, "utf-8")).toBe("A=1\n");
		expect(existsSync(`${path}.tmp`)).toBe(false);
		const r = readServiceEnvFile(path);
		expect(r.ok && Object.fromEntries(r.value)).toEqual({ A: "1" });
	});

	posixIt("writes mode 0600 even when replacing a looser file", () => {
		const path = join(dir, "service.env");
		writeFileSync(path, "OLD=1\n", { mode: 0o644 });
		chmodSync(path, 0o644);
		writeServiceEnvFile(path, new Map([["NEW", "2"]]));
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});

	posixIt("refuses a group- or world-accessible file", () => {
		const path = join(dir, "service.env");
		writeFileSync(path, "A=1\n");
		for (const mode of [0o644, 0o640, 0o604]) {
			chmodSync(path, mode);
			const r = readServiceEnvFile(path);
			expect(r.ok).toBe(false);
			expect(!r.ok && r.error).toContain(`chmod 600 ${path}`);
			expect(!r.ok && r.error).toContain(mode.toString(8));
		}
	});

	it("skips the mode check on win32", () => {
		const path = join(dir, "service.env");
		writeFileSync(path, "A=1\n");
		chmodSync(path, 0o644);
		const r = readServiceEnvFile(path, "win32");
		expect(r.ok && Object.fromEntries(r.value)).toEqual({ A: "1" });
	});

	it("names the file in a parse error", () => {
		const path = join(dir, "service.env");
		writeFileSync(path, "BROKEN\n", { mode: 0o600 });
		chmodSync(path, 0o600);
		const r = readServiceEnvFile(path);
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toContain(`${path}: line 1`);
	});
});

it("rejects a bare name that only resolves to an Object.prototype member", () => {
	expect(parseEnvAssignment("__proto__", {}).ok).toBe(false);
});

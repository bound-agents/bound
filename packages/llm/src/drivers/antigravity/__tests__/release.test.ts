import { describe, expect, it } from "bun:test";
import {
	AGY_BINARY_PATH,
	AGY_RELEASE,
	agyArchFromUname,
	agyArgv,
	agyCommandEnv,
	agyHarnessSettings,
	checkAgyBinaryDigest,
} from "../release";

describe("pinned release (R-ET25)", () => {
	it("declares one version with a SHA-512 per Linux arch", () => {
		expect(AGY_RELEASE.version).toBe("1.6.5");
		expect(Object.keys(AGY_RELEASE.arches).sort()).toEqual(["linux-arm64", "linux-x64"]);
		for (const a of Object.values(AGY_RELEASE.arches)) {
			expect(a.binarySha512).toMatch(/^[0-9a-f]{128}$/);
			expect(a.tarballSha512).toMatch(/^[0-9a-f]{128}$/);
			expect(a.url).toContain(`/${AGY_RELEASE.version}-`);
		}
		expect(Object.isFrozen(AGY_RELEASE)).toBe(true);
		expect(Object.isFrozen(AGY_RELEASE.arches)).toBe(true);
	});
});

describe("binary digest (R-ET26)", () => {
	const arm = AGY_RELEASE.arches["linux-arm64"].binarySha512;
	it("accepts the declared digest, in any case", () => {
		expect(checkAgyBinaryDigest("linux-arm64", arm)).toEqual({ ok: true });
		expect(checkAgyBinaryDigest("linux-arm64", arm.toUpperCase())).toEqual({ ok: true });
	});
	it("rejects another digest, another arch's digest, and a missing arch", () => {
		const bad = checkAgyBinaryDigest("linux-arm64", "0".repeat(128));
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.reason).toContain("does not match");
		const x64 = AGY_RELEASE.arches["linux-x64"].binarySha512;
		expect(checkAgyBinaryDigest("linux-arm64", x64).ok).toBe(false);
		const none = checkAgyBinaryDigest(null, arm);
		expect(none.ok).toBe(false);
		if (!none.ok) expect(none.reason).toContain("architecture");
	});
	it("rejects a truncated digest that is a prefix of the declared one", () => {
		expect(checkAgyBinaryDigest("linux-arm64", arm.slice(0, 64)).ok).toBe(false);
		expect(checkAgyBinaryDigest("linux-arm64", "").ok).toBe(false);
	});
	it("maps uname to the declared arches only", () => {
		expect(agyArchFromUname("aarch64\n")).toBe("linux-arm64");
		expect(agyArchFromUname("x86_64")).toBe("linux-x64");
		expect(agyArchFromUname("armv7l")).toBeNull();
	});
});

describe("telemetry, self-update, surveys (R-ET22, R-ET23)", () => {
	it("passes --disable-telemetry only to acp, the one mode agy 1.6.5 defines it on", () => {
		expect(agyArgv("acp", [])).toEqual([
			AGY_BINARY_PATH,
			"acp",
			"--disable-telemetry",
			"--log-file",
			"/dev/null",
		]);
		const print = agyArgv("print", ["--model", "m"]);
		expect(print).toEqual([
			AGY_BINARY_PATH,
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--model",
			"m",
		]);
		expect(agyArgv("usage", [])).toEqual([AGY_BINARY_PATH, "usage", "--json"]);
	});
	it("sends acp's log to /dev/null, so no session's traffic outlives its deletion (R-ET112)", () => {
		const acp = agyArgv("acp", ["--settings", "/s.json"]);
		expect(acp.slice(-4)).toEqual(["--log-file", "/dev/null", "--settings", "/s.json"]);
		expect(agyArgv("print", [])).not.toContain("--log-file");
		expect(agyArgv("usage", [])).not.toContain("--log-file");
	});
	it("keeps self-update off in every process's environment", () => {
		expect(agyCommandEnv().AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
		expect(agyCommandEnv({ HOME: "/x" })).toMatchObject({
			HOME: "/x",
			AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		});
		expect(agyCommandEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "0" }).AGY_CLI_DISABLE_AUTO_UPDATE).toBe(
			"1",
		);
	});
	it("turns feedback surveys off in the harness configuration", () => {
		const s = agyHarnessSettings();
		expect(s.showFeedbackSurvey).toBe(false);
		const denied = agyHarnessSettings({ deny: ["command(*)"] });
		expect(denied.showFeedbackSurvey).toBe(false);
		expect(denied.permissions.deny).toEqual(["command(*)"]);
	});
});

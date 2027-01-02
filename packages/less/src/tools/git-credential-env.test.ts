import { describe, expect, it } from "bun:test";
import { buildLowboxEnv, credentialHelperValue } from "./git-credential-env";

const helperPath = "C:\\Program Files\\bound\\bound-lowbox.exe";

describe("buildLowboxEnv", () => {
	it("clears inherited helpers, then installs the broker helper", () => {
		const env = buildLowboxEnv({ PATH: "C:\\bin" }, { helperPath, pipeName: "\\\\.\\pipe\\x" });
		expect(env.GIT_CONFIG_COUNT).toBe("3");
		expect(env.GIT_CONFIG_KEY_0).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_0).toBe("");
		expect(env.GIT_CONFIG_KEY_1).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_1).toBe(
			"!'C:/Program Files/bound/bound-lowbox.exe' credential-helper",
		);
		expect(env.GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
		expect(env.GIT_CONFIG_VALUE_2).toBe("false");
		expect(env.BOUND_CREDENTIAL_PIPE).toBe("\\\\.\\pipe\\x");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GCM_INTERACTIVE).toBe("never");
		expect(env.PATH).toBe("C:\\bin");
	});

	it("appends after existing GIT_CONFIG_COUNT entries without clobbering them", () => {
		const env = buildLowboxEnv(
			{
				GIT_CONFIG_COUNT: "2",
				GIT_CONFIG_KEY_0: "a.b",
				GIT_CONFIG_VALUE_0: "1",
				GIT_CONFIG_KEY_1: "c.d",
				GIT_CONFIG_VALUE_1: "2",
			},
			{ helperPath },
		);
		expect(env.GIT_CONFIG_COUNT).toBe("5");
		expect(env.GIT_CONFIG_KEY_0).toBe("a.b");
		expect(env.GIT_CONFIG_VALUE_0).toBe("1");
		expect(env.GIT_CONFIG_KEY_1).toBe("c.d");
		expect(env.GIT_CONFIG_VALUE_1).toBe("2");
		expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_2).toBe("");
		expect(env.GIT_CONFIG_VALUE_3).toContain("credential-helper");
		expect(env.GIT_CONFIG_KEY_4).toBe("core.fsmonitor");
		expect(env.GIT_CONFIG_VALUE_4).toBe("false");
	});

	it("overrides an inherited core.fsmonitor without changing the base env (#1107)", () => {
		const base = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.fsmonitor",
			GIT_CONFIG_VALUE_0: "true",
		};
		const before = { ...base };
		const env = buildLowboxEnv(base, { helperPath });
		// Git takes the last value of a single-valued key, so the override must come last.
		const last = Number(env.GIT_CONFIG_COUNT) - 1;
		expect(env[`GIT_CONFIG_KEY_${last}`]).toBe("core.fsmonitor");
		expect(env[`GIT_CONFIG_VALUE_${last}`]).toBe("false");
		expect(base).toEqual(before);
	});

	it("treats a malformed count as zero and drops the pipe var without a broker", () => {
		const env = buildLowboxEnv(
			{ GIT_CONFIG_COUNT: "junk", BOUND_CREDENTIAL_PIPE: "stale", GONE: undefined },
			{ helperPath },
		);
		expect(env.GIT_CONFIG_COUNT).toBe("3");
		expect(env.BOUND_CREDENTIAL_PIPE).toBeUndefined();
		expect("GONE" in env).toBe(false);
	});

	it("turns off MSBuild file tracking unless the base env sets it (#1113)", () => {
		const env = buildLowboxEnv({ PATH: "C:\\bin" }, { helperPath });
		expect(env.TrackFileAccess).toBe("false");
		expect(env.MSBUILDDISABLENODEREUSE).toBe("1");
		expect(env.UseSharedCompilation).toBe("false");
		const inherited = buildLowboxEnv({ TrackFileAccess: "true" }, { helperPath });
		expect(inherited.TrackFileAccess).toBe("true");
	});

	it("escapes single quotes in the helper path", () => {
		expect(credentialHelperValue("C:\\it's\\h.exe")).toBe("!'C:/it'\\''s/h.exe' credential-helper");
	});
});

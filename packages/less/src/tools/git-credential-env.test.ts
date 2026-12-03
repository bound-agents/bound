import { describe, expect, it } from "bun:test";
import { buildLowboxEnv, credentialHelperValue } from "./git-credential-env";

const helperPath = "C:\\Program Files\\bound\\bound-lowbox.exe";

describe("buildLowboxEnv", () => {
	it("clears inherited helpers, then installs the broker helper", () => {
		const env = buildLowboxEnv({ PATH: "C:\\bin" }, { helperPath, pipeName: "\\\\.\\pipe\\x" });
		expect(env.GIT_CONFIG_COUNT).toBe("2");
		expect(env.GIT_CONFIG_KEY_0).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_0).toBe("");
		expect(env.GIT_CONFIG_KEY_1).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_1).toBe(
			"!'C:/Program Files/bound/bound-lowbox.exe' credential-helper",
		);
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
		expect(env.GIT_CONFIG_COUNT).toBe("4");
		expect(env.GIT_CONFIG_KEY_0).toBe("a.b");
		expect(env.GIT_CONFIG_VALUE_1).toBe("2");
		expect(env.GIT_CONFIG_KEY_2).toBe("credential.helper");
		expect(env.GIT_CONFIG_VALUE_2).toBe("");
		expect(env.GIT_CONFIG_VALUE_3).toContain("credential-helper");
	});

	it("treats a malformed count as zero and drops the pipe var without a broker", () => {
		const env = buildLowboxEnv(
			{ GIT_CONFIG_COUNT: "junk", BOUND_CREDENTIAL_PIPE: "stale", GONE: undefined },
			{ helperPath },
		);
		expect(env.GIT_CONFIG_COUNT).toBe("2");
		expect(env.BOUND_CREDENTIAL_PIPE).toBeUndefined();
		expect("GONE" in env).toBe(false);
	});

	it("escapes single quotes in the helper path", () => {
		expect(credentialHelperValue("C:\\it's\\h.exe")).toBe("!'C:/it'\\''s/h.exe' credential-helper");
	});
});

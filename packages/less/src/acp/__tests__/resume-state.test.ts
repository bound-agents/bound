import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ReexecOptions } from "../../session/reexec-handoff";
import {
	ACP_RESUME_FILE_ENV,
	type AcpResumeState,
	createAcpReexec,
	parseAcpResumeState,
	readAcpResumeFile,
	writeAcpResumeFile,
} from "../resume-state";

const state: AcpResumeState = {
	version: 1,
	initialize: { protocolVersion: 1, clientCapabilities: {} } as AcpResumeState["initialize"],
	sessions: [
		{
			sessionId: "thread-1",
			cwd: "/work/repo",
			mcpServers: [{ name: "fs", command: "mcp-fs", args: [], env: [] }],
			modelId: null,
			modeId: "default",
		},
	],
	pendingInput: Buffer.from('{"jsonrpc":"2.0"').toString("base64"),
};

describe("ACP resume state", () => {
	it("round-trips through a file that reading deletes", () => {
		const file = writeAcpResumeFile(state);
		expect(readAcpResumeFile(file)).toEqual(state);
		expect(existsSync(file)).toBe(false);
		expect(existsSync(dirname(file))).toBe(false);
	});

	it("rejects a missing file", () => {
		expect(() => readAcpResumeFile("/nonexistent/boundless-acp-resume-x/state.json")).toThrow(
			/cannot read/,
		);
	});

	it("names the first bad field", () => {
		expect(() => parseAcpResumeState({ ...state, version: 2 })).toThrow(/unsupported version 2/);
		expect(() => parseAcpResumeState({ ...state, pendingInput: 3 })).toThrow(/pendingInput/);
		expect(() =>
			parseAcpResumeState({ ...state, sessions: [{ ...state.sessions[0], modeId: "nope" }] }),
		).toThrow(/sessions\[0\]\.modeId/);
		expect(() =>
			parseAcpResumeState({ ...state, sessions: [{ ...state.sessions[0], cwd: "" }] }),
		).toThrow(/sessions\[0\]\.cwd/);
	});

	it("re-execs with this process's flags and the resume file in the env", async () => {
		let seen: ReexecOptions | null = null;
		const reexec = createAcpReexec({
			execPath: "/bin/bun",
			main: "/src/boundless.tsx",
			args: ["--acp", "--url", "http://x"],
			env: {},
			reexec: async (options) => {
				seen = options;
				return 0;
			},
		});
		expect(await reexec(state)).toBe(0);
		const options = seen as unknown as ReexecOptions;
		expect(options.buildArgv(null)).toEqual([
			"/bin/bun",
			"/src/boundless.tsx",
			"--acp",
			"--url",
			"http://x",
		]);
		const file = options.extraEnv?.[ACP_RESUME_FILE_ENV];
		expect(typeof file).toBe("string");
		expect(readAcpResumeFile(file as string)).toEqual(state);
	});
});

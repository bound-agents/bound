import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	execFailedMessage,
	REEXEC_FILE_ENV,
	REEXEC_TOKEN_ENV,
	readSupervisorHandoff,
	reexecBoundless,
	runReexecSupervisor,
	type SupervisorSpawn,
	takeReexecHandoff,
} from "../reexec-handoff";

type Env = Record<string, string | undefined>;

const argvFor = (threadId: string) => ["/bin/boundless", "--url", "http://x", "--attach", threadId];
const attachOf = (argv: readonly string[]) => argv[argv.indexOf("--attach") + 1];

/** A child-side reexecBoundless that must take the handoff path, never exec or nest. */
async function childRequestsReexec(env: Env, threadId: string): Promise<number> {
	return reexecBoundless({
		threadId,
		buildArgv: argvFor,
		env,
		platform: "darwin",
		execInPlace: () => {
			throw new Error("supervised child must not exec in place");
		},
		runSupervisor: () => {
			throw new Error("supervised child must not become a nested supervisor");
		},
	});
}

describe("runReexecSupervisor", () => {
	it("keeps multi-hop restarts single-level under one supervisor", async () => {
		const spawned: { argv: string[]; env: Env }[] = [];
		let depth = 0;
		let maxDepth = 0;
		const hops = ["t2", "t3", "t4"];
		const spawn: SupervisorSpawn = async (argv, env) => {
			depth++;
			maxDepth = Math.max(maxDepth, depth);
			spawned.push({ argv, env });
			try {
				const next = hops[spawned.length - 1];
				if (next !== undefined) return await childRequestsReexec(env, next);
				return 7;
			} finally {
				depth--;
			}
		};

		const code = await runReexecSupervisor({
			initialThreadId: "t1",
			buildArgv: argvFor,
			env: { PATH: "/usr/bin" },
			spawn,
		});

		expect(code).toBe(7);
		expect(spawned.map((s) => attachOf(s.argv))).toEqual(["t1", "t2", "t3", "t4"]);
		expect(maxDepth).toBe(1);
		const files = new Set(spawned.map((s) => s.env[REEXEC_FILE_ENV]));
		const tokens = new Set(spawned.map((s) => s.env[REEXEC_TOKEN_ENV]));
		expect(files.size).toBe(1);
		expect(tokens.size).toBe(1);
		expect(spawned[0]?.env.PATH).toBe("/usr/bin");
		const file = [...files][0] as string;
		expect(existsSync(file)).toBe(false);
		expect(existsSync(dirname(file))).toBe(false);
	});

	it("cleans the handoff file and directory when the child exits normally", async () => {
		let file = "";
		const code = await runReexecSupervisor({
			initialThreadId: "t1",
			buildArgv: argvFor,
			env: {},
			spawn: async (_argv, env) => {
				file = env[REEXEC_FILE_ENV] as string;
				expect(existsSync(dirname(file))).toBe(true);
				return 5;
			},
		});
		expect(code).toBe(5);
		expect(existsSync(file)).toBe(false);
		expect(existsSync(dirname(file))).toBe(false);
	});

	it("exits cleanly with the child's code on a token mismatch", async () => {
		let spawns = 0;
		let file = "";
		const code = await runReexecSupervisor({
			initialThreadId: "t1",
			buildArgv: argvFor,
			env: {},
			spawn: async (_argv, env) => {
				spawns++;
				file = env[REEXEC_FILE_ENV] as string;
				writeFileSync(file, JSON.stringify({ token: "not-the-token", threadId: "t9" }));
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(spawns).toBe(1);
		expect(existsSync(dirname(file))).toBe(false);
	});

	for (const [label, content] of [
		["non-JSON", "not json{"],
		["missing threadId", '{"token":"TOKEN"}'],
		["non-string threadId", '{"token":"TOKEN","threadId":42}'],
		["empty threadId", '{"token":"TOKEN","threadId":""}'],
		["JSON array", "[]"],
	] as const) {
		it(`exits cleanly on a malformed handoff file (${label})`, async () => {
			let spawns = 0;
			let file = "";
			const code = await runReexecSupervisor({
				initialThreadId: "t1",
				buildArgv: argvFor,
				env: {},
				spawn: async (_argv, env) => {
					spawns++;
					file = env[REEXEC_FILE_ENV] as string;
					writeFileSync(file, content.replace("TOKEN", env[REEXEC_TOKEN_ENV] as string));
					return 3;
				},
			});
			expect(code).toBe(3);
			expect(spawns).toBe(1);
			expect(existsSync(dirname(file))).toBe(false);
		});
	}

	it("still cleans up when spawning the child throws", async () => {
		let file = "";
		await expect(
			runReexecSupervisor({
				initialThreadId: "t1",
				buildArgv: argvFor,
				env: {},
				spawn: async (_argv, env) => {
					file = env[REEXEC_FILE_ENV] as string;
					throw new Error("spawn failed");
				},
			}),
		).rejects.toThrow("spawn failed");
		expect(existsSync(dirname(file))).toBe(false);
	});
});

describe("takeReexecHandoff", () => {
	it("returns the thread for a matching token and deletes the file", () => {
		const dir = mkdtempSync(join(tmpdir(), "reexec-take-"));
		try {
			const file = join(dir, "handoff.json");
			writeFileSync(file, JSON.stringify({ token: "abc", threadId: "t2" }));
			expect(takeReexecHandoff(file, "abc")).toEqual({ threadId: "t2" });
			expect(existsSync(file)).toBe(false);
			expect(takeReexecHandoff(file, "abc")).toBeNull();
		} finally {
			cleanupTmpDirSync(dir);
		}
	});
});

describe("draft sessions (#541)", () => {
	it("takeReexecHandoff returns a null-thread request for a draft restart", () => {
		const dir = mkdtempSync(join(tmpdir(), "reexec-take-"));
		try {
			const file = join(dir, "handoff.json");
			writeFileSync(file, JSON.stringify({ token: "abc", threadId: null }));
			expect(takeReexecHandoff(file, "abc")).toEqual({ threadId: null });
			expect(existsSync(file)).toBe(false);
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("a supervised draft child restarts without --attach", async () => {
		const draftArgv = (threadId: string | null) =>
			threadId === null ? ["/bin/boundless"] : ["/bin/boundless", "--attach", threadId];
		const spawned: string[][] = [];
		const code = await runReexecSupervisor({
			initialThreadId: null,
			buildArgv: draftArgv,
			env: {},
			spawn: async (argv, env) => {
				spawned.push(argv);
				if (spawned.length === 1) {
					return reexecBoundless({
						threadId: null,
						buildArgv: draftArgv,
						env,
						platform: "darwin",
						execInPlace: () => {
							throw new Error("supervised child must not exec in place");
						},
						runSupervisor: () => {
							throw new Error("supervised child must not nest a supervisor");
						},
					});
				}
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(spawned).toEqual([["/bin/boundless"], ["/bin/boundless"]]);
	});
});

describe("readSupervisorHandoff", () => {
	it("needs both the file and the token", () => {
		expect(readSupervisorHandoff({})).toBeNull();
		expect(readSupervisorHandoff({ [REEXEC_FILE_ENV]: "/f" })).toBeNull();
		expect(readSupervisorHandoff({ [REEXEC_TOKEN_ENV]: "t" })).toBeNull();
		expect(readSupervisorHandoff({ [REEXEC_FILE_ENV]: "/f", [REEXEC_TOKEN_ENV]: "t" })).toEqual({
			file: "/f",
			token: "t",
		});
	});
});

describe("reexecBoundless (unsupervised)", () => {
	it("execs in place on POSIX and returns only through the supervisor fallback", async () => {
		const calls: string[] = [];
		const code = await reexecBoundless({
			threadId: "t2",
			buildArgv: argvFor,
			env: { HOME: "/h" },
			platform: "linux",
			execInPlace: (argv, env) => {
				calls.push(`exec:${attachOf(argv)}:${env.HOME}`);
				return { ok: false, reason: "ENOENT" };
			},
			runSupervisor: async (opts) => {
				calls.push(`supervise:${opts.initialThreadId}`);
				return 4;
			},
		});
		expect(code).toBe(4);
		expect(calls).toEqual(["exec:t2:/h", "supervise:t2"]);
	});

	it("reports the exec failure reason before supervising (#565)", async () => {
		const calls: string[] = [];
		await reexecBoundless({
			threadId: "t2",
			buildArgv: argvFor,
			env: {},
			platform: "darwin",
			execInPlace: () => ({ ok: false, reason: "execve failed: ENOENT (errno 2)" }),
			onExecFailed: (reason) => calls.push(`failed:${reason}`),
			runSupervisor: async () => {
				calls.push("supervise");
				return 0;
			},
		});
		expect(calls).toEqual(["failed:execve failed: ENOENT (errno 2)", "supervise"]);
		expect(execFailedMessage("execve failed: ENOENT (errno 2)")).toBe(
			"boundless: in-place re-exec failed (execve failed: ENOENT (errno 2)); falling back to the supervisor.\n",
		);
	});

	it("goes straight to the supervisor on Windows", async () => {
		const calls: string[] = [];
		const code = await reexecBoundless({
			threadId: "t2",
			buildArgv: argvFor,
			env: {},
			platform: "win32",
			execInPlace: () => {
				calls.push("exec");
				return { ok: false, reason: "n/a" };
			},
			runSupervisor: async (opts) => {
				calls.push(`supervise:${opts.initialThreadId}`);
				return 0;
			},
		});
		expect(code).toBe(0);
		expect(calls).toEqual(["supervise:t2"]);
	});

	it("falls back to a supervisor when the supervisor's handoff file cannot be written", async () => {
		const calls: string[] = [];
		const code = await reexecBoundless({
			threadId: "t2",
			buildArgv: argvFor,
			env: {
				[REEXEC_FILE_ENV]: join(tmpdir(), "missing-reexec-dir", "nested", "handoff.json"),
				[REEXEC_TOKEN_ENV]: "tok",
			},
			platform: "win32",
			execInPlace: () => ({ ok: false, reason: "n/a" }),
			runSupervisor: async (opts) => {
				calls.push(`supervise:${opts.initialThreadId}`);
				expect(opts.env[REEXEC_FILE_ENV]).toBeUndefined();
				expect(opts.env[REEXEC_TOKEN_ENV]).toBeUndefined();
				return 2;
			},
		});
		expect(code).toBe(2);
		expect(calls).toEqual(["supervise:t2"]);
	});
});

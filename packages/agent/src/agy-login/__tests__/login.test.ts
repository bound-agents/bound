/**
 * The Antigravity login on guest disk and its controller
 * (2026-12-29-antigravity-external-turns.md R-ET61, R-ET63, R-ET65, R-ET66, R-ET69, R-ET169).
 */
import { describe, expect, it } from "bun:test";
import type { UnkernelExecResult } from "@bound/sandbox";
import { agyLayerPaths } from "../../agy-guest/namespace";
import {
	AGY_LOGIN_ENV,
	AGY_LOGIN_FILES,
	AgyLoginController,
	AgySignedOutError,
	agyLoginSweepScript,
	agyStageLoginFileScript,
	captureAgyLogin,
	decodeAgyLogin,
	encodeAgyLogin,
	stageAgyLogin,
} from "../login";

const SECRET_A = Buffer.from("token-A-SECRET").toString("base64");
const SECRET_B = Buffer.from("session-B-SECRET").toString("base64");
const LOGIN = encodeAgyLogin({
	"antigravity-cli/antigravity-oauth-token-unified": SECRET_A,
	"antigravity-cli/antigravity-oauth-token-unified-session": SECRET_B,
});
const ROOT = "/data/agy-layers";

class FakeExec {
	calls: { command: string; stdin?: string }[] = [];
	exitCode = 0;
	stdout = "";
	stderr = "";
	async exec(command: string, options?: { stdin?: string }): Promise<UnkernelExecResult> {
		this.calls.push({ command, ...(options?.stdin !== undefined && { stdin: options.stdin }) });
		return {
			stdout: this.stdout,
			stderr: this.stderr,
			exitCode: this.exitCode,
			timedOut: false,
			aborted: false,
		};
	}
}

function controller(opts: { login?: string | null; gateFirstStage?: boolean } = {}) {
	const exec = new FakeExec();
	const order: string[] = [];
	let releaseTurns!: () => void;
	const turns = new Promise<void>((r) => {
		releaseTurns = r;
	});
	let releaseStage!: () => void;
	const stageGate = new Promise<void>((r) => {
		releaseStage = r;
	});
	let gated = opts.gateFirstStage === true;
	const c = new AgyLoginController({
		exec: {
			exec: async (cmd, o) => {
				const sweep = cmd.includes("antigravity-oauth-token-unified*");
				if (!sweep && gated) {
					gated = false;
					await stageGate;
				}
				order.push(sweep ? "sweep" : "exec");
				return exec.exec(cmd, o);
			},
		},
		harnesses: {
			waitForOpenTurns: async () => {
				order.push("wait");
				await turns;
				order.push("turns-ended");
			},
			stopAll: async () => {
				order.push("stop");
			},
		},
		readLogin: () => (opts.login === undefined ? LOGIN : opts.login),
		deleteCredential: () => order.push("tombstone"),
		layerRoot: ROOT,
	});
	return { c, exec, order, releaseTurns, releaseStage };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("login bundle (R-ET63)", () => {
	it("round-trips the two declared files byte for byte", () => {
		const files = decodeAgyLogin(LOGIN);
		expect(files["antigravity-cli/antigravity-oauth-token-unified"]).toBe(SECRET_A);
		expect(files["antigravity-cli/antigravity-oauth-token-unified-session"]).toBe(SECRET_B);
		expect(AGY_LOGIN_FILES).toEqual([
			"antigravity-cli/antigravity-oauth-token-unified",
			"antigravity-cli/antigravity-oauth-token-unified-session",
		]);
	});

	it("rejects any other file name, so no path comes from the row", () => {
		const evil = JSON.stringify({
			files: {
				"antigravity-cli/antigravity-oauth-token-unified": SECRET_A,
				"../../../etc/passwd": SECRET_B,
			},
		});
		expect(() => decodeAgyLogin(evil)).toThrow(/not a login bundle/);
		const extra = JSON.stringify({
			files: { ...JSON.parse(LOGIN).files, "antigravity-cli/x": SECRET_A },
		});
		expect(() => decodeAgyLogin(extra)).toThrow(/not a login bundle/);
	});

	it("rejects a value that is not base64 (no shell text reaches stdin decoding)", () => {
		const bad = JSON.stringify({
			files: {
				...JSON.parse(LOGIN).files,
				"antigravity-cli/antigravity-oauth-token-unified": "a'b",
			},
		});
		expect(() => decodeAgyLogin(bad)).toThrow(/not a login bundle/);
	});

	it("rejects empty and non-canonical base64", () => {
		const files = JSON.parse(LOGIN).files;
		for (const value of ["", "abc", "QR==", "QQ="]) {
			const bad = JSON.stringify({
				files: { ...files, "antigravity-cli/antigravity-oauth-token-unified": value },
			});
			expect(() => decodeAgyLogin(bad)).toThrow(/not a login bundle/);
		}
	});

	it("a decode error never carries the login bytes (R-ET169)", () => {
		try {
			decodeAgyLogin(`{"files":${JSON.stringify({ secret: SECRET_A })}`);
		} catch (error) {
			expect(String(error)).not.toContain(SECRET_A);
		}
	});

	it("always runs agy login with file token storage and no self-update", () => {
		expect(AGY_LOGIN_ENV).toEqual({
			AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
			AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		});
	});
});

describe("staging (R-ET65, R-ET169)", () => {
	const paths = agyLayerPaths(ROOT, "thread-1");

	it("writes each file from stdin, mode 0600 under 0700 dirs, never in argv", async () => {
		const exec = new FakeExec();
		await stageAgyLogin(exec, paths, LOGIN);
		expect(exec.calls.map((c) => c.stdin)).toEqual([SECRET_A, SECRET_B]);
		for (const call of exec.calls) {
			expect(call.command).not.toContain(SECRET_A);
			expect(call.command).not.toContain(SECRET_B);
			expect(call.command).toContain("umask 077");
			expect(call.command).toContain(
				"chmod 0700 '/data/agy-layers/thread-1/upper/root/.gemini' '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli'",
			);
			expect(call.command).toContain("base64 -d >");
		}
		expect(exec.calls[0]?.command).toContain(
			"chmod 0600 '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified.tmp'",
		);
		expect(exec.calls[1]?.command).toContain(
			"mv -f -- '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified-session.tmp' '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified-session'",
		);
	});

	it("refuses a layer whose ~/.gemini path holds a link", () => {
		const script = agyStageLoginFileScript(
			paths,
			"antigravity-cli/antigravity-oauth-token-unified",
		);
		const checks = script.split("\n").filter((l) => l.includes('[ -L "$p" ] && exit 3'));
		expect(checks).toHaveLength(2);
		expect(checks[0]).toContain("'/data/agy-layers/thread-1/upper/root/.gemini'");
		expect(checks[0]).toContain("'/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli'");
		// Checked again after mkdir, before the write.
		const lines = script.split("\n");
		expect(lines.findIndex((l) => l.startsWith("mkdir"))).toBeLessThan(
			lines.lastIndexOf(checks[1] as string),
		);
	});

	it("a failure reports the exit code only, never stderr or the login", async () => {
		const exec = new FakeExec();
		exec.exitCode = 3;
		exec.stderr = `base64: invalid input ${SECRET_A}`;
		const error = await stageAgyLogin(exec, paths, LOGIN).catch((e) => e);
		expect(String(error)).toBe("Error: staging the Antigravity login failed (exit 3)");
	});

	it("capture reads both files as base64 into a bundle", async () => {
		const exec = new FakeExec();
		exec.stdout = `${SECRET_A}\n`;
		const login = await captureAgyLogin(exec, paths);
		expect(decodeAgyLogin(login)["antigravity-cli/antigravity-oauth-token-unified-session"]).toBe(
			SECRET_A,
		);
		expect(exec.calls.map((c) => c.command)).toEqual([
			"base64 -w0 -- '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified'",
			"base64 -w0 -- '/data/agy-layers/thread-1/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified-session'",
		]);
	});

	it("capture refuses an empty file", async () => {
		const exec = new FakeExec();
		await expect(captureAgyLogin(exec, paths)).rejects.toThrow(/empty/);
	});

	it("capture refuses output that is not canonical base64", async () => {
		for (const out of ["abc", "QR=="]) {
			const exec = new FakeExec();
			exec.stdout = out;
			await expect(captureAgyLogin(exec, paths)).rejects.toThrow(
				/reading the Antigravity login failed/,
			);
		}
	});

	it("writes the temporary file with noclobber, in a namespace with nothing running", () => {
		const script = agyStageLoginFileScript(
			paths,
			"antigravity-cli/antigravity-oauth-token-unified",
		);
		const lines = script.split("\n");
		const write = lines.findIndex((l) => l.startsWith("base64 -d >"));
		expect(lines.slice(0, write)).toContain("set -C");
		expect(lines.findIndex((l) => l.startsWith("rm -f --"))).toBeLessThan(write);
	});
});

describe("disk sweep (R-ET61, R-ET69)", () => {
	it("deletes every login file from every layer on the data disk", () => {
		const script = agyLoginSweepScript(ROOT);
		expect(script).toContain(
			"for f in '/data/agy-layers'/*/upper/root/.gemini/antigravity-cli/antigravity-oauth-token-unified*; do",
		);
		expect(script).toContain('rm -f -- "$f" || exit 1');
		expect(script.startsWith("[ -d '/data/agy-layers' ] || exit 0")).toBe(true);
	});

	it("refuses an unsafe root", () => {
		expect(() => agyLoginSweepScript("/data/../etc")).toThrow(/invalid harness layer root/);
		expect(() => agyLoginSweepScript("/data/a'b")).toThrow(/invalid harness layer root/);
	});
});

describe("AgyLoginController", () => {
	it("stages only on the leader, and not when signed out (R-ET65)", async () => {
		const { c, exec } = controller();
		await expect(c.stageFor("t1")).rejects.toThrow(/only the Antigravity leader/);
		expect(exec.calls).toHaveLength(0);
		c.becameLeader();
		await c.stageFor("t1");
		expect(exec.calls).toHaveLength(2);
		const out = controller({ login: null });
		out.c.becameLeader();
		await expect(out.c.stageFor("t1")).rejects.toBeInstanceOf(AgySignedOutError);
		expect(out.exec.calls).toHaveLength(0);
	});

	it("rejects an unsafe run ID before anything else", async () => {
		const { c } = controller();
		c.becameLeader();
		await expect(c.stageFor("../x")).rejects.toThrow(/invalid harness run ID/);
	});

	it("leadership loss waits for open turns, stops harnesses, then sweeps (R-ET61)", async () => {
		const { c, order, releaseTurns } = controller();
		c.becameLeader();
		const done = c.onLeadershipLost();
		await Promise.resolve();
		expect(c.isLeader).toBe(false);
		expect(order).toEqual(["wait"]);
		releaseTurns();
		await done;
		expect(order).toEqual(["wait", "turns-ended", "stop", "sweep"]);
		await expect(c.stageFor("t1")).rejects.toThrow(/only the Antigravity leader/);
	});

	it("sign-out tombstones, stops every harness, and sweeps (R-ET69)", async () => {
		const { c, order } = controller();
		c.becameLeader();
		await c.signOut();
		expect(order).toEqual(["tombstone", "stop", "sweep"]);
	});

	it("a host that only sees the tombstone still stops and sweeps, leader or not (R-ET69)", async () => {
		const { c, order } = controller();
		await c.onCredentialDeleted();
		expect(order).toEqual(["stop", "sweep"]);
	});

	it("a rejected login signs the provider out (R-ET66)", async () => {
		const { c, order } = controller();
		c.becameLeader();
		await c.onLoginRejected();
		expect(order).toEqual(["tombstone", "stop", "sweep"]);
	});

	it("a failed sweep fails loudly, with the exit code only", async () => {
		const { c, exec } = controller();
		exec.exitCode = 1;
		exec.stderr = `rm: ${SECRET_A}`;
		await expect(c.onCredentialDeleted()).rejects.toThrow(
			/^deleting the Antigravity login failed \(exit 1\)$/,
		);
	});

	it("a sign-out during staging sweeps the fresh copy and fails the stage (R-ET69)", async () => {
		const { c, order, releaseStage } = controller({ gateFirstStage: true });
		c.becameLeader();
		const staged = c.stageFor("t1").catch((e: unknown) => e);
		await tick();
		const out = c.signOut();
		await tick();
		releaseStage();
		await out;
		expect(await staged).toBeInstanceOf(AgySignedOutError);
		expect(order.at(-1)).toBe("sweep");
		expect(order.lastIndexOf("exec")).toBeLessThan(order.indexOf("sweep"));
	});

	it("leadership lost during staging sweeps the fresh copy and fails the stage (R-ET61)", async () => {
		const { c, order, releaseStage, releaseTurns } = controller({ gateFirstStage: true });
		c.becameLeader();
		const staged = c.stageFor("t1").catch((e: unknown) => e);
		await tick();
		const lost = c.onLeadershipLost();
		releaseTurns();
		await tick();
		releaseStage();
		await lost;
		const error = await staged;
		expect(String(error)).toMatch(/only the Antigravity leader/);
		expect(order.at(-1)).toBe("sweep");
		expect(order.lastIndexOf("exec")).toBeLessThan(order.indexOf("sweep"));
	});

	it("a leader that regains leadership mid-stage still sweeps the stale copy", async () => {
		const { c, order, releaseStage, releaseTurns } = controller({ gateFirstStage: true });
		c.becameLeader();
		const staged = c.stageFor("t1").catch((e: unknown) => e);
		await tick();
		const lost = c.onLeadershipLost();
		releaseTurns();
		await tick();
		c.becameLeader();
		releaseStage();
		await lost;
		expect(await staged).toBeInstanceOf(Error);
		expect(order.at(-1)).toBe("sweep");
	});
});

describe("one-off login files (R-ET13, R-ET63, R-ET65)", () => {
	it("gives the leader both login files as owner-only opaque base64 under ~/.gemini", () => {
		const { c } = controller();
		c.becameLeader();
		expect(c.oneOffLoginFiles().files).toEqual([
			{
				path: "/root/.gemini/antigravity-cli/antigravity-oauth-token-unified",
				content: SECRET_A,
				encoding: "base64",
				mode: "0600",
			},
			{
				path: "/root/.gemini/antigravity-cli/antigravity-oauth-token-unified-session",
				content: SECRET_B,
				encoding: "base64",
				mode: "0600",
			},
		]);
	});

	it("passes bytes that are not text through unchanged", () => {
		const binary = Buffer.from([0xff, 0xfe]).toString("base64");
		const { c } = controller({
			login: encodeAgyLogin({
				"antigravity-cli/antigravity-oauth-token-unified": binary,
				"antigravity-cli/antigravity-oauth-token-unified-session": SECRET_B,
			}),
		});
		c.becameLeader();
		expect(c.oneOffLoginFiles().files[0]?.content).toBe(binary);
	});

	it("refuses a follower and a signed-out host", () => {
		expect(() => controller().c.oneOffLoginFiles()).toThrow(/leader/);
		const signedOut = controller({ login: null }).c;
		signedOut.becameLeader();
		expect(() => signedOut.oneOffLoginFiles()).toThrow(AgySignedOutError);
	});

	it("verify passes while nothing changed, and throws after a sign-out or leadership loss", async () => {
		const { c, releaseTurns } = controller();
		c.becameLeader();
		const fresh = c.oneOffLoginFiles();
		expect(() => fresh.verify()).not.toThrow();
		await c.signOut();
		expect(() => fresh.verify()).toThrow(AgySignedOutError);

		const other = controller();
		other.c.becameLeader();
		const taken = other.c.oneOffLoginFiles();
		const lost = other.c.onLeadershipLost();
		expect(() => taken.verify()).toThrow(/leader/);
		other.releaseTurns();
		await lost;
		releaseTurns();
	});
});

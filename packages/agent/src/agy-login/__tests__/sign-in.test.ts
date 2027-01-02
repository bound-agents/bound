/**
 * Antigravity sign-in (2026-12-29-antigravity-external-turns.md R-ET24, R-ET64,
 * R-ET67, R-ET68, R-ET169).
 */
import { describe, expect, it } from "bun:test";
import type { UnkernelExecResult, UnkernelSubprocess, UnkernelSubprocessEnd } from "@bound/sandbox";
import { agyLayerPaths } from "../../agy-guest/namespace";
import { decodeAgyLogin } from "../login";
import {
	AGY_LOGIN_COMMAND,
	AGY_LOGIN_STATUS_COMMAND,
	AGY_TELEMETRY_NOTICE,
	AgySignInError,
	type AgySignInGuest,
	AgySignInSession,
} from "../sign-in";

const CODE = "4/0AUTH-CODE-SECRET";
const TOKEN = Buffer.from("TOKEN-SECRET").toString("base64");
const URL = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=y";

function stream(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(c) {
			if (text) c.enqueue(new TextEncoder().encode(text));
			c.close();
		},
	});
}

class FakeProc implements UnkernelSubprocess {
	readonly pid = 7;
	written: string[] = [];
	killed: string[] = [];
	/** Whether kill() ends the program; off to model an exit racing the kill. */
	killEnds = true;
	private finish!: (e: UnkernelSubprocessEnd) => void;
	readonly ended = new Promise<UnkernelSubprocessEnd>((r) => {
		this.finish = r;
	});
	readonly stdin: WritableStream<Uint8Array | string>;
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	constructor(
		out: string | ReadableStream<Uint8Array>,
		err: string,
		exitOnStdinClose: number | null,
		immediateExit?: number,
	) {
		this.stdout = typeof out === "string" ? stream(out) : out;
		this.stderr = stream(err);
		this.stdin = new WritableStream({
			write: (chunk) => {
				this.written.push(String(chunk));
			},
			close: () => {
				if (exitOnStdinClose !== null) this.finish({ kind: "exit", exitCode: exitOnStdinClose });
			},
		});
		if (immediateExit !== undefined) this.finish({ kind: "exit", exitCode: immediateExit });
	}
	kill(signal = "SIGTERM") {
		this.killed.push(signal);
		if (this.killEnds) this.finish({ kind: "signal", exitCode: null, signal: 9 });
	}
	exit(exitCode: number) {
		this.finish({ kind: "exit", exitCode });
	}
	async close() {}
}

interface Script {
	loginOut?: string;
	loginStdout?: ReadableStream<Uint8Array>;
	loginErr?: string;
	loginExit?: number;
	/** agy login never exits after the code. */
	loginHangs?: boolean;
	statusOut?: string;
	statusErr?: string;
	statusExit?: number;
	/** agy login --status never exits. */
	statusHangs?: boolean;
	captureOut?: string;
	/** Runs inside every capture command. */
	onCapture?: () => void;
	/** `seal` throws an error carrying this text. */
	sealError?: string;
	/** Ending the namespace fails, with the login in the error text. */
	endError?: boolean;
}

function setup(script: Script = {}, leader = { value: true }) {
	const starts: { command: readonly string[]; env: Record<string, string> }[] = [];
	const execs: string[] = [];
	const ended: string[] = [];
	const sealed: string[] = [];
	const procs: FakeProc[] = [];
	const guest: AgySignInGuest = {
		paths: (runId) => agyLayerPaths("/data/agy-layers", runId),
		async start(_runId, command, env) {
			starts.push({ command, env });
			const p =
				command[2] === "--status"
					? new FakeProc(
							script.statusOut ?? "Signed in as ada@example.com\n",
							script.statusErr ?? "",
							null,
							script.statusHangs ? undefined : (script.statusExit ?? 0),
						)
					: new FakeProc(
							script.loginStdout ?? script.loginOut ?? `Open this URL:\n${URL}\nEnter code: `,
							script.loginErr ?? "",
							script.loginHangs ? null : (script.loginExit ?? 0),
						);
			procs.push(p);
			return p;
		},
		async end(runId) {
			ended.push(runId);
			if (script.endError) throw new Error(`rm: cannot remove ${TOKEN}`);
		},
		async exec(command: string): Promise<UnkernelExecResult> {
			execs.push(command);
			script.onCapture?.();
			return {
				stdout: script.captureOut ?? TOKEN,
				stderr: "",
				exitCode: 0,
				timedOut: false,
				aborted: false,
			};
		},
	};
	const session = new AgySignInSession({
		guest,
		runId: "signin-1",
		isLeader: () => leader.value,
		seal: (l) => {
			if (script.sealError !== undefined) throw new Error(script.sealError);
			sealed.push(l);
		},
		urlTimeoutMs: 200,
		codeTimeoutMs: 200,
	});
	return { session, starts, execs, ended, sealed, procs, leader };
}

describe("AgySignInSession", () => {
	it("begins agy login --no-browser with file token storage and shows URL + telemetry notice (R-ET24, R-ET67)", async () => {
		const { session, starts } = setup();
		const shown = await session.begin();
		expect(shown).toEqual({ url: URL, notice: AGY_TELEMETRY_NOTICE });
		expect(starts[0]?.command).toEqual(AGY_LOGIN_COMMAND);
		expect(AGY_LOGIN_COMMAND).toEqual(["agy", "login", "--no-browser"]);
		expect(starts[0]?.env).toEqual({
			AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
			AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		});
		expect(session.state.phase).toBe("awaiting_code");
		expect(AGY_TELEMETRY_NOTICE).toContain("Enable Telemetry");
		expect(AGY_TELEMETRY_NOTICE).toContain("cannot change it");
		// Nothing passes a telemetry flag to agy, so the notice claims none (R-ET24).
		expect(AGY_TELEMETRY_NOTICE).not.toMatch(/option off|starts Antigravity/);
	});

	it("finds the URL on stderr too", async () => {
		const { session } = setup({ loginOut: "", loginErr: `visit ${URL}\n` });
		expect((await session.begin()).url).toBe(URL);
	});

	it("refuses to begin off the leader (R-ET67)", async () => {
		const { session, starts } = setup({}, { value: false });
		await expect(session.begin()).rejects.toThrow(/leader/);
		expect(starts).toHaveLength(0);
	});

	it("a login that prints no URL fails and cleans up", async () => {
		const { session, ended } = setup({ loginOut: "nothing here" });
		await expect(session.begin()).rejects.toThrow(/printed no sign-in URL/);
		expect(session.state.phase).toBe("failed");
		expect(ended).toEqual(["signin-1"]);
	});

	it("feeds the code on stdin, runs --status, and awaits confirmation of the named account (R-ET67, R-ET68)", async () => {
		const { session, starts, procs, sealed } = setup();
		await session.begin();
		const shown = await session.submitCode(`  ${CODE} `);
		expect(procs[0]?.written).toEqual([`${CODE}\n`]);
		expect(starts[1]?.command).toEqual(AGY_LOGIN_STATUS_COMMAND);
		expect(starts[1]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
		for (const s of starts) expect(s.command.join(" ")).not.toContain(CODE);
		expect(shown).toEqual({ account: "ada@example.com", notice: AGY_TELEMETRY_NOTICE });
		expect(session.state).toEqual({
			phase: "awaiting_confirmation",
			account: "ada@example.com",
			notice: AGY_TELEMETRY_NOTICE,
		});
		expect(sealed).toHaveLength(0);
	});

	it("writes the credential only after the operator confirms that account (R-ET64, R-ET68)", async () => {
		const { session, sealed, ended } = setup();
		await session.begin();
		await session.submitCode(CODE);
		await session.confirm("ada@example.com");
		expect(sealed).toHaveLength(1);
		expect(
			decodeAgyLogin(sealed[0] as string)["antigravity-cli/antigravity-oauth-token-unified"],
		).toBe(TOKEN);
		expect(session.state).toEqual({ phase: "signed_in", account: "ada@example.com" });
		expect(ended).toEqual(["signin-1"]);
	});

	it("a mismatched confirmation seals nothing and deletes the layer", async () => {
		const { session, sealed, ended, execs } = setup();
		await session.begin();
		await session.submitCode(CODE);
		await expect(session.confirm("eve@example.com")).rejects.toThrow(/not the signed-in account/);
		expect(sealed).toHaveLength(0);
		expect(execs).toHaveLength(0);
		expect(ended).toEqual(["signin-1"]);
		expect(session.state.phase).toBe("failed");
	});

	it("confirm refuses before --status named an account", async () => {
		const { session, sealed } = setup();
		await session.begin();
		await expect(session.confirm("ada@example.com")).rejects.toBeInstanceOf(AgySignInError);
		expect(sealed).toHaveLength(0);
	});

	it("a host that lost leadership before confirmation seals nothing", async () => {
		const { session, sealed, leader } = setup();
		await session.begin();
		await session.submitCode(CODE);
		leader.value = false;
		await expect(session.confirm("ada@example.com")).rejects.toThrow(
			/no longer the Antigravity leader/,
		);
		expect(sealed).toHaveLength(0);
	});

	it("cancel deletes the layer and seals nothing", async () => {
		const { session, sealed, ended, procs } = setup();
		await session.begin();
		await session.cancel();
		expect(procs[0]?.killed).toEqual(["SIGKILL"]);
		expect(ended).toEqual(["signin-1"]);
		expect(sealed).toHaveLength(0);
		expect(session.state.phase).toBe("cancelled");
	});

	it("an unusable login per --status fails without the code or output in the error (R-ET169)", async () => {
		const { session, sealed, ended } = setup({ statusExit: 1, statusOut: `bad ${CODE}` });
		await session.begin();
		const error = await session.submitCode(CODE).catch((e) => e);
		expect(String(error)).toContain("not usable (exit 1)");
		expect(String(error)).not.toContain(CODE);
		expect(JSON.stringify(session.state)).not.toContain(CODE);
		expect(sealed).toHaveLength(0);
		expect(ended).toEqual(["signin-1"]);
	});

	it("a failing agy login reports only its exit code", async () => {
		const { session } = setup({ loginExit: 2, loginErr: `echo ${CODE}` });
		await session.begin();
		const error = await session.submitCode(CODE).catch((e) => e);
		expect(String(error)).toContain("agy login failed (exit 2)");
		expect(String(error)).not.toContain(CODE);
	});

	it("a status that names no account fails", async () => {
		const { session, sealed } = setup({ statusOut: "Signed in\n" });
		await session.begin();
		await expect(session.submitCode(CODE)).rejects.toThrow(/names no account/);
		expect(sealed).toHaveLength(0);
	});

	it("refuses a multi-line code, so nothing else reaches agy's stdin", async () => {
		const { session, procs } = setup();
		await session.begin();
		await expect(session.submitCode(`${CODE}\nextra`)).rejects.toThrow(/not one line/);
		expect(procs[0]?.written).toEqual([]);
	});

	it("a foreign error is reported without its text, which may carry the login (R-ET169)", async () => {
		const { session, ended } = setup({ sealError: `disk full writing ${TOKEN}` });
		await session.begin();
		await session.submitCode(CODE);
		const error = await session.confirm("ada@example.com").catch((e) => e);
		expect(String(error)).toBe("Error: sign-in failed");
		expect(JSON.stringify(session.state)).not.toContain(TOKEN);
		expect(ended).toEqual(["signin-1"]);
	});

	it("strips sentence punctuation after the sign-in URL", async () => {
		const wrapped = setup({ loginOut: `Open this URL (${URL}).\n` });
		expect((await wrapped.session.begin()).url).toBe(URL);
		const listed = setup({ loginOut: `${URL}, then enter the code\n` });
		expect((await listed.session.begin()).url).toBe(URL);
	});

	it("keeps reading agy login's output after the URL, so its pipe never fills", async () => {
		const enc = new TextEncoder();
		let pulls = 0;
		const loginStdout = new ReadableStream<Uint8Array>(
			{
				pull(c) {
					pulls++;
					if (pulls === 1) c.enqueue(enc.encode(`${URL}\n`));
					else if (pulls <= 5) c.enqueue(enc.encode("Waiting for the code...\n"));
					else c.close();
				},
			},
			{ highWaterMark: 0 },
		);
		const { session } = setup({ loginStdout });
		expect((await session.begin()).url).toBe(URL);
		await new Promise((r) => setTimeout(r, 20));
		expect(pulls).toBe(6);
	});

	it("a status naming two different accounts fails (R-ET68)", async () => {
		const { session, sealed } = setup({
			statusOut: "Signed in as ada@example.com\n",
			statusErr: "warning: cached login for eve@example.com\n",
		});
		await session.begin();
		await expect(session.submitCode(CODE)).rejects.toThrow(/more than one account/);
		expect(sealed).toHaveLength(0);
		expect(session.state.phase).toBe("failed");
	});

	it("a status naming the same account on both streams is one account", async () => {
		const { session } = setup({ statusErr: "account: ada@example.com\n" });
		await session.begin();
		expect((await session.submitCode(CODE)).account).toBe("ada@example.com");
	});

	it("cancel while agy login takes the code never starts --status and stays cancelled", async () => {
		const { session, starts, ended, procs, sealed } = setup({ loginHangs: true });
		await session.begin();
		const proc = procs[0] as FakeProc;
		// The code is accepted just as the cancel lands: agy exits 0 after the kill.
		proc.killEnds = false;
		const submitted = session.submitCode(CODE).catch((e: unknown) => e);
		await new Promise((r) => setTimeout(r, 0));
		await session.cancel();
		proc.exit(0);
		expect(await submitted).toBeInstanceOf(AgySignInError);
		expect(starts).toHaveLength(1);
		expect(ended).toEqual(["signin-1"]);
		expect(session.state).toEqual({ phase: "cancelled" });
		expect(sealed).toHaveLength(0);
	});

	it("a login that never finishes after the code times out and cleans up", async () => {
		const { session, ended, starts } = setup({ loginHangs: true });
		await session.begin();
		await expect(session.submitCode(CODE)).rejects.toThrow(/agy login did not finish/);
		expect(starts).toHaveLength(1);
		expect(ended).toEqual(["signin-1"]);
		expect(session.state.phase).toBe("failed");
	});

	it("a --status that never finishes times out and cleans up", async () => {
		const { session, ended } = setup({ statusHangs: true });
		await session.begin();
		await expect(session.submitCode(CODE)).rejects.toThrow(/--status did not finish/);
		expect(ended).toEqual(["signin-1"]);
		expect(session.state.phase).toBe("failed");
	});

	it("leadership lost while the login is captured seals nothing (R-ET67)", async () => {
		const leader = { value: true };
		const { session, sealed, ended } = setup(
			{
				onCapture: () => {
					leader.value = false;
				},
			},
			leader,
		);
		await session.begin();
		await session.submitCode(CODE);
		await expect(session.confirm("ada@example.com")).rejects.toThrow(
			/no longer the Antigravity leader/,
		);
		expect(sealed).toHaveLength(0);
		expect(ended).toEqual(["signin-1"]);
	});

	it("a cleanup failure after the seal still reports signed in, with the layer left", async () => {
		const { session, sealed, ended } = setup({ endError: true });
		await session.begin();
		await session.submitCode(CODE);
		await session.confirm("ada@example.com");
		expect(sealed).toHaveLength(1);
		expect(ended).toEqual(["signin-1"]);
		expect(session.state).toEqual({
			phase: "signed_in",
			account: "ada@example.com",
			layerLeft: true,
		});
		expect(JSON.stringify(session.state)).not.toContain(TOKEN);
	});

	it("a failure whose cleanup also fails says so, without the cleanup's text", async () => {
		const { session } = setup({ loginOut: "nothing here", endError: true });
		const error = await session.begin().catch((e: unknown) => e);
		expect(String(error)).toContain("printed no sign-in URL");
		expect(String(error)).toContain("deleting the sign-in layer also failed");
		expect(String(error)).not.toContain(TOKEN);
		expect(JSON.stringify(session.state)).not.toContain(TOKEN);
		expect(session.state.phase).toBe("failed");
	});
});

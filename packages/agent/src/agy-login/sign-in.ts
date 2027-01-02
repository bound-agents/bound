/**
 * Antigravity sign-in (2026-12-29-antigravity-external-turns.md R-ET24, R-ET64,
 * R-ET67, R-ET68, R-ET169).
 *
 * One session runs `agy login --no-browser` in an ephemeral layer on the
 * leader, shows the operator the sign-in URL, feeds the operator's code on
 * stdin, and asks `agy login --status` whether the login is usable and whose
 * it is. The credential is written only when the operator confirms that
 * account; a mismatch, a failure, or a cancel deletes the layer and writes
 * nothing. Neither the code nor any harness output appears in an error.
 */
import type { UnkernelSubprocess } from "@bound/sandbox";
import type { AgyLayerPaths } from "../agy-guest/namespace";
import { AGY_LOGIN_ENV, type AgyLoginExec, captureAgyLogin } from "./login";

/** Shown with the sign-in control (R-ET24). */
export const AGY_TELEMETRY_NOTICE =
	"Your Antigravity account's own Enable Telemetry setting is separate, and Bound " +
	"cannot change it. Turn it off in Antigravity's settings, under Enable Telemetry.";

export const AGY_LOGIN_COMMAND: readonly string[] = ["agy", "login", "--no-browser"];
export const AGY_LOGIN_STATUS_COMMAND: readonly string[] = ["agy", "login", "--status"];

const URL_PATTERN = /https:\/\/[^\s"'<>]+/;
/** Sentence punctuation a harness may print right after the URL. */
const URL_TRAILER = /[.),]+$/;
const ACCOUNT_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** The guest side of a sign-in: an ephemeral layer with one process at a time. */
export interface AgySignInGuest extends AgyLoginExec {
	paths(runId: string): AgyLayerPaths;
	/** Start `command` in the run's ephemeral namespace. */
	start(
		runId: string,
		command: readonly string[],
		env: Record<string, string>,
	): Promise<UnkernelSubprocess>;
	/** End the namespace and delete its layer. */
	end(runId: string): Promise<void>;
}

export type AgySignInState =
	| { phase: "idle" }
	| { phase: "awaiting_code"; url: string; notice: string }
	| { phase: "awaiting_confirmation"; account: string; notice: string }
	/** `layerLeft`: the credential is sealed, but deleting the sign-in layer failed. */
	| { phase: "signed_in"; account: string; layerLeft?: true }
	| { phase: "failed"; reason: string }
	| { phase: "cancelled" };

export interface AgySignInSessionOptions {
	guest: AgySignInGuest;
	runId: string;
	isLeader: () => boolean;
	/** Seal the captured login bundle (R-ET62, R-ET64). */
	seal: (login: string) => void;
	urlTimeoutMs?: number;
	/** Bound on `agy login` finishing after the code, and on `agy login --status`. */
	codeTimeoutMs?: number;
}

export class AgySignInError extends Error {}

/** Read `stream`; when `onText` says stop, keep draining it so the program's pipe never fills. */
async function collect(
	stream: ReadableStream<Uint8Array>,
	onText?: (text: string) => boolean,
): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	let stopped = false;
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			text += decoder.decode(chunk.value, { stream: true });
			if (onText?.(text)) {
				stopped = true;
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}
	if (stopped) void stream.pipeTo(new WritableStream()).catch(() => {});
	return text;
}

function exitCodeOf(end: Awaited<UnkernelSubprocess["ended"]>): number | null {
	return end.kind === "exit" ? end.exitCode : null;
}

async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new AgySignInError(message)), ms);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Thrown by a step a cancel overtook; the session stays `cancelled`. */
class AgySignInCancelled extends AgySignInError {
	constructor() {
		super("sign-in was cancelled");
	}
}

export class AgySignInSession {
	private current: AgySignInState = { phase: "idle" };
	/** The one program running in the sign-in namespace, killed on cleanup. */
	private proc: UnkernelSubprocess | null = null;
	private cleaned = false;
	private cancelled = false;

	constructor(private readonly options: AgySignInSessionOptions) {
		options.guest.paths(options.runId);
	}

	get state(): AgySignInState {
		return this.current;
	}

	/** Start `agy login --no-browser` and return the URL to open (R-ET67). */
	async begin(): Promise<{ url: string; notice: string }> {
		this.expect("idle");
		if (!this.options.isLeader())
			throw new AgySignInError("sign-in runs on the Antigravity leader");
		try {
			const proc = await this.start(AGY_LOGIN_COMMAND);
			const url = await this.awaitUrl(proc);
			this.checkCancelled();
			this.current = { phase: "awaiting_code", url, notice: AGY_TELEMETRY_NOTICE };
			return { url, notice: AGY_TELEMETRY_NOTICE };
		} catch (error) {
			throw await this.fail(error);
		}
	}

	/** Feed the operator's code, then ask `agy login --status` (R-ET67, R-ET68). */
	async submitCode(code: string): Promise<{ account: string; notice: string }> {
		this.expect("awaiting_code");
		const proc = this.proc as UnkernelSubprocess;
		const timeoutMs = this.options.codeTimeoutMs ?? 120_000;
		try {
			if (/[\r\n]/.test(code) || code.trim() === "") {
				throw new AgySignInError("the sign-in code is not one line");
			}
			const writer = proc.stdin.getWriter();
			await writer.write(`${code.trim()}\n`);
			this.checkCancelled();
			await writer.close();
			this.checkCancelled();
			const loginEnd = await within(
				proc.ended,
				timeoutMs,
				"agy login did not finish after the code",
			);
			this.checkCancelled();
			this.proc = null;
			const loginExit = exitCodeOf(loginEnd);
			if (loginExit !== 0)
				throw new AgySignInError(`agy login failed (exit ${loginExit ?? "signal"})`);
			const status = await this.start(AGY_LOGIN_STATUS_COMMAND);
			const [out, err, end] = await within(
				Promise.all([collect(status.stdout), collect(status.stderr), status.ended]),
				timeoutMs,
				"agy login --status did not finish",
			);
			this.checkCancelled();
			this.proc = null;
			const statusExit = exitCodeOf(end);
			if (statusExit !== 0) {
				throw new AgySignInError(
					`agy login --status says the login is not usable (exit ${statusExit ?? "signal"})`,
				);
			}
			const found = `${out}\n${err}`.match(ACCOUNT_PATTERN) ?? [];
			const distinct = new Set(found.map((a) => a.toLowerCase()));
			if (distinct.size === 0) throw new AgySignInError("agy login --status names no account");
			if (distinct.size > 1)
				throw new AgySignInError("agy login --status names more than one account");
			const account = found[0] as string;
			this.current = { phase: "awaiting_confirmation", account, notice: AGY_TELEMETRY_NOTICE };
			return { account, notice: AGY_TELEMETRY_NOTICE };
		} catch (error) {
			throw await this.fail(error);
		}
	}

	/** Write the credential only when the operator confirmed the account shown (R-ET68). */
	async confirm(expectedAccount: string): Promise<void> {
		this.expect("awaiting_confirmation");
		const { account } = this.current as { account: string };
		try {
			if (expectedAccount !== account) {
				throw new AgySignInError("the confirmed account is not the signed-in account");
			}
			if (!this.options.isLeader())
				throw new AgySignInError("this host is no longer the Antigravity leader");
			const login = await captureAgyLogin(
				this.options.guest,
				this.options.guest.paths(this.options.runId),
			);
			this.checkCancelled();
			// Leadership may have gone while the login was read; nothing awaits from here to the seal.
			if (!this.options.isLeader())
				throw new AgySignInError("this host is no longer the Antigravity leader");
			this.options.seal(login);
		} catch (error) {
			throw await this.fail(error);
		}
		// The credential exists now: a failed cleanup leaves a layer, not a failed sign-in.
		this.current = { phase: "signed_in", account };
		try {
			await this.cleanup();
		} catch {
			this.current = { phase: "signed_in", account, layerLeft: true };
		}
	}

	async cancel(): Promise<void> {
		const { phase } = this.current;
		if (phase === "signed_in" || phase === "failed" || phase === "cancelled") return;
		this.cancelled = true;
		try {
			await this.cleanup();
		} finally {
			this.current = { phase: "cancelled" };
		}
	}

	private expect(phase: AgySignInState["phase"]): void {
		if (this.current.phase !== phase) {
			throw new AgySignInError(`sign-in is ${this.current.phase}, not ${phase}`);
		}
	}

	private checkCancelled(): void {
		if (this.cancelled) throw new AgySignInCancelled();
	}

	/** Start `command` in the namespace; one a cancel overtook is killed and its namespace ended again. */
	private async start(command: readonly string[]): Promise<UnkernelSubprocess> {
		const proc = await this.options.guest.start(this.options.runId, command, {
			...AGY_LOGIN_ENV,
		});
		if (this.cancelled) {
			proc.kill("SIGKILL");
			await this.options.guest.end(this.options.runId).catch(() => {});
			throw new AgySignInCancelled();
		}
		this.proc = proc;
		return proc;
	}

	private async awaitUrl(proc: UnkernelSubprocess): Promise<string> {
		let found: string | undefined;
		const scan = (text: string) => {
			found ??= URL_PATTERN.exec(text)?.[0].replace(URL_TRAILER, "");
			return found !== undefined;
		};
		// The URL may come on either stream; the first stream to show it wins.
		await within(
			Promise.any([
				collect(proc.stdout, scan).then(() => found ?? Promise.reject()),
				collect(proc.stderr, scan).then(() => found ?? Promise.reject()),
			]).catch(() => {
				throw new AgySignInError("agy login printed no sign-in URL");
			}),
			this.options.urlTimeoutMs ?? 30_000,
			"agy login printed no sign-in URL",
		);
		return found as string;
	}

	/**
	 * Clean up, record the failure, and return an error that carries no harness
	 * output. A step a cancel overtook leaves the session `cancelled`.
	 */
	private async fail(error: unknown): Promise<AgySignInError> {
		if (this.cancelled) return new AgySignInCancelled();
		let reason = error instanceof AgySignInError ? error.message : "sign-in failed";
		try {
			await this.cleanup();
		} catch {
			reason += "; deleting the sign-in layer also failed";
		}
		this.current = { phase: "failed", reason };
		return new AgySignInError(reason);
	}

	private async cleanup(): Promise<void> {
		if (this.cleaned) return;
		this.cleaned = true;
		this.proc?.kill("SIGKILL");
		this.proc = null;
		await this.options.guest.end(this.options.runId);
	}
}

/**
 * The Antigravity login on guest disk
 * (2026-12-29-antigravity-external-turns.md R-ET61, R-ET63, R-ET65, R-ET66, R-ET69, R-ET169).
 *
 * The login is the harness's file token store under `~/.gemini`, carried as an
 * opaque bundle `{ files: { <path under ~/.gemini>: <base64 bytes> } }`. Bound
 * never reads the tokens inside (R-ET63). Bytes reach the guest only on stdin,
 * never in argv, and failures report exit codes only, never output (R-ET169).
 */
import type { UnkernelExecResult } from "@bound/sandbox";
import type { AgyLayerFile } from "../agy-guest/guest";
import {
	AGY_PERSISTENT_LAYER_ROOT,
	type AgyLayerPaths,
	agyLayerPaths,
} from "../agy-guest/namespace";

/** The files that make a copied login count as signed in, relative to `~/.gemini`. */
export const AGY_LOGIN_FILES = [
	"antigravity-cli/antigravity-oauth-token-unified",
	"antigravity-cli/antigravity-oauth-token-unified-session",
] as const;
export type AgyLoginFile = (typeof AGY_LOGIN_FILES)[number];
export type AgyLoginFiles = Record<AgyLoginFile, string>;

/** Environment of every `agy login` run: file token storage, no self-update (R-ET22). */
export const AGY_LOGIN_ENV: Readonly<Record<string, string>> = {
	AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
	AGY_CLI_DISABLE_AUTO_UPDATE: "1",
};

const GEMINI = "/root/.gemini";
const LOGIN_DIR = `${GEMINI}/antigravity-cli`;
/** Matches every login file, the staging temporaries included. */
const LOGIN_GLOB = "antigravity-oauth-token-unified*";
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Non-empty canonical base64: padded, and re-encoding gives the same text back. */
function isCanonicalBase64(value: string): boolean {
	return (
		value !== "" &&
		value.length % 4 === 0 &&
		BASE64.test(value) &&
		Buffer.from(value, "base64").toString("base64") === value
	);
}

/** The slice of the guest executor the login needs: root-namespace commands. */
export interface AgyLoginExec {
	exec(command: string, options?: { stdin?: string }): Promise<UnkernelExecResult>;
}

export function encodeAgyLogin(files: AgyLoginFiles): string {
	const out: Record<string, string> = {};
	for (const name of AGY_LOGIN_FILES) out[name] = files[name];
	return JSON.stringify({ files: out });
}

/** Unwrap the bundle. Only the declared file names are accepted, so no path comes from the row. */
export function decodeAgyLogin(login: string): AgyLoginFiles {
	const bad = new Error("the Antigravity login is not a login bundle");
	let parsed: unknown;
	try {
		parsed = JSON.parse(login);
	} catch {
		throw bad;
	}
	const files = (parsed as { files?: unknown } | null)?.files;
	if (!files || typeof files !== "object" || Array.isArray(files)) throw bad;
	const record = files as Record<string, unknown>;
	const names = Object.keys(record).sort();
	if (names.join("\n") !== [...AGY_LOGIN_FILES].sort().join("\n")) throw bad;
	const out = {} as AgyLoginFiles;
	for (const name of AGY_LOGIN_FILES) {
		const value = record[name];
		if (typeof value !== "string" || !isCanonicalBase64(value)) throw bad;
		out[name] = value;
	}
	return out;
}

/**
 * Writes one login file from base64 on stdin into the layer, mode 0600 under
 * 0700 directories. Refuses a layer whose `~/.gemini` path holds a link, so a
 * harness cannot point its next copy at a shared directory (R-ET169).
 *
 * Staging requires a namespace with no live commands running: the link checks
 * and the write are not atomic against a process inside the layer, so the
 * harness starts only after staging. The temporary file is opened with
 * noclobber (`set -C`), so a file that reappears after the `rm` fails the write
 * instead of being followed.
 */
export function agyStageLoginFileScript(paths: AgyLayerPaths, file: AgyLoginFile): string {
	const root = `${paths.upper}/root`;
	const gemini = `${paths.upper}${GEMINI}`;
	const dir = `${paths.upper}${LOGIN_DIR}`;
	const dest = `${paths.upper}${GEMINI}/${file}`;
	return [
		"set -eu",
		"umask 077",
		`for p in '${root}' '${gemini}' '${dir}'; do [ -L "$p" ] && exit 3; done`,
		`mkdir -p '${dir}'`,
		`for p in '${root}' '${gemini}' '${dir}'; do [ -L "$p" ] && exit 3; done`,
		`chmod 0700 '${gemini}' '${dir}'`,
		`rm -f -- '${dest}.tmp'`,
		"set -C",
		`base64 -d > '${dest}.tmp'`,
		`chmod 0600 '${dest}.tmp'`,
		`mv -f -- '${dest}.tmp' '${dest}'`,
	].join("\n");
}

/** Prints one login file of the layer as base64. */
function agyCaptureLoginFileScript(paths: AgyLayerPaths, file: AgyLoginFile): string {
	return `base64 -w0 -- '${paths.upper}${GEMINI}/${file}'`;
}

/**
 * Deletes the login from every layer on the data disk, whether or not a
 * namespace is running on it, so stopped guests and former leaders hold no
 * copy (R-ET61, R-ET69).
 */
export function agyLoginSweepScript(root: string): string {
	agyLayerPaths(root, "probe");
	return [
		`[ -d '${root}' ] || exit 0`,
		`for f in '${root}'/*/upper${LOGIN_DIR}/${LOGIN_GLOB}; do`,
		'\t[ -e "$f" ] || [ -L "$f" ] || continue',
		'\trm -f -- "$f" || exit 1',
		"done",
		"exit 0",
	].join("\n");
}

async function run(exec: AgyLoginExec, what: string, script: string, stdin?: string) {
	const result = await exec.exec(script, stdin === undefined ? {} : { stdin });
	if (result.exitCode !== 0) {
		throw new Error(`${what} failed (exit ${result.exitCode})`);
	}
	return result.stdout;
}

/** Give a harness layer its own copy of the login (R-ET65). */
export async function stageAgyLogin(
	exec: AgyLoginExec,
	paths: AgyLayerPaths,
	login: string,
): Promise<void> {
	const files = decodeAgyLogin(login);
	for (const file of AGY_LOGIN_FILES) {
		await run(
			exec,
			"staging the Antigravity login",
			agyStageLoginFileScript(paths, file),
			files[file],
		);
	}
}

/** Read the login a sign-in left in its layer, as a bundle (R-ET64). */
export async function captureAgyLogin(exec: AgyLoginExec, paths: AgyLayerPaths): Promise<string> {
	const files = {} as AgyLoginFiles;
	for (const file of AGY_LOGIN_FILES) {
		const out = (
			await run(exec, "reading the Antigravity login", agyCaptureLoginFileScript(paths, file))
		).trim();
		if (out === "") throw new Error("reading the Antigravity login failed (empty)");
		if (!isCanonicalBase64(out))
			throw new Error("reading the Antigravity login failed (not base64)");
		files[file] = out;
	}
	return encodeAgyLogin(files);
}

async function sweepAgyLogin(exec: AgyLoginExec, root: string): Promise<void> {
	await run(exec, "deleting the Antigravity login", agyLoginSweepScript(root));
}

/** What the controller drives on this host's harness guest. */
interface AgyLoginHarnesses {
	/** Resolves once no external turn is open on this host. */
	waitForOpenTurns(): Promise<void>;
	/** Stop every harness and every process in their namespaces. */
	stopAll(): Promise<void>;
}

export interface AgyLoginControllerOptions {
	exec: AgyLoginExec;
	harnesses: AgyLoginHarnesses;
	/** The sealed login, or null when signed out. */
	readLogin: () => string | null;
	/** Tombstone the credential (R-ET69). */
	deleteCredential: () => void;
	layerRoot?: string;
}

export class AgySignedOutError extends Error {
	constructor() {
		super("Antigravity is signed out");
	}
}

/** Who may hold a login copy, and when every copy goes (R-ET61, R-ET65, R-ET66, R-ET69). */
export class AgyLoginController {
	private leader = false;
	private readonly layerRoot: string;
	/** Bumped by sign-out, tombstone, and leadership loss; a stage from an older epoch is stale. */
	private epoch = 0;
	/** The epoch of the latest sign-out or tombstone. */
	private signedOutEpoch = 0;
	/** Staging and sweeping run one at a time, in call order. */
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly options: AgyLoginControllerOptions) {
		this.layerRoot = options.layerRoot ?? AGY_PERSISTENT_LAYER_ROOT;
		agyLayerPaths(this.layerRoot, "probe");
	}

	get isLeader(): boolean {
		return this.leader;
	}

	becameLeader(): void {
		this.leader = true;
	}

	/**
	 * Copy the login into a harness's layer before it starts; the leader only (R-ET65).
	 * A sign-out or leadership loss while the copy is written sweeps it again and
	 * fails the stage, so no harness starts with a login the host may no longer hold.
	 */
	async stageFor(runId: string): Promise<void> {
		const paths = agyLayerPaths(this.layerRoot, runId);
		if (!this.leader) throw new Error("only the Antigravity leader holds the login");
		const epoch = this.epoch;
		return this.serial(async () => {
			if (this.stale(epoch)) throw this.staleError(epoch);
			const login = this.options.readLogin();
			if (login === null) throw new AgySignedOutError();
			try {
				await stageAgyLogin(this.options.exec, paths, login);
			} finally {
				if (this.stale(epoch)) {
					await sweepAgyLogin(this.options.exec, this.layerRoot);
					// biome-ignore lint/correctness/noUnsafeFinally: a stale stage must fail even if the write succeeded
					throw this.staleError(epoch);
				}
			}
		});
	}

	/** Delete every copy on this host's data disk. */
	sweep(): Promise<void> {
		return this.serial(() => sweepAgyLogin(this.options.exec, this.layerRoot));
	}

	/**
	 * The login as files for a one-off call's new ephemeral layer, owner-only
	 * (R-ET13, R-ET65). The guest writes them before the harness starts; a
	 * sign-out stops every harness and sweeps every layer, this one included
	 * (R-ET69). The leader only. The bytes stay opaque base64 end to end (R-ET63).
	 *
	 * `verify` throws when a sign-out, tombstone, or leadership loss came after
	 * the files were taken (R-ET61, R-ET69): the caller runs it once the harness
	 * has started and before it sends the prompt, since the stop and sweep may
	 * have run while the start waited for guest memory.
	 */
	oneOffLoginFiles(): { files: AgyLayerFile[]; verify: () => void } {
		if (!this.leader) throw new Error("only the Antigravity leader holds the login");
		const epoch = this.epoch;
		const login = this.options.readLogin();
		if (login === null) throw new AgySignedOutError();
		const bundle = decodeAgyLogin(login);
		const files = AGY_LOGIN_FILES.map((file) => ({
			path: `${GEMINI}/${file}`,
			content: bundle[file],
			encoding: "base64" as const,
			mode: "0600" as const,
		}));
		return {
			files,
			verify: () => {
				if (this.stale(epoch)) throw this.staleError(epoch);
			},
		};
	}

	/** After lost or given-up leadership: open turns end, harnesses stop, copies go (R-ET60, R-ET61). */
	async onLeadershipLost(): Promise<void> {
		this.leader = false;
		this.epoch++;
		await this.options.harnesses.waitForOpenTurns();
		await this.options.harnesses.stopAll();
		await this.sweep();
	}

	/**
	 * Sign out (R-ET69). The credential is tombstoned first, so no harness start
	 * racing the sweep can stage a fresh copy, and even when the sweep fails.
	 */
	async signOut(): Promise<void> {
		this.options.deleteCredential();
		await this.onCredentialDeleted();
	}

	/** Every host, leader or not, guest running or stopped, on seeing the tombstone (R-ET69). */
	async onCredentialDeleted(): Promise<void> {
		this.signedOutEpoch = ++this.epoch;
		await this.options.harnesses.stopAll();
		await this.sweep();
	}

	/** The harness says the login is not accepted (R-ET66). */
	onLoginRejected(): Promise<void> {
		return this.signOut();
	}

	private stale(epoch: number): boolean {
		return !this.leader || epoch !== this.epoch;
	}

	private staleError(epoch: number): Error {
		if (this.signedOutEpoch > epoch) return new AgySignedOutError();
		if (!this.leader) return new Error("only the Antigravity leader holds the login");
		return new Error("Antigravity leadership changed while the login was staged");
	}

	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.catch(() => {});
		return next;
	}
}

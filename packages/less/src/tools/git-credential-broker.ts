import { randomBytes } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Host-side, get-only git credential broker for the Windows lowbox (#414).
 *
 * Git inside the AppContainer cannot read Windows Credential Manager. The
 * native helper's `credential-helper get` client sends git's request over a
 * per-command pipe whose DACL admits only that command's AppContainer SID; the
 * helper proxies it to this broker's host pipe (default DACL, so no
 * AppContainer can open it directly). The broker answers only `get` for https
 * hosts named by the workspace's configured remotes and forwards that single
 * query to the host's `git credential fill`. It never stores, erases, or
 * enumerates credentials.
 */

export const REQUEST_CAP = 16 * 1024;
const MAX_LINES = 64;
const REPLY_KEYS = new Set(["protocol", "host", "username", "password", "path"]);
/**
 * Attributes forwarded to host `git credential fill`. Anything else is dropped;
 * `url` is rejected outright because git lets it override protocol/host/path.
 */
const FORWARD_KEYS = new Set(["protocol", "host", "path", "username", "capability[]", "wwwauth[]"]);
const FORWARD_TIMEOUT_MS = 30_000;

export interface RemoteEndpoint {
	protocol: string;
	/** Lowercased host with `:port` when the URL names one. */
	host: string;
}

/** Parses https/http/ssh URLs and scp-like `user@host:path`; returns null for local paths. */
export function normalizeRemote(url: string): RemoteEndpoint | null {
	const trimmed = url.trim();
	const scheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?/i.exec(
		trimmed,
	);
	if (scheme) {
		const protocol = (scheme[1] as string).toLowerCase();
		if (protocol === "file") return null;
		const host = (scheme[2] as string).toLowerCase();
		return { protocol, host: scheme[3] ? `${host}:${scheme[3]}` : host };
	}
	// scp-like: [user@]host:path, excluding Windows drive paths (C:\x, C:/x).
	const scp = /^(?:[^@/\\]+@)?([^:/\\]+):(?!\/\/)/.exec(trimmed);
	if (scp && !/^[a-z]$/i.test(scp[1] as string)) {
		return { protocol: "ssh", host: (scp[1] as string).toLowerCase() };
	}
	return null;
}

interface UrlRewrite {
	base: string;
	prefix: string;
	push: boolean;
}

/** Applies git's longest-prefix `url.<base>.insteadOf` / `pushInsteadOf` rewrite. */
function applyInsteadOf(url: string, rewrites: UrlRewrite[], push: boolean): string {
	let best: UrlRewrite | undefined;
	for (const rule of rewrites) {
		if (rule.push !== push) continue;
		if (url.startsWith(rule.prefix) && (!best || rule.prefix.length > best.prefix.length)) {
			best = rule;
		}
	}
	return best ? best.base + url.slice(best.prefix.length) : url;
}

/** Parses `git config --get-regexp` output into remote URLs and rewrite rules. */
function parseRemoteConfig(output: string): {
	urls: string[];
	pushUrls: string[];
	rewrites: UrlRewrite[];
} {
	const urls: string[] = [];
	const pushUrls: string[] = [];
	const rewrites: UrlRewrite[] = [];
	for (const line of output.split(/\r?\n/)) {
		const space = line.indexOf(" ");
		if (space < 0) continue;
		const key = line.slice(0, space);
		const value = line.slice(space + 1).trim();
		if (!value) continue;
		const lower = key.toLowerCase();
		if (/^remote\..+\.url$/.test(lower)) urls.push(value);
		else if (/^remote\..+\.pushurl$/.test(lower)) pushUrls.push(value);
		else {
			const rewrite = /^url\.(.+)\.(insteadof|pushinsteadof)$/i.exec(key);
			if (rewrite) {
				rewrites.push({
					base: rewrite[1] as string,
					prefix: value,
					push: (rewrite[2] as string).toLowerCase() === "pushinsteadof",
				});
			}
		}
	}
	return { urls, pushUrls, rewrites };
}

/** `https://host[:port]` keys for every https endpoint git may request for this workspace. */
export function allowedHostsFromConfig(output: string): Set<string> {
	const { urls, pushUrls, rewrites } = parseRemoteConfig(output);
	const candidates = [
		...urls.map((url) => applyInsteadOf(url, rewrites, false)),
		// Without pushurl, git pushes to url rewritten by pushInsteadOf (else insteadOf).
		...urls.map((url) => {
			const pushed = applyInsteadOf(url, rewrites, true);
			return pushed === url ? applyInsteadOf(url, rewrites, false) : pushed;
		}),
		...pushUrls.map((url) => applyInsteadOf(url, rewrites, false)),
	];
	const allowed = new Set<string>();
	for (const url of candidates) {
		const endpoint = normalizeRemote(url);
		if (endpoint?.protocol === "https") allowed.add(`https://${endpoint.host}`);
	}
	return allowed;
}

export type RunGit = (
	args: string[],
	options: { cwd: string; env: Record<string, string | undefined>; stdin?: string },
) => Promise<{ code: number; stdout: string }>;

/** Env vars that redirect git's repository or config discovery; never inherited by host git. */
const REPO_REDIRECT_ENV =
	/^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/;

/**
 * Credential-free, repository-free environment for host git: no prompts, no
 * askpass, no pager, and `GIT_DIR` pinned to a fresh nonexistent path so no
 * workspace repository (and its sandbox-writable `commondir`, includes, or
 * `credential.helper`) is ever loaded. Only global and system config apply.
 */
export function hostGitEnv(
	base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(base)) {
		if (REPO_REDIRECT_ENV.test(key.toUpperCase()) || key === "BOUND_CREDENTIAL_PIPE") continue;
		env[key] = value;
	}
	const noRepo = join(tmpdir(), `bound-norepo-${randomBytes(12).toString("hex")}`);
	env.GIT_DIR = noRepo;
	env.GIT_CEILING_DIRECTORIES = dirname(noRepo);
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";
	env.GIT_ASKPASS = "";
	env.SSH_ASKPASS = "";
	env.GIT_PAGER = "cat";
	return env;
}

/** Host git working directory outside every workspace. */
export function hostGitCwd(): string {
	return tmpdir();
}

const STDOUT_CAP = 64 * 1024;

/**
 * Runs host git via `Bun.spawn`. stdin is `ignore` unless the caller supplies
 * input, so `git config` probes never hold an unused pipe open. The promise
 * settles exactly once: on exit, on spawn failure, or at `FORWARD_TIMEOUT_MS`,
 * where the child is SIGKILLed and the call resolves `-1` without waiting for
 * an exit that may never be reported.
 */
export const defaultRunGit: RunGit = (args, options) =>
	new Promise((resolvePromise) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = (result: { code: number; stdout: string }) => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			resolvePromise(result);
		};
		let proc: ReturnType<typeof Bun.spawn<"ignore" | Blob, "pipe", "ignore">>;
		try {
			proc = Bun.spawn(["git", ...args], {
				cwd: options.cwd,
				env: options.env,
				stdin: options.stdin === undefined ? "ignore" : new Blob([options.stdin]),
				stdout: "pipe",
				stderr: "ignore",
				windowsHide: true,
			});
		} catch {
			settle({ code: -1, stdout: "" });
			return;
		}
		timer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {}
			settle({ code: -1, stdout: "" });
		}, FORWARD_TIMEOUT_MS);
		const readStdout = async (): Promise<string> => {
			const decoder = new TextDecoder();
			let stdout = "";
			for await (const chunk of proc.stdout) {
				if (stdout.length < STDOUT_CAP) stdout += decoder.decode(chunk, { stream: true });
			}
			if (stdout.length < STDOUT_CAP) stdout += decoder.decode();
			return stdout;
		};
		Promise.all([readStdout(), proc.exited]).then(
			([stdout, code]) => settle({ code: code ?? -1, stdout }),
			() => settle({ code: -1, stdout: "" }),
		);
	});

/**
 * Allowed https hosts read from the pinned repository config file only
 * (`<commondir>/config`, captured at session start and write-protected in the
 * lowbox). `--file` + `--no-includes` + a repository-free env means a
 * sandbox-written `.git/commondir`, `include.path`, or `includeIf` cannot add
 * hosts. Empty on any failure.
 */
export async function resolveAllowedHosts(
	configPath: string,
	runGit: RunGit = defaultRunGit,
): Promise<Set<string>> {
	const result = await runGit(
		[
			"config",
			"--file",
			configPath,
			"--no-includes",
			"--get-regexp",
			"^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$",
		],
		{ cwd: hostGitCwd(), env: hostGitEnv() },
	);
	return result.code === 0 ? allowedHostsFromConfig(result.stdout) : new Set();
}

/** Pinned repository config path: session-start commondir, else the lexical `<cwd>/.git`. */
export function protectedGitConfigPath(cwd: string, commondir?: string): string {
	return join(commondir ?? join(cwd, ".git"), "config");
}

export interface CredentialRequest {
	verb: string;
	attributes: Array<[string, string]>;
}

/** Strict `key=value` parser. Returns null for oversized, malformed, or verb-less input. */
export function parseCredentialRequest(text: string): CredentialRequest | null {
	if (text.length > REQUEST_CAP || text.includes("\0")) return null;
	const body = text.replace(/\r/g, "");
	const end = body.indexOf("\n\n");
	const lines = (end >= 0 ? body.slice(0, end) : body).split("\n").filter((line) => line !== "");
	if (lines.length === 0 || lines.length > MAX_LINES) return null;
	let verb: string | undefined;
	const attributes: Array<[string, string]> = [];
	for (const line of lines) {
		const eq = line.indexOf("=");
		if (eq <= 0) return null;
		const key = line.slice(0, eq);
		const value = line.slice(eq + 1);
		if (!/^[A-Za-z][A-Za-z0-9_[\]-]*$/.test(key)) return null;
		if (key === "bound-op") {
			if (verb !== undefined) return null;
			verb = value;
		} else attributes.push([key, value]);
	}
	if (verb === undefined) return null;
	return { verb, attributes };
}

function serializeCredential(attributes: Array<[string, string]>): string {
	return `${attributes.map(([key, value]) => `${key}=${value}`).join("\n")}\n\n`;
}

export type BrokerDecision = { action: "forward" } | { action: "reject"; reason: string };

export function decide(request: CredentialRequest, allowed: ReadonlySet<string>): BrokerDecision {
	if (request.verb !== "get") return { action: "reject", reason: `verb ${request.verb}` };
	if (request.attributes.some(([key]) => key === "url"))
		return { action: "reject", reason: "url attribute" };
	for (const name of ["protocol", "host"]) {
		if (request.attributes.filter(([key]) => key === name).length > 1)
			return { action: "reject", reason: `duplicate ${name}` };
	}
	const protocol = request.attributes.find(([key]) => key === "protocol")?.[1];
	const host = request.attributes.find(([key]) => key === "host")?.[1]?.toLowerCase();
	if (protocol !== "https")
		return { action: "reject", reason: `protocol ${protocol ?? "missing"}` };
	if (!host) return { action: "reject", reason: "host missing" };
	if (!allowed.has(`https://${host}`)) return { action: "reject", reason: `host ${host}` };
	return { action: "forward" };
}

/** Keeps only protocol/host/username/password/path from `git credential fill` output. */
export function filterReply(output: string): string {
	const kept = output
		.replace(/\r/g, "")
		.split("\n")
		.filter((line) => {
			const eq = line.indexOf("=");
			return eq > 0 && REPLY_KEYS.has(line.slice(0, eq));
		});
	return kept.some((line) => line.startsWith("password=")) ? `${kept.join("\n")}\n` : "";
}

export type CredentialForwarder = (request: CredentialRequest) => Promise<string>;

/** Keeps only whitelisted request attributes for host `git credential fill`. */
function forwardableAttributes(attributes: Array<[string, string]>): Array<[string, string]> {
	return attributes.filter(([key]) => FORWARD_KEYS.has(key));
}

/**
 * Runs host `git credential fill` for exactly this query, outside any
 * repository (temp cwd, nonexistent `GIT_DIR`), so only global and system
 * helpers apply. Returns the filtered reply or "".
 */
export function createGitFillForwarder(runGit: RunGit = defaultRunGit): CredentialForwarder {
	return async (request) => {
		if (request.attributes.some(([key]) => key === "url")) return "";
		const result = await runGit(["credential", "fill"], {
			cwd: hostGitCwd(),
			env: hostGitEnv(),
			stdin: serializeCredential(forwardableAttributes(request.attributes)),
		});
		return result.code === 0 ? filterReply(result.stdout) : "";
	};
}

export type BrokerLog = (event: string, fields: Record<string, unknown>) => void;

/** Handles one raw request: parse, decide, forward. Never throws; "" means reject. */
export async function handleCredentialRequest(
	raw: string,
	options: {
		allowed: ReadonlySet<string>;
		forward: CredentialForwarder;
		log?: BrokerLog;
	},
): Promise<string> {
	const request = parseCredentialRequest(raw);
	if (!request) {
		options.log?.("credential_broker_reject", { reason: "malformed" });
		return "";
	}
	const decision = decide(request, options.allowed);
	const host = request.attributes.find(([key]) => key === "host")?.[1];
	if (decision.action === "reject") {
		options.log?.("credential_broker_reject", {
			verb: request.verb,
			host,
			reason: decision.reason,
		});
		return "";
	}
	try {
		const reply = await options.forward(request);
		options.log?.("credential_broker_get", { host, ok: reply !== "" });
		return reply;
	} catch {
		options.log?.("credential_broker_get", { host, ok: false });
		return "";
	}
}

export interface CredentialBroker {
	pipeName: string;
	close(): Promise<void>;
}

/**
 * Listens on `\\.\pipe\bound-credbroker-<random>` with libuv's default pipe
 * DACL (owner, SYSTEM, Administrators), which no AppContainer token satisfies.
 * One request per connection, capped and timed out.
 */
export async function startCredentialBroker(options: {
	allowed: ReadonlySet<string>;
	forward?: CredentialForwarder;
	log?: BrokerLog;
	timeoutMs?: number;
}): Promise<CredentialBroker> {
	const pipeName = `\\\\.\\pipe\\bound-credbroker-${randomBytes(16).toString("hex")}`;
	const forward = options.forward ?? createGitFillForwarder();
	const sockets = new Set<Socket>();
	const server: Server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		socket.setTimeout(options.timeoutMs ?? FORWARD_TIMEOUT_MS, () => socket.destroy());
		let buffer = "";
		let handled = false;
		const finish = async () => {
			if (handled) return;
			handled = true;
			const reply = await handleCredentialRequest(buffer, { ...options, forward });
			socket.end(reply);
		};
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			if (handled) return;
			buffer += chunk;
			if (buffer.length > REQUEST_CAP) {
				handled = true;
				options.log?.("credential_broker_reject", { reason: "oversized" });
				socket.end();
			} else if (buffer.replace(/\r/g, "").includes("\n\n")) void finish();
		});
		socket.on("end", () => void finish());
	});
	await new Promise<void>((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(pipeName, () => resolvePromise());
	});
	return {
		pipeName,
		close: () =>
			new Promise<void>((resolvePromise) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolvePromise());
			}),
	};
}

// `bound service upgrade`: replace the installed binaries with a release, with
// every step that can fail done before the running service is touched.
//
//   1. Map the host to a release target and resolve the release tag.
//   2. Download SHA256SUMS and stream each binary to private scratch while hashing.
//   3. Check the bin directory's volume has room for the staged binaries (and,
//      off Windows, the `.prev` copies), then stage them as `<path>.next`
//      beside the installed ones.
//   4. Check the scratch volume has room for a VACUUM INTO copy of the live
//      database (#1081), then run the staged binary's `service preflight`
//      against the copy; a failure removes the staged files and stops.
//   5. Keep each installed binary as `<path>.prev`, then rename `.next` over it.
//      Rename gives the path a new inode, so no running process sees its
//      mapped pages change (on macOS, AMFI kills a process whose signed pages
//      change under it).
//   6. Restart the supervised daemon and watch supervisor.json until it has run
//      the new binary for a stability window, then wait for its web server to
//      answer GET /api/status. Any failure renames the `.prev`
//      copies back and restarts again. A verified upgrade then removes stale
//      `.next` / `.tmp` / `.failed` / `*.old` files and every `.prev` but this
//      run's rollback set (#753).
//
// `--local <path>` replaces steps 1-2: the binaries come from a build output
// directory (or a single `bound` binary) on this host, with no download and no
// SHA256SUMS. Steps 3-6 run unchanged.

import { Database } from "bun:sqlite";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, win32 } from "node:path";
import { readDatabasePageUsage } from "@bound/core";
import { err, expandArtifactUrl, isAllowedDownloadRedirect, ok, type Result } from "@bound/shared";
import { type CliIO, defaultCliIO, errorMessage } from "../../lib/cli-app.js";
import { isPidAlive } from "../../lib/pid.js";
import { readServiceEnvFile } from "./env-file.js";
import { bunCommandRunner, type CommandResult, selectServiceManager } from "./manager.js";
import { verifyManifestSignature } from "./manifest-signature.js";
import {
	type BinaryVersion,
	binaryDowngrade,
	describeBinaryVersion,
	parseBinaryVersion,
	resolveServicePaths,
	type ServicePaths,
	sameWin32File,
	serviceBinary,
	serviceBinDir,
	supervisorReexecFile,
} from "./paths.js";
import { loadRestartWaitMs, RESPAWN_MARGIN_MS, runServiceRestart } from "./restart.js";
import { readSupervisorState, type SupervisorState, supervisorCan } from "./supervisor-state.js";

/** Release targets `bound service upgrade` can install. */
export type ReleaseTarget = "darwin-arm64" | "linux-amd64" | "linux-arm64" | "windows-x64";

/** Sibling binaries upgraded along with `bound` when they sit in the same directory. */
const SIBLINGS = ["boundctl", "boundless"] as const;

const DEFAULT_STABILITY_MS = 10_000;
const DEFAULT_POLL_MS = 250;
/** How long the new daemon may take to answer `GET /api/status` after the stability window. */
const DEFAULT_HTTP_READY_MS = 120_000;
/** Per-request bound on one `/api/status` probe. */
const HTTP_PROBE_TIMEOUT_MS = 2_000;

export interface ServiceUpgradeArgs {
	readonly configDir: string;
	/** `latest`, or a release tag such as `v0.0.277` (a bare `0.0.277` gets the `v`). */
	readonly version: string;
	/** GitHub `owner/repo` that publishes the releases. */
	readonly repo: string;
	/**
	 * How long the restart may take to report a respawned daemon. Unset, it is
	 * `service.drain_timeout_ms` plus a respawn margin, so a restart that drains
	 * a long in-flight turn is not mistaken for a failed one.
	 */
	readonly readinessTimeoutMs?: number;
	/**
	 * Download the release from these URLs instead of the GitHub releases API
	 * (the staged rollout's `release.target`, #344). `{asset}`, `{tag}` and
	 * `{version}` in the template are substituted per binary.
	 */
	readonly source?: UpgradeSource;
	/** Verify a detached ML-DSA-87 signature over SHA256SUMS before trusting any digest. */
	readonly signature?: ManifestSignature;
	/**
	 * Install from a local build instead of a release (#531): a directory such as
	 * `dist/` holding `bound` and its siblings, or the path of one `bound` binary.
	 * Skips the release lookup, the download, and SHA256SUMS.
	 */
	readonly local?: string;
}

interface UpgradeSource {
	readonly artifactUrlTemplate: string;
	readonly sha256sumsUrl: string;
}

interface ManifestSignature {
	/** URL of the detached signature over the exact SHA256SUMS bytes. */
	readonly url: string;
	/** Base64 SPKI ML-DSA-87 public key. */
	readonly publicKey: string;
}

const SIGNATURE_ASSET = "SHA256SUMS.sig";
const MAX_RELEASE_METADATA_BYTES = 1024 * 1024;
// Per binary, with headroom for compiled releases. Never trust a server's size hint.
const MAX_RELEASE_ASSET_BYTES = 1024 * 1024 * 1024;

export interface ServiceUpgradeDeps {
	platform: NodeJS.Platform;
	arch: string;
	execPath: string;
	/** Entry module, for the compiled-binary check. */
	main: string;
	io: CliIO;
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	downloadScratchRoot: string;
	maxAssetBytes: number;
	/** Runs the staged binary's `service preflight`; `cwd` is a scratch dir that catches its logs. */
	runPreflight: (
		argv: string[],
		cwd: string,
		env?: Record<string, string>,
	) => Promise<CommandResult>;
	/** Restarts the supervised daemon and waits up to `timeoutMs` for the respawn; returns an exit code. */
	restart: (paths: ServicePaths, timeoutMs: number) => Promise<number>;
	/** Default restart wait for `configDir`: its drain timeout plus a respawn margin. */
	restartWaitMs: (configDir: string) => Promise<number>;
	kill: (pid: number, signal: 0) => void;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	pollIntervalMs: number;
	/** How long the new daemon must stay up after the restart. */
	stabilityMs: number;
	/**
	 * How long the new daemon may take, after the stability window, to answer
	 * `GET /api/status` (#606). A daemon that stays alive but never listens
	 * fails the upgrade.
	 */
	httpReadyMs: number;
	/** One bounded `GET`: the HTTP status, or null when nothing answered. */
	probeStatus: (url: string, timeoutMs: number) => Promise<number | null>;
	/** Environment the daemon's web port and bind host fall back to when service.env omits them. */
	env: Record<string, string | undefined>;
	/** Best-effort removal of the macOS download quarantine attribute. */
	clearQuarantine: (path: string) => Promise<void>;
	/**
	 * Starts the installed service through the platform service manager
	 * (`launchctl` / `systemctl --user` / SCM). The rollback calls it when the
	 * restart failed because the supervisor is gone, stopped, or gave up (#617).
	 */
	startService: (paths: ServicePaths) => Promise<Result<void, string>>;
	/**
	 * Create-and-delete probe of the directory the swap writes into: null when
	 * this process may create and delete files there, else why not (#665).
	 */
	probeWritable: (dir: string) => string | null;
	/**
	 * Bytes available to this process on the volume holding `dir`, or null when
	 * it cannot be read (#753). Checked against the staging requirement before
	 * any `.next` is written.
	 */
	freeSpace: (dir: string) => number | null;
	/**
	 * The commit `binary --version` reports (`bound X (<commit>, built ...)`), or
	 * null when it cannot tell (#751). Compared with the running supervisor's
	 * recorded commit to decide whether the supervisor must re-exec.
	 */
	buildCommit: (binary: string) => Promise<string | null>;
	/** Asks the running supervisor to drain its daemon and re-exec the installed binary (#751). */
	requestReexec: (paths: ServicePaths) => void;
	/** The `bound` the operator's PATH resolves to, or null (#776). */
	findPathBinary: () => string | null;
	/** What `binary --version` reports, or null when it cannot tell (#776). */
	binaryVersion: (binary: string) => Promise<BinaryVersion | null>;
	/** File operations for the Windows swap, rollback and cleanup. */
	win32Fs: Win32FsOps;
}

/** What `binary --version` reports, or null when it is missing or not a bound binary (#776). */
export async function probeBinaryVersion(binary: string): Promise<BinaryVersion | null> {
	if (!existsSync(binary)) return null;
	const result = await spawnPreflight([binary, "--version"], tmpdir());
	if (result.code !== 0) return null;
	return parseBinaryVersion(result.stdout.split("\n")[0] ?? "");
}

/** Maps `(platform, arch)` to the release target, or explains why there is none. */
export function releaseTarget(
	platform: NodeJS.Platform,
	arch: string,
): Result<ReleaseTarget, string> {
	if (platform === "win32" && arch === "x64") return ok("windows-x64");
	if (platform === "darwin" && arch === "arm64") return ok("darwin-arm64");
	if (platform === "linux" && arch === "x64") return ok("linux-amd64");
	if (platform === "linux" && arch === "arm64") return ok("linux-arm64");
	return err(
		`no release binary for ${platform}-${arch} (published: darwin-arm64, linux-amd64, linux-arm64, windows-x64)`,
	);
}

/** Parses `sha256sum` output: `<hex>  <name>` or `<hex> *<name>` per line. */
export function parseSha256Sums(text: string): Result<Map<string, string>, string> {
	const sums = new Map<string, string>();
	for (const [index, raw] of text.split("\n").entries()) {
		const line = raw.trim();
		if (line === "") continue;
		const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
		if (!match?.[1] || !match[2]) return err(`SHA256SUMS line ${index + 1} is malformed: ${line}`);
		sums.set(match[2], match[1].toLowerCase());
	}
	return ok(sums);
}

/** `latest` stays as is; a bare `X.Y.Z` becomes `vX.Y.Z`. */
function normalizeVersion(version: string): string {
	return /^\d/.test(version) ? `v${version}` : version;
}

/** Runs `argv` in `cwd` and collects its output; a spawn failure is exit 127. */
export async function spawnPreflight(
	argv: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<CommandResult> {
	try {
		const proc = Bun.spawn({
			cmd: argv,
			cwd,
			...(env ? { env } : {}),
			stdout: "pipe",
			stderr: "pipe",
			stdin: "ignore",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr };
	} catch (error) {
		return { code: 127, stdout: "", stderr: errorMessage(error) };
	}
}

async function clearQuarantineWithXattr(path: string): Promise<void> {
	await bunCommandRunner.run(["xattr", "-d", "com.apple.quarantine", path]);
}

async function probeStatusWithFetch(url: string, timeoutMs: number): Promise<number | null> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		await response.body?.cancel();
		return response.status;
	} catch {
		return null;
	}
}

/**
 * `GET /api/status` on the daemon's web server: `WEB_PORT` / `WEB_BIND_HOST`
 * from service.env, then from `env`, else `localhost:3001` (the daemon's own
 * defaults). A wildcard bind host is probed over loopback.
 */
export function daemonStatusUrl(
	serviceEnv: ReadonlyMap<string, string>,
	env: Record<string, string | undefined>,
): string {
	const pick = (key: string) => serviceEnv.get(key) || env[key] || undefined;
	const port = pick("WEB_PORT") ?? "3001";
	let host = pick("WEB_BIND_HOST") ?? "localhost";
	if (host === "0.0.0.0") host = "127.0.0.1";
	else if (host === "::" || host === "[::]") host = "[::1]";
	else if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
	return `http://${host}:${port}/api/status`;
}

function restartWithServiceRestart(io: CliIO) {
	return (paths: ServicePaths, timeoutMs: number) =>
		runServiceRestart({ paths, wait: true }, { io, timeoutMs });
}

async function startWithServiceManager(platform: NodeJS.Platform): Promise<Result<void, string>> {
	const mgr = selectServiceManager(platform, bunCommandRunner, process.getuid?.() ?? 0);
	if (!mgr.ok) return mgr;
	const started = await mgr.value.start();
	return started.ok ? ok(undefined) : err(`${mgr.value.kind} start failed: ${started.error}`);
}

function resolveDeps(overrides: Partial<ServiceUpgradeDeps>): ServiceUpgradeDeps {
	const io = overrides.io ?? defaultCliIO();
	return {
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		main: Bun.main,
		io,
		fetch: (url, init) => fetch(url, init),
		downloadScratchRoot: tmpdir(),
		maxAssetBytes: MAX_RELEASE_ASSET_BYTES,
		runPreflight: spawnPreflight,
		restart: restartWithServiceRestart(io),
		restartWaitMs: loadRestartWaitMs,
		kill: process.kill.bind(process),
		sleep: Bun.sleep,
		now: Date.now,
		pollIntervalMs: DEFAULT_POLL_MS,
		stabilityMs: DEFAULT_STABILITY_MS,
		httpReadyMs: DEFAULT_HTTP_READY_MS,
		probeStatus: probeStatusWithFetch,
		env: process.env,
		clearQuarantine: clearQuarantineWithXattr,
		startService: () => startWithServiceManager(overrides.platform ?? process.platform),
		probeWritable: probeWritableDir,
		freeSpace: probeFreeSpace,
		buildCommit: probeBuildCommit,
		requestReexec: (paths) => writeFileSync(supervisorReexecFile(paths.dataDir), ""),
		findPathBinary: () => Bun.which("bound"),
		binaryVersion: probeBinaryVersion,
		win32Fs: defaultWin32FsOps,
		...overrides,
	};
}

function isAlive(kill: ServiceUpgradeDeps["kill"], pid: number | null): pid is number {
	return pid !== null && isPidAlive(pid, kill);
}

/** The commit in a `bound X (<commit>, built ...)` version line, or null. */
export function parseVersionCommit(line: string): string | null {
	const commit = /^bound \S+ \(([^,\s)]+)/.exec(line.trim())?.[1];
	return commit && commit !== "dev" ? commit : null;
}

async function probeBuildCommit(binary: string): Promise<string | null> {
	const result = await spawnPreflight([binary, "--version"], tmpdir());
	if (result.code !== 0) return null;
	return parseVersionCommit(result.stdout.split("\n")[0] ?? "");
}

/**
 * How the upgrade restarts onto the new binaries (#751): `reexec` when the
 * running supervisor's commit differs from the new build and it advertises
 * `reexec` (on Windows, only under a bound-service.exe that relaunches it,
 * #764); otherwise a drained daemon restart under the running supervisor,
 * with `staleSupervisor` set when that supervisor keeps running old code.
 */
export function planSupervisorRestart(
	state: SupervisorState,
	newCommit: string | null,
): { mode: "restart" | "reexec"; staleSupervisor: boolean } {
	if (newCommit === null || state.commit === newCommit) {
		return { mode: "restart", staleSupervisor: false };
	}
	if (supervisorCan(state, "reexec")) {
		return { mode: "reexec", staleSupervisor: false };
	}
	return { mode: "restart", staleSupervisor: true };
}

/**
 * Creates and deletes a uniquely named file in `dir`: the two operations the
 * swap needs (staging `.next`, renaming into place). Null when both work.
 */
export function probeWritableDir(dir: string): string | null {
	const probe = join(dir, `.bound-upgrade-probe-${process.pid}-${Date.now()}`);
	try {
		writeFileSync(probe, "", { flag: "wx" });
	} catch (error) {
		return `creating a file there failed: ${errorMessage(error)}`;
	}
	try {
		rmSync(probe, { force: true });
	} catch (error) {
		return `deleting a file there failed: ${errorMessage(error)}`;
	}
	return null;
}

/** Bytes available to unprivileged writers on the volume holding `dir`, or null. */
export function probeFreeSpace(dir: string): number | null {
	try {
		const stats = statfsSync(dir);
		const bytes = Number(stats.bavail) * Number(stats.bsize);
		return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
	} catch {
		return null;
	}
}

function fileSize(path: string): number {
	try {
		return statSync(path).size;
	} catch {
		return 0;
	}
}

/**
 * Bytes the staging and swap add to the bin directory's volume (#753): every
 * new binary written as `.next` (less any leftover `.next` it replaces), plus,
 * off Windows, a full `.prev` copy of each installed binary. The Windows swap
 * renames the installed binary to `.prev`, which takes no space.
 */
function stagingRequirement(
	slots: readonly UpgradeSlot[],
	binaries: readonly UpgradeBinary[],
	platform: NodeJS.Platform,
): number {
	let bytes = 0;
	for (const [index, slot] of slots.entries()) {
		const incoming = (binaries[index] as UpgradeBinary).size;
		bytes += Math.max(0, incoming - fileSize(nextPath(slot.dest)));
		if (platform !== "win32") bytes += fileSize(slot.dest);
	}
	return bytes;
}

function insufficientSpaceMessage(
	binDir: string,
	required: number,
	available: number,
	platform: NodeJS.Platform,
): string {
	const what =
		platform === "win32"
			? "the new binaries staged as .next"
			: "the new binaries staged as .next plus a .prev copy of each installed binary";
	return `not enough free space on the volume holding ${binDir}: the upgrade needs ${required} bytes (${what}) and ${available} bytes are available. Nothing was staged and the installed binaries are unchanged. Free at least ${required - available} bytes on that volume (old *.prev, *.old, *.failed, or *.next copies beside the binaries can go) and retry.`;
}

/** Binary names an upgrade's leftovers derive from. */
const UPGRADE_BINARIES = ["bound", ...SIBLINGS] as const;

/**
 * Removes upgrade leftovers from `binDir` after a verified upgrade (#753):
 * `.next`, `.tmp`, `.prev.tmp`, `.failed` and `*.<ts>.old` files of the bound
 * binaries, and every `.prev` except those of `keep` (this run's rollback
 * set). Files that cannot be deleted (a Windows image still mapped) stay for
 * a later run. Resolves with what was removed.
 */
export function pruneUpgradeLeftovers(
	binDir: string,
	keep: readonly string[],
	platform: NodeJS.Platform,
	remove: (path: string) => void = (path) => rmSync(path, { force: true }),
): { files: string[]; bytes: number } {
	const exe = platform === "win32" ? "\\.exe" : "";
	const leftover = new RegExp(
		`^(?:${UPGRADE_BINARIES.join("|")})${exe}(?:\\.next|\\.tmp|\\.prev\\.tmp|\\.failed|\\.prev|(?:\\.(?:prev|failed|next))?\\.\\d+\\.old)$`,
		platform === "win32" ? "i" : "",
	);
	const same = (a: string, b: string) => (platform === "win32" ? sameWin32Path(a, b) : a === b);
	const kept = keep.map(prevPath);
	const removed = { files: [] as string[], bytes: 0 };
	let names: string[];
	try {
		names = readdirSync(binDir);
	} catch {
		return removed;
	}
	for (const name of names) {
		if (!leftover.test(name)) continue;
		const path = join(binDir, name);
		if (kept.some((k) => same(k, path))) continue;
		const size = fileSize(path);
		try {
			remove(path);
		} catch {
			continue;
		}
		removed.files.push(path);
		removed.bytes += size;
	}
	return removed;
}

function sameWin32Path(a: string, b: string): boolean {
	return win32.normalize(a).toLowerCase() === win32.normalize(b).toLowerCase();
}

/**
 * On Windows the SCM service runs a service-owned copy of `bound.exe` (#665).
 * When supervisor.json shows the service running that copy, the upgrade
 * replaces it, whichever `bound.exe` the operator invoked (e.g. the one in
 * `~\.local\bin`). Other platforms, and legacy installs that still run the
 * binary in place, upgrade `paths.execPath` as before.
 */
function serviceCopyPaths(deps: ServiceUpgradeDeps, paths: ServicePaths): ServicePaths {
	if (deps.platform !== "win32") return paths;
	const copy = serviceBinary(paths.dataDir, "bound");
	const state = readSupervisorState(paths.stateFile);
	if (state && sameWin32File(state.binary, copy)) return { ...paths, execPath: state.binary };
	return paths;
}

/** The fail-fast message when the swap directory is not writable (#665). */
function unwritableMessage(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	binDir: string,
	reason: string,
): string {
	const head = `${binDir} is not writable by this process (${reason}); staging the new binaries beside ${paths.execPath} and swapping them in needs create and delete rights on that directory. Nothing was downloaded and the installed binaries are unchanged.`;
	if (deps.platform !== "win32") {
		return `${head}\nRun \`bound service upgrade\` as an account that can write ${binDir}.`;
	}
	return [
		head,
		`The Windows service (NT SERVICE\\Bound) only has read/execute on ${binDir}. To fix it once, from an elevated (Administrator) terminal run:`,
		`  bound service install --config-dir "${paths.configDir}"`,
		`That copies the binaries into the service-owned ${serviceBinDir(paths.dataDir)} and points the service there, so later upgrades and rollouts run unattended.`,
		`Or upgrade it yourself now with \`bound service upgrade --config-dir "${paths.configDir}"\` from an account that can write ${binDir}.`,
	].join("\n");
}

/** One binary to replace: where it lives and which release asset replaces it. */
interface UpgradeSlot {
	dest: string;
	asset: string;
}

interface DownloadedBinary {
	path: string;
	size: number;
}

// Keep the existing --local snapshot behavior; release binaries are file-backed.
type UpgradeBinary = DownloadedBinary | { bytes: Uint8Array; size: number };

interface ReleaseAsset {
	name: string;
	browser_download_url: string;
}

interface Release {
	tag: string;
	assets: Map<string, string>;
}

const GITHUB_HEADERS = {
	Accept: "application/vnd.github+json",
	"User-Agent": "bound-service-upgrade",
} as const;

async function fetchRelease(
	deps: ServiceUpgradeDeps,
	repo: string,
	version: string,
): Promise<Result<Release, string>> {
	const url =
		version === "latest"
			? `https://api.github.com/repos/${repo}/releases/latest`
			: `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(version)}`;
	let response: Response;
	try {
		response = await deps.fetch(url, { headers: GITHUB_HEADERS });
	} catch (error) {
		return err(`GET ${url} failed: ${errorMessage(error)}`);
	}
	if (!response.ok) return err(`GET ${url} returned HTTP ${response.status}`);
	let body: { tag_name?: unknown; assets?: unknown };
	try {
		body = (await response.json()) as { tag_name?: unknown; assets?: unknown };
	} catch (error) {
		return err(`GET ${url} returned unreadable JSON: ${errorMessage(error)}`);
	}
	if (body === null || typeof body !== "object")
		return err(`GET ${url} returned no tag_name/assets`);
	if (typeof body.tag_name !== "string" || !Array.isArray(body.assets)) {
		return err(`GET ${url} returned no tag_name/assets`);
	}
	const assets = new Map<string, string>();
	for (const asset of body.assets as ReleaseAsset[]) {
		if (typeof asset?.name === "string" && typeof asset.browser_download_url === "string") {
			assets.set(asset.name, asset.browser_download_url);
		}
	}
	return ok({ tag: body.tag_name, assets });
}

async function readDownload(
	deps: ServiceUpgradeDeps,
	release: Release,
	name: string,
	limit: number,
	consume: (chunk: Uint8Array) => void | Promise<void>,
): Promise<Result<number, string>> {
	const url = release.assets.get(name);
	if (url === undefined) return err(`release ${release.tag} has no asset ${name}`);
	let response: Response;
	try {
		response = await deps.fetch(url, { headers: { "User-Agent": GITHUB_HEADERS["User-Agent"] } });
	} catch (error) {
		return err(`downloading ${name} failed: ${errorMessage(error)}`);
	}
	const reader = response.body?.getReader();
	if (response.url !== "" && response.url !== url) {
		// SHA256SUMS and its signature anchor trust, so they may not leave the
		// requested origin (GitHub's asset CDN aside). A binary is digest-checked
		// against them, so it only has to stay on https.
		const manifest = name === "SHA256SUMS" || name === SIGNATURE_ASSET;
		const allowed = manifest
			? isAllowedDownloadRedirect(url, response.url)
			: !(url.startsWith("https:") && !response.url.startsWith("https:"));
		if (!allowed) {
			await reader?.cancel().catch(() => {});
			return err(`downloading ${name} redirected to ${response.url}, which is not allowed`);
		}
	}
	try {
		if (!response.ok) return err(`downloading ${name} returned HTTP ${response.status}`);
		if (!reader) return err(`reading the ${name} download failed: response has no body`);
		const tooLarge = () => err(`the ${name} download exceeds the ${limit}-byte limit`);
		if (Number(response.headers.get("Content-Length")) > limit) return tooLarge();
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return ok(size);
			size += value.byteLength;
			if (size > limit) return tooLarge();
			await consume(value);
		}
	} catch (error) {
		return err(`reading the ${name} download failed: ${errorMessage(error)}`);
	} finally {
		if (reader) {
			await reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	}
}

async function downloadMetadata(
	deps: ServiceUpgradeDeps,
	release: Release,
	name: string,
): Promise<Result<Uint8Array, string>> {
	const chunks: Uint8Array[] = [];
	const result = await readDownload(deps, release, name, MAX_RELEASE_METADATA_BYTES, (chunk) => {
		if (chunk.byteLength > 0) chunks.push(chunk);
	});
	return result.ok ? ok(Buffer.concat(chunks, result.value)) : result;
}

async function downloadBinary(
	deps: ServiceUpgradeDeps,
	release: Release,
	name: string,
	path: string,
	expected: string,
): Promise<Result<DownloadedBinary, string>> {
	try {
		const file = await open(path, "wx", 0o600);
		const hasher = new Bun.CryptoHasher("sha256");
		try {
			const size = await readDownload(deps, release, name, deps.maxAssetBytes, async (chunk) => {
				hasher.update(chunk);
				let offset = 0;
				while (offset < chunk.byteLength) {
					const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset);
					if (bytesWritten === 0) throw new Error("scratch write made no progress");
					offset += bytesWritten;
				}
			});
			if (!size.ok) return size;
			const actual = hasher.digest("hex");
			if (actual !== expected) {
				return err(`${name} digest mismatch: SHA256SUMS says ${expected}, download is ${actual}`);
			}
			return ok({ path, size: size.value });
		} finally {
			await file.close();
		}
	} catch (error) {
		return err(`writing the ${name} download to scratch failed: ${errorMessage(error)}`);
	}
}

/** A release addressed by URL template rather than looked up through the GitHub API. */
function releaseFromSource(
	source: UpgradeSource,
	version: string,
	slots: readonly UpgradeSlot[],
): Release {
	const assets = new Map<string, string>([["SHA256SUMS", source.sha256sumsUrl]]);
	for (const slot of slots) {
		assets.set(slot.asset, expandArtifactUrl(source.artifactUrlTemplate, version, slot.asset));
	}
	return { tag: version, assets };
}

/**
 * Downloads every slot's asset and checks it against SHA256SUMS, after
 * verifying SHA256SUMS itself when a signature is configured. Writes only to scratch.
 */
async function downloadVerified(
	deps: ServiceUpgradeDeps,
	release: Release,
	slots: readonly UpgradeSlot[],
	scratchDir: string,
	signature?: ManifestSignature,
): Promise<Result<DownloadedBinary[], string>> {
	const sumsBytes = await downloadMetadata(deps, release, "SHA256SUMS");
	if (!sumsBytes.ok) return sumsBytes;
	if (signature !== undefined) {
		const sigRelease: Release = {
			tag: release.tag,
			assets: new Map([[SIGNATURE_ASSET, signature.url]]),
		};
		const sigBytes = await downloadMetadata(deps, sigRelease, SIGNATURE_ASSET);
		if (!sigBytes.ok) return sigBytes;
		const verified = await verifyManifestSignature(
			sumsBytes.value,
			sigBytes.value,
			signature.publicKey,
		);
		if (!verified.ok) return verified;
		deps.io.log("Verified the ML-DSA-87 signature over SHA256SUMS.");
	}
	const sums = parseSha256Sums(new TextDecoder().decode(sumsBytes.value));
	if (!sums.ok) return sums;
	const verified: DownloadedBinary[] = [];
	for (const slot of slots) {
		const expected = sums.value.get(slot.asset);
		if (expected === undefined) return err(`SHA256SUMS has no entry for ${slot.asset}`);
		const binary = await downloadBinary(
			deps,
			release,
			slot.asset,
			join(scratchDir, slot.asset),
			expected,
		);
		if (!binary.ok) return binary;
		verified.push(binary.value);
	}
	return ok(verified);
}

const nextPath = (dest: string) => `${dest}.next`;
const prevPath = (dest: string) => `${dest}.prev`;

function removeStaged(slots: readonly UpgradeSlot[]): void {
	for (const slot of slots) rmSync(nextPath(slot.dest), { force: true });
}

/** Writes each verified binary to a fresh `<dest>.next` inode at 0755. */
async function stage(
	deps: ServiceUpgradeDeps,
	slots: readonly UpgradeSlot[],
	binaries: readonly UpgradeBinary[],
): Promise<void> {
	for (const [index, slot] of slots.entries()) {
		const next = nextPath(slot.dest);
		rmSync(next, { force: true });
		const binary = binaries[index] as UpgradeBinary;
		if ("path" in binary) copyFileSync(binary.path, next);
		else writeFileSync(next, binary.bytes, { mode: 0o755 });
		if (deps.platform !== "win32") chmodSync(next, 0o755);
		if (deps.platform === "darwin") {
			try {
				await deps.clearQuarantine(next);
			} catch {
				// Best effort: a file this process wrote has no quarantine attribute to clear.
			}
		}
	}
}

/** Copies `from` to `to` through a temp file and a rename in `to`'s directory. */
function copyAtomically(from: string, to: string): void {
	const tmp = `${to}.tmp`;
	rmSync(tmp, { force: true });
	copyFileSync(from, tmp);
	try {
		chmodSync(tmp, 0o755);
	} catch {
		// Windows ignores the mode.
	}
	renameSync(tmp, to);
}

/**
 * Windows cannot overwrite or delete a running `.exe`, but it can rename one:
 * move the live binary aside to `.prev`, then rename `.next` into its place.
 * Every stale `.prev` is cleared before the journal goes down, so after it any
 * `.prev` beside a journaled slot is this run's copy of the old binary.
 */
function swapWin32(
	slots: readonly UpgradeSlot[],
	fsOps: Win32FsOps = defaultWin32FsOps,
	journal: string | null = null,
): Result<void, string> {
	try {
		for (const slot of slots) removeOrSetAside(prevPath(slot.dest), fsOps);
		if (journal !== null) writeSwapJournal(journal, slots, "win32");
	} catch (error) {
		return err(`preparing the swap failed: ${errorMessage(error)}`);
	}
	const swapped: UpgradeSlot[] = [];
	try {
		for (const slot of slots) {
			fsOps.renameSync(slot.dest, prevPath(slot.dest));
			swapped.push(slot);
			fsOps.renameSync(nextPath(slot.dest), slot.dest);
		}
	} catch (error) {
		const restored = restore(swapped, "win32", fsOps);
		if (restored.ok && journal !== null) rmSync(journal, { force: true });
		return err(
			`swapping in the new binaries failed: ${errorMessage(error)}${restored.ok ? "" : `; ${restored.error}`}`,
		);
	}
	if (journal !== null) rmSync(journal, { force: true });
	sweepSetAside(slots, fsOps);
	return ok(undefined);
}

/** File operations the Windows swap uses; injectable so tests can simulate a locked image. */
export interface Win32FsOps {
	rmSync: (path: string, options: { force: boolean }) => void;
	renameSync: (from: string, to: string) => void;
	existsSync: (path: string) => boolean;
	readdirSync: (dir: string) => string[];
	now: () => number;
}

const defaultWin32FsOps: Win32FsOps = {
	rmSync,
	renameSync,
	existsSync,
	readdirSync: (dir) => readdirSync(dir),
	now: Date.now,
};

/**
 * Deletes `path`; when Windows refuses because a running process still maps
 * that image (EPERM/EBUSY), renames it to `<path>.<ts>.old` instead, which
 * Windows permits for a running executable.
 */
function removeOrSetAside(path: string, fsOps: Win32FsOps): void {
	try {
		fsOps.rmSync(path, { force: true });
	} catch {
		fsOps.renameSync(path, `${path}.${fsOps.now()}.old`);
	}
}

/** Best-effort removal of `*.old` leftovers beside each slot; locked ones stay for a later run. */
function sweepSetAside(slots: readonly UpgradeSlot[], fsOps: Win32FsOps): void {
	for (const dir of new Set(slots.map((slot) => dirname(slot.dest)))) {
		let names: string[];
		try {
			names = fsOps.readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".old")) continue;
			try {
				fsOps.rmSync(join(dir, name), { force: true });
			} catch {
				// Still mapped by a running process (EPERM/EBUSY); a later upgrade sweeps it.
			}
		}
	}
}

/** Windows rollback: the (possibly running) new binary moves aside, `.prev` renames back. */
function restoreWin32(slot: UpgradeSlot, fsOps: Win32FsOps = defaultWin32FsOps): void {
	const failed = `${slot.dest}.failed`;
	if (fsOps.existsSync(slot.dest)) {
		removeOrSetAside(failed, fsOps);
		fsOps.renameSync(slot.dest, failed);
	}
	fsOps.renameSync(prevPath(slot.dest), slot.dest);
}

/** Test seam: the Windows swap with injected file operations. */
export function swapWin32ForTest(
	dests: readonly string[],
	fsOps: Win32FsOps,
): Result<void, string> {
	return swapWin32(
		dests.map((dest) => ({ dest, asset: "" })),
		fsOps,
	);
}

/** Free space kept on the data volume for the running daemon when the copy shares it (#1081). */
const DAEMON_WRITE_MARGIN_BYTES = 256 * 1024 * 1024;

/** What the database copy needs on the scratch volume (#1081). */
interface CopyRequirement {
	copy: number;
	headroom: number;
	margin: number;
	required: number;
}

/**
 * Bytes the preflight's copy of a database whose read transaction sees `pages`
 * in-use pages of `pageSize` bytes needs (#1081). `page_count` read through a
 * live connection counts the latest committed state, including pages that so
 * far exist only in the WAL, and VACUUM INTO writes exactly the pages not on the
 * freelist, so `pages * pageSize` bounds the copy. The preflight then migrates
 * the copy, which writes its changes through the copy's own WAL beside it: half
 * the copy again covers a migration that rewrites up to half the database. When
 * the scratch volume also holds the live data directory, a fixed margin stays
 * free so the running daemon can keep writing while the copy exists.
 */
function copyRequirement(pages: number, pageSize: number, sameVolume: boolean): CopyRequirement {
	const copy = pages * pageSize;
	const headroom = Math.ceil(copy / 2);
	const margin = sameVolume ? DAEMON_WRITE_MARGIN_BYTES : 0;
	return { copy, headroom, margin, required: copy + headroom + margin };
}

function insufficientCopySpaceMessage(
	scratchRoot: string,
	liveDb: string,
	need: CopyRequirement,
	available: number,
): string {
	const parts = [
		`${need.copy} for the database pages`,
		`${need.headroom} for the preflight's migration of the copy`,
	];
	if (need.margin > 0) {
		parts.push(
			`${need.margin} kept free for the running daemon, whose data directory is on the same volume`,
		);
	}
	return `not enough free space on the volume holding ${scratchRoot} for the preflight's copy of ${liveDb}: the copy needs ${need.required} bytes (${parts.join(", ")}) and ${available} bytes are available. Nothing was copied. Free at least ${need.required - available} bytes on that volume and retry.`;
}

/** True unless `a` and `b` are known to sit on different devices. */
function onSameVolume(a: string, b: string): boolean {
	try {
		return statSync(a).dev === statSync(b).dev;
	} catch {
		return true;
	}
}

/** What `preflight` needs: the preflight runner, plus where and how it checks space for the copy. */
interface PreflightDeps {
	runPreflight: ServiceUpgradeDeps["runPreflight"];
	/**
	 * Where the scratch directory for the copy is created. Defaults to the data
	 * directory, so the copy lands on the volume holding `bound.db` (#1115), or
	 * to tmpdir() while the data directory does not exist yet.
	 */
	scratchRoot?: string;
	/** Free bytes on the volume holding a directory, or null when unreadable. */
	freeSpace?: (dir: string) => number | null;
	/** Whether two directories share a volume. */
	sameVolume?: (a: string, b: string) => boolean;
}

/** Name prefix of the preflight's scratch directories (#1115). */
const PREFLIGHT_SCRATCH_PREFIX = ".bound-upgrade-preflight-";
/** File in a scratch directory naming the pid of the preflight that owns it. */
const PREFLIGHT_OWNER_FILE = "owner.pid";
/** Age past which a scratch directory with no readable owner counts as abandoned. */
const UNOWNED_SCRATCH_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Removes scratch directories an earlier preflight left in `root` when it
 * crashed (#1115). A directory is removed when the pid in its owner file is no
 * longer alive, or, with no readable owner file, when it is older than an
 * hour. Symlinks, plain files, and entries without the prefix are left alone,
 * as is anything that cannot be removed.
 */
function sweepStalePreflightScratch(root: string, now: number): void {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(PREFLIGHT_SCRATCH_PREFIX)) continue;
		const dir = join(root, name);
		try {
			const stats = lstatSync(dir);
			if (!stats.isDirectory()) continue;
			let owner: number | null = null;
			try {
				const parsed = Number.parseInt(readFileSync(join(dir, PREFLIGHT_OWNER_FILE), "utf-8"), 10);
				if (Number.isSafeInteger(parsed) && parsed > 0) owner = parsed;
			} catch {
				// No owner file: a preflight that crashed before writing it, or not ours.
			}
			const abandoned =
				owner !== null
					? owner !== process.pid && !isPidAlive(owner)
					: now - stats.mtimeMs > UNOWNED_SCRATCH_MAX_AGE_MS;
			if (abandoned) rmSync(dir, { recursive: true, force: true });
		} catch {
			// Unreadable or still in use; a later upgrade sweeps it.
		}
	}
}

/**
 * Runs `binary service preflight` for the upgrade. With a live database it
 * first asks the staged binary for the read-only fast path (#1116):
 * `--read-only-live` validates the config and only reads the live database,
 * so when no schema migration is pending nothing is copied and no free space
 * is needed. Exit 1 there is a config or service.env failure and aborts; exit
 * 2, or an older binary that rejects the flag, falls through to the full
 * preflight below.
 *
 * The full preflight runs against a VACUUM INTO copy of the live database (a
 * consistent read while the daemon keeps writing through WAL), in a scratch
 * dir that catches the binary's logs. The scratch dir sits inside the data
 * directory, on the same volume as `bound.db` (#1115); only while the data
 * directory does not exist yet does it fall back to tmpdir(). Scratch dirs
 * left by a crashed preflight are swept first. Before the copy, the free
 * space on the scratch volume is checked against `copyRequirement` (#1081);
 * when it cannot be read the copy goes ahead unchecked. Without a database the
 * preflight still checks the config against a fresh one. The scratch dir is
 * removed on every path, including a copy that fails partway. Also used by the
 * daemon-side rollover (#532) before it starts an upgrade.
 */
export async function preflight(
	deps: PreflightDeps,
	paths: ServicePaths,
	stagedBinary: string,
): Promise<Result<void, string>> {
	const scratchRoot = deps.scratchRoot ?? (existsSync(paths.dataDir) ? paths.dataDir : tmpdir());
	let scratchDir: string | null = null;
	try {
		sweepStalePreflightScratch(scratchRoot, Date.now());
		scratchDir = mkdtempSync(join(scratchRoot, PREFLIGHT_SCRATCH_PREFIX));
		writeFileSync(join(scratchDir, PREFLIGHT_OWNER_FILE), `${process.pid}\n`);
		const scratchDb = join(scratchDir, "bound.db");
		const liveDb = join(paths.dataDir, "bound.db");
		const serviceEnv = readServiceEnvFile(paths.envFile);
		if (!serviceEnv.ok) return err(serviceEnv.error);
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) env[key] = value;
		}
		for (const [key, value] of serviceEnv.value) env[key] = value;
		const baseArgv = [stagedBinary, "service", "preflight", "--config-dir", paths.configDir];
		if (existsSync(liveDb)) {
			const fast = await deps.runPreflight(
				[...baseArgv, "--db-path", liveDb, READ_ONLY_LIVE_FLAG],
				scratchDir,
				env,
			);
			if (fast.code === 0) return ok(undefined);
			if (fast.code === 1 && !rejectsReadOnlyLiveFlag(fast)) {
				return err(`preflight of the new binary exited 1${preflightDetail(fast)}`);
			}
			const checkSpace = (pages: number, pageSize: number): Result<void, string> => {
				const available = (deps.freeSpace ?? probeFreeSpace)(scratchRoot);
				if (available === null) return ok(undefined);
				const shared = (deps.sameVolume ?? onSameVolume)(scratchRoot, paths.dataDir);
				const need = copyRequirement(pages, pageSize, shared);
				return available < need.required
					? err(insufficientCopySpaceMessage(scratchRoot, liveDb, need, available))
					: ok(undefined);
			};
			const snapshot = snapshotDatabase(liveDb, scratchDb, checkSpace);
			if (!snapshot.ok) return snapshot;
		}
		const result = await deps.runPreflight([...baseArgv, "--db-path", scratchDb], scratchDir, env);
		if (result.code !== 0) {
			return err(`preflight of the new binary exited ${result.code}${preflightDetail(result)}`);
		}
		return ok(undefined);
	} catch (error) {
		return err(`preflight of the new binary could not run: ${errorMessage(error)}`);
	} finally {
		if (scratchDir !== null) rmSync(scratchDir, { recursive: true, force: true });
	}
}

/** The staged binary's read-only fast-path flag (#1116). */
const READ_ONLY_LIVE_FLAG = "--read-only-live";

/** True when the preflight failed because the binary predates {@link READ_ONLY_LIVE_FLAG}. */
function rejectsReadOnlyLiveFlag(result: CommandResult): boolean {
	const output = `${result.stderr}\n${result.stdout}`;
	return output.includes(`No flag registered for ${READ_ONLY_LIVE_FLAG}`);
}

/** The last lines of a failed preflight's output, prefixed for an error message. */
function preflightDetail(result: CommandResult): string {
	const detail = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-5).join("\n");
	return detail ? `:\n${detail}` : "";
}

/**
 * Opens `liveDb` read-only, passes its in-use page count and page size to
 * `checkSpace`, and copies it to `scratchDb` with VACUUM INTO when that passes.
 */
function snapshotDatabase(
	liveDb: string,
	scratchDb: string,
	checkSpace: (pages: number, pageSize: number) => Result<void, string>,
): Result<void, string> {
	let db: Database | null = null;
	try {
		db = new Database(liveDb, { readonly: true });
		const { pageCount, freePages, pageSize } = readDatabasePageUsage(db);
		const space = checkSpace(Math.max(0, pageCount - freePages), pageSize);
		if (!space.ok) return space;
		db.run("VACUUM INTO ?", [scratchDb]);
		return ok(undefined);
	} catch (error) {
		return err(`snapshotting ${liveDb} failed: ${errorMessage(error)}`);
	} finally {
		try {
			db?.close();
		} catch {
			// A read-only handle has nothing to flush; the snapshot result already stands.
		}
	}
}

/** Where the swap journal for binaries in `binDir` lives (#617). */
export function swapJournalPath(binDir: string): string {
	return join(binDir, ".bound-upgrade-journal.json");
}

/** What the swap journal records: the slots a multi-binary swap is replacing. */
interface SwapJournal {
	version: 1;
	platform: NodeJS.Platform;
	dests: string[];
	started_at: string;
}

/** Writes the swap journal through a temp file and a rename before the first binary rename. */
function writeSwapJournal(
	path: string,
	slots: readonly UpgradeSlot[],
	platform: NodeJS.Platform,
): void {
	const journal: SwapJournal = {
		version: 1,
		platform,
		dests: slots.map((slot) => slot.dest),
		started_at: new Date().toISOString(),
	};
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(journal)}\n`);
	renameSync(tmp, path);
}

/**
 * Finishes an interrupted multi-binary swap (#617). A journal in `binDir`
 * means a swap stopped between its first and last rename, so some binaries may
 * be new and some old. Every `.prev` beside a journaled slot is that run's copy
 * of the old binary (the swap saves or clears them before writing the
 * journal), so restoring each one puts the whole previous set back. Resolves
 * with the restored paths; the journal is removed once every slot is restored.
 */
export function reconcileInterruptedSwap(
	binDir: string,
	platform: NodeJS.Platform,
	fsOps: Win32FsOps = defaultWin32FsOps,
): Result<string[], string> {
	const path = swapJournalPath(binDir);
	if (!existsSync(path)) return ok([]);
	let journal: SwapJournal;
	try {
		journal = JSON.parse(readFileSync(path, "utf-8")) as SwapJournal;
		if (journal.version !== 1 || !Array.isArray(journal.dests)) throw new Error("unknown format");
	} catch (error) {
		return err(`the swap journal ${path} is unreadable: ${errorMessage(error)}`);
	}
	const restored: string[] = [];
	const failures: string[] = [];
	for (const dest of journal.dests) {
		const slot = { dest, asset: "" };
		try {
			fsOps.rmSync(nextPath(dest), { force: true });
			if (!fsOps.existsSync(prevPath(dest))) continue;
			if (platform === "win32") restoreWin32(slot, fsOps);
			else copyAtomically(prevPath(dest), dest);
			restored.push(dest);
		} catch (error) {
			failures.push(`${dest}: ${errorMessage(error)}`);
		}
	}
	if (failures.length > 0) {
		return err(
			`an interrupted upgrade left ${path}, and restoring .prev failed for ${failures.join(", ")}`,
		);
	}
	rmSync(path, { force: true });
	return ok(restored);
}

/**
 * Keeps each installed binary as `.prev`, then renames each `.next` over it.
 * The journal goes down after every `.prev` exists and before the first rename,
 * so an interrupted swap is detectable and reversible (#617).
 */
function swap(
	slots: readonly UpgradeSlot[],
	platform: NodeJS.Platform,
	fsOps: Win32FsOps,
): Result<void, string> {
	const first = slots[0];
	const journal = first ? swapJournalPath(dirname(first.dest)) : null;
	if (platform === "win32") return swapWin32(slots, fsOps, journal);
	try {
		for (const slot of slots) copyAtomically(slot.dest, prevPath(slot.dest));
	} catch (error) {
		return err(`saving the current binaries as .prev failed: ${errorMessage(error)}`);
	}
	try {
		if (journal !== null) writeSwapJournal(journal, slots, platform);
	} catch (error) {
		return err(`writing the swap journal failed: ${errorMessage(error)}`);
	}
	const swapped: UpgradeSlot[] = [];
	try {
		for (const slot of slots) {
			renameSync(nextPath(slot.dest), slot.dest);
			swapped.push(slot);
		}
	} catch (error) {
		const restored = restore(swapped, platform);
		if (restored.ok && journal !== null) rmSync(journal, { force: true });
		return err(
			`swapping in the new binaries failed: ${errorMessage(error)}${restored.ok ? "" : `; ${restored.error}`}`,
		);
	}
	if (journal !== null) rmSync(journal, { force: true });
	return ok(undefined);
}

/** Puts each slot's `.prev` copy back at its path (temp copy + rename). */
function restore(
	slots: readonly UpgradeSlot[],
	platform: NodeJS.Platform,
	fsOps: Win32FsOps = defaultWin32FsOps,
): Result<void, string> {
	const failures: string[] = [];
	for (const slot of slots) {
		try {
			if (platform === "win32") restoreWin32(slot, fsOps);
			else copyAtomically(prevPath(slot.dest), slot.dest);
		} catch (error) {
			failures.push(`${slot.dest}: ${errorMessage(error)}`);
		}
	}
	return failures.length === 0
		? ok(undefined)
		: err(`restoring .prev failed for ${failures.join(", ")}`);
}

/** The service must be up under `bound supervise` running this binary, or a restart cannot pick it up. */
function checkSupervised(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
): Result<SupervisorState, string> {
	const state = readSupervisorState(paths.stateFile);
	if (!state || !isAlive(deps.kill, state.supervisorPid) || !isAlive(deps.kill, state.childPid)) {
		return err(
			`no running supervised daemon (checked ${paths.stateFile}); start it with \`bound service install\` before upgrading`,
		);
	}
	if (state.binary !== paths.execPath) {
		return err(
			`the service runs ${state.binary}, not ${paths.execPath}; run that binary's \`service upgrade\``,
		);
	}
	return ok(state);
}

/**
 * After the restart reported a respawn: supervisor.json must name a child
 * other than `previousChild`, and for the whole stability window that child
 * must stay alive with an unchanged pid, the supervisor process must stay
 * alive, and the last event must be `start` or `restart`.
 */
async function verifyStable(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	previousChild: number,
): Promise<Result<number, string>> {
	const first = readSupervisorState(paths.stateFile);
	const child = first?.childPid ?? null;
	if (!first || child === null || child === previousChild) {
		return err("supervisor.json does not show a new daemon after the restart");
	}
	const deadline = deps.now() + deps.stabilityMs;
	for (;;) {
		const state = readSupervisorState(paths.stateFile);
		const kind = state?.lastEvent.kind;
		if (!state || (kind !== "start" && kind !== "restart")) {
			return err(`supervisor reported "${kind ?? "no state"}" after the restart`);
		}
		if (state.childPid !== child) {
			return err(`the daemon respawned again (pid ${child} -> ${state.childPid ?? "none"})`);
		}
		if (!isAlive(deps.kill, child)) return err(`the new daemon (pid ${child}) exited`);
		if (!isAlive(deps.kill, state.supervisorPid)) return err("the supervisor exited");
		if (deps.now() >= deadline) return ok(child);
		await deps.sleep(deps.pollIntervalMs);
	}
}

/**
 * After the stability window (#606): polls `GET /api/status` until the new
 * daemon answers 2xx, while `child` stays the live daemon. A slow boot that
 * outlasts the stability window passes once it listens; a daemon that never
 * listens within `httpReadyMs` fails the upgrade and triggers the rollback.
 */
async function waitForHttpReady(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	child: number,
): Promise<Result<string, string>> {
	const serviceEnv = readServiceEnvFile(paths.envFile);
	const url = daemonStatusUrl(serviceEnv.ok ? serviceEnv.value : new Map(), deps.env);
	const deadline = deps.now() + deps.httpReadyMs;
	let last = "no response";
	for (;;) {
		const status = await deps.probeStatus(url, HTTP_PROBE_TIMEOUT_MS);
		if (status !== null && status >= 200 && status < 300) return ok(url);
		last = status === null ? "no response" : `HTTP ${status}`;
		const state = readSupervisorState(paths.stateFile);
		if (state && state.childPid !== child) {
			return err(`the daemon respawned again (pid ${child} -> ${state.childPid ?? "none"})`);
		}
		if (!isAlive(deps.kill, child)) {
			return err(`the new daemon (pid ${child}) exited before ${url} answered`);
		}
		if (deps.now() >= deadline) {
			return err(
				`the new daemon (pid ${child}) did not answer ${url} within ${deps.httpReadyMs}ms (last: ${last})`,
			);
		}
		await deps.sleep(deps.pollIntervalMs);
	}
}

/** What `--outcome-file` records for the staged-rollout reconciler (#344). */
export interface UpgradeOutcome {
	version: string;
	ok: boolean;
	error: string | null;
	finished_at: string;
	/** Every binary the upgrade replaced and kept (#808); empty after a rollback. */
	replaced?: string[];
	/** Installed copies the upgrade left as they were, and why (#808). */
	skipped?: Array<{ path: string; reason: string }>;
}

/** Which binaries an upgrade replaced and which installed copies it left alone (#808). */
interface UpgradeReport {
	replaced: string[];
	skipped: Array<{ path: string; reason: string }>;
}

/**
 * Runs the upgrade. With `outcomeFile`, also writes an {@link UpgradeOutcome}
 * there when it finishes, so the daemon that comes up afterwards (the new one,
 * or the old one after a rollback) can report the result to the cluster.
 */
export async function runServiceUpgrade(
	args: ServiceUpgradeArgs & { readonly outcomeFile?: string },
	overrides: Partial<ServiceUpgradeDeps> = {},
): Promise<number> {
	const report: UpgradeReport = { replaced: [], skipped: [] };
	if (args.outcomeFile === undefined) return runUpgradeSteps(args, overrides, report);
	const io = overrides.io ?? defaultCliIO();
	const errors: string[] = [];
	const code = await runUpgradeSteps(
		args,
		{
			...overrides,
			io: {
				...io,
				log: (message: string) => io.log(message),
				error: (message: string) => {
					errors.push(message);
					io.error(message);
				},
			},
		},
		report,
	);
	const outcome: UpgradeOutcome = {
		version: args.version,
		ok: code === 0,
		error: code === 0 ? null : errors.join("\n") || `upgrade exited ${code}`,
		finished_at: new Date().toISOString(),
		replaced: report.replaced,
		skipped: report.skipped,
	};
	try {
		writeFileSync(args.outcomeFile, `${JSON.stringify(outcome)}\n`);
	} catch (error) {
		io.error(`writing ${args.outcomeFile} failed: ${errorMessage(error)}`);
	}
	return code;
}

/** Binaries to install, from a published release or a local build. */
interface ResolvedBinaries {
	/** How the logs name the build. */
	label: string;
	slots: UpgradeSlot[];
	binaries: UpgradeBinary[];
	/** Installed siblings a single-binary `--local` left alone. */
	skipped: UpgradeReport["skipped"];
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function sameFile(a: string, b: string): boolean {
	try {
		return realpathSync(a) === realpathSync(b);
	} catch {
		return false;
	}
}

/**
 * Locates each slot's replacement under `local`. A directory must hold every
 * installed binary, by its plain name (`bound`, as `bun run build` writes
 * `dist/`) or its release asset name (`bound-linux-amd64`). A single file
 * replaces `bound`; siblings come from beside it when present and otherwise
 * stay as installed.
 */
function resolveLocalBuild(
	local: string,
	slots: readonly UpgradeSlot[],
	names: readonly string[],
	exe: string,
	target: ReleaseTarget | null,
): Result<ResolvedBinaries, string> {
	const path = resolve(local);
	if (!existsSync(path)) return err(`--local ${path} does not exist`);
	const isDir = statSync(path).isDirectory();
	const dir = isDir ? path : dirname(path);
	const candidates = (name: string) => [
		join(dir, `${name}${exe}`),
		...(target === null ? [] : [join(dir, `${name}-${target}${exe}`)]),
	];
	const build: ResolvedBinaries = {
		label: isDir ? `the local build in ${path}` : `the local build ${path}`,
		slots: [],
		binaries: [],
		skipped: [],
	};
	for (const [index, slot] of slots.entries()) {
		const name = names[index] as string;
		let source: string | undefined;
		if (index === 0 && !isDir) {
			if (!isFile(path)) return err(`--local ${path} is not a regular file`);
			source = path;
		} else {
			source = candidates(name).find(isFile);
		}
		if (source === undefined) {
			if (!isDir) {
				build.skipped.push({ path: slot.dest, reason: `no ${name}${exe} build beside ${path}` });
				continue;
			}
			const wanted = candidates(name).map((c) => c.slice(dir.length + 1));
			return err(`${path} has no ${wanted.join(" or ")}`);
		}
		if (sameFile(source, slot.dest)) {
			return err(
				`--local ${source} is the installed binary ${slot.dest}; point it at a build output instead`,
			);
		}
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(readFileSync(source));
		} catch (error) {
			return err(`reading ${source} failed: ${errorMessage(error)}`);
		}
		if (bytes.length === 0) return err(`${source} is empty`);
		build.slots.push(slot);
		build.binaries.push({ bytes, size: bytes.length });
	}
	return ok(build);
}

/** The slots and verified binaries to install, from a release or a local build. */
async function resolveBinaries(
	deps: ServiceUpgradeDeps,
	args: ServiceUpgradeArgs,
	paths: ServicePaths,
	target: ReleaseTarget | null,
	scratchDir: string | null,
): Promise<Result<ResolvedBinaries, string>> {
	const binDir = dirname(paths.execPath);
	const exe = deps.platform === "win32" ? ".exe" : "";
	const names = ["bound", ...SIBLINGS.filter((name) => existsSync(join(binDir, `${name}${exe}`)))];
	const slots: UpgradeSlot[] = names.map((name, index) => ({
		dest: index === 0 ? paths.execPath : join(binDir, `${name}${exe}`),
		asset: target === null ? `${name}${exe}` : `${name}-${target}${exe}`,
	}));

	if (args.local !== undefined) {
		const build = resolveLocalBuild(args.local, slots, names, exe, target);
		if (!build.ok) return build;
		deps.io.log(`Upgrading to ${build.value.label}.`);
		for (const { path, reason } of build.value.skipped) {
			deps.io.log(`Leaving ${path} unchanged: ${reason}.`);
		}
		return ok(build.value);
	}

	if (target === null) return err("no release target for this host");
	const release: Result<Release, string> = args.source
		? ok(releaseFromSource(args.source, normalizeVersion(args.version), slots))
		: await fetchRelease(deps, args.repo, normalizeVersion(args.version));
	if (!release.ok) return release;
	deps.io.log(`Upgrading to ${release.value.tag} (${target}).`);

	if (scratchDir === null) return err("no release download scratch directory");
	const binaries = await downloadVerified(deps, release.value, slots, scratchDir, args.signature);
	if (!binaries.ok) return binaries;
	deps.io.log(`Verified ${slots.map((s) => s.asset).join(", ")} against SHA256SUMS.`);
	return ok({ label: release.value.tag, slots, binaries: binaries.value, skipped: [] });
}

/**
 * #562: an explicit `--readiness-timeout` is honoured as given, but one shorter
 * than the derived wait (`service.drain_timeout_ms` plus the respawn margin)
 * can misread a draining daemon as a failed respawn. The rollback then sends a
 * second restart signal, which skips the drain and kills the running turn.
 * Null when the flag is long enough or the derived wait could not be read
 * (`derivedMs` null).
 */
export function readinessTimeoutWarning(
	readinessTimeoutMs: number,
	derivedMs: number | null,
): string | null {
	if (derivedMs === null || readinessTimeoutMs >= derivedMs) return null;
	return `warning: --readiness-timeout ${readinessTimeoutMs}ms is shorter than the drain wait (${derivedMs}ms: service.drain_timeout_ms plus a ${RESPAWN_MARGIN_MS}ms respawn margin). A restart during a long turn can be misread as a failed respawn; the rollback's second restart signal then skips the drain and kills the running turn. Omit the flag to use the derived wait.`;
}

async function runUpgradeSteps(
	args: ServiceUpgradeArgs,
	overrides: Partial<ServiceUpgradeDeps>,
	report: UpgradeReport,
): Promise<number> {
	const deps = resolveDeps(overrides);
	const fail = (message: string) => {
		deps.io.error(`upgrade failed: ${message}`);
		return 1;
	};

	// A local build needs no published release target; the platform alone picks `.exe` and the swap.
	const target = releaseTarget(deps.platform, deps.arch);
	if (!target.ok && args.local === undefined) return fail(target.error);
	const paths = serviceCopyPaths(
		deps,
		resolveServicePaths(args.configDir, deps.execPath, deps.main),
	);
	if (paths.scriptPath !== null) {
		return fail(
			`bound is running from source (${paths.scriptPath}); upgrade replaces the compiled binary, so run it from a release download or \`just install\``,
		);
	}
	const reconciled = reconcileInterruptedSwap(dirname(paths.execPath), deps.platform);
	if (!reconciled.ok) return fail(reconciled.error);
	if (reconciled.value.length > 0) {
		deps.io.log(
			`Recovered an interrupted upgrade: restored ${reconciled.value.join(", ")} from .prev.`,
		);
	}
	const supervised = checkSupervised(deps, paths);
	if (!supervised.ok) return fail(supervised.error);
	// Fail before any download (#665): staging `.next` and renaming it over the
	// installed binary both need create/delete rights on its directory.
	const binDir = dirname(paths.execPath);
	const unwritable = deps.probeWritable(binDir);
	if (unwritable !== null) return fail(unwritableMessage(deps, paths, binDir, unwritable));

	// Both restarts wait out the old daemon's drain: a wait shorter than the
	// drain would misread a busy daemon as a failed respawn, and the rollback's
	// second restart signal would then cut the in-flight turn's drain short.
	// The derived wait is read once: it is the wait itself when the flag is
	// omitted, and the yardstick for the #562 warning when the flag is given.
	let derivedMs: number | null = null;
	try {
		derivedMs = await deps.restartWaitMs(args.configDir);
	} catch (error) {
		if (args.readinessTimeoutMs === undefined) {
			return fail(`reading the drain timeout failed: ${errorMessage(error)}`);
		}
	}
	let restartTimeoutMs: number;
	if (args.readinessTimeoutMs !== undefined) {
		restartTimeoutMs = args.readinessTimeoutMs;
		const warning = readinessTimeoutWarning(args.readinessTimeoutMs, derivedMs);
		if (warning !== null) deps.io.log(warning);
	} else {
		restartTimeoutMs = derivedMs as number;
	}

	const resolved = await resolveAndStageBinaries(
		deps,
		args,
		paths,
		target.ok ? target.value : null,
		report,
	);
	if (!resolved.ok) return fail(resolved.error);
	const { label, slots } = resolved.value;

	let checked: Result<void, string>;
	try {
		checked = await preflight(
			{
				runPreflight: deps.runPreflight,
				freeSpace: deps.freeSpace,
			},
			paths,
			nextPath(paths.execPath),
		);
	} catch (error) {
		checked = err(`preflight of the new binary could not run: ${errorMessage(error)}`);
	}
	if (!checked.ok) {
		removeStaged(slots);
		return fail(`${checked.error}\nThe installed binaries and the running service are unchanged.`);
	}
	deps.io.log("Preflight passed against a copy of the database.");

	const swapped = swap(slots, deps.platform, deps.win32Fs);
	if (!swapped.ok) {
		removeStaged(slots);
		return fail(swapped.error);
	}
	deps.io.log(`Installed ${label}; previous binaries kept as *.prev.`);
	report.replaced.push(...slots.map((slot) => slot.dest));

	let failure: string | null;
	const forward = { reexecRequested: false };
	try {
		failure = await restartAndVerify(deps, paths, restartTimeoutMs, supervised.value, forward);
	} catch (error) {
		failure = `restarting the new binaries threw: ${errorMessage(error)}`;
	}
	if (failure === null) {
		const pruned = pruneUpgradeLeftovers(
			binDir,
			slots.map((slot) => slot.dest),
			deps.platform,
			deps.platform === "win32" ? (path) => deps.win32Fs.rmSync(path, { force: true }) : undefined,
		);
		if (pruned.files.length > 0) {
			deps.io.log(
				`Removed ${pruned.files.length} stale upgrade files (${pruned.bytes} bytes) from ${binDir}.`,
			);
		}
		deps.io.log(`Upgrade to ${label} complete.`);
		await warnStalePathBinary(deps, paths);
		return 0;
	}

	deps.io.error(`upgrade failed after the swap: ${failure}; rolling back`);
	const restored = restore(slots, deps.platform, deps.win32Fs);
	report.replaced.length = 0;
	if (!restored.ok) {
		deps.io.error(`rollback failed: ${restored.error}`);
		return 1;
	}
	// #751: a supervisor that already re-exec'd onto the new image must re-exec
	// back onto the restored binary; a daemon restart would leave the new
	// supervisor code in charge of the previous daemon.
	const reexecedOnto = forward.reexecRequested
		? reexecedSupervisor(deps, paths, supervised.value)
		: null;
	let restartCode: number;
	let restartError = "";
	if (reexecedOnto !== null) {
		let restoredCommit: string | null = null;
		try {
			restoredCommit = await deps.buildCommit(paths.execPath);
		} catch {
			// Unknown commit: accept whichever image the supervisor re-execs into.
		}
		const back = await reexecAndWait(deps, paths, restartTimeoutMs, reexecedOnto, restoredCommit);
		if (back.ok) {
			deps.io.error(
				`Rolled back to the previous binaries and re-executed supervisor pid ${back.value.supervisorPid} on ${back.value.commit}.`,
			);
			return 1;
		}
		restartCode = 1;
		restartError = ` (re-exec back onto the previous binary: ${back.error})`;
	} else {
		try {
			restartCode = await deps.restart(paths, restartTimeoutMs);
		} catch (error) {
			restartCode = 1;
			restartError = ` (${errorMessage(error)})`;
		}
	}
	if (restartCode === 0) {
		deps.io.error("Rolled back to the previous binaries and restarted the daemon.");
		return 1;
	}
	const down = supervisorDown(deps, paths);
	if (down === null) {
		if (reexecedOnto !== null) {
			deps.io.error(
				`Rolled back to the previous binaries; restarting them failed${restartError}, and the supervisor still runs ${readSupervisorState(paths.stateFile)?.commit ?? reexecedOnto.commit} over them; run \`bound service stop\` then \`bound service start\`.`,
			);
			return 1;
		}
		deps.io.error(
			`Rolled back to the previous binaries; restarting them failed${restartError}, but the supervisor is still running and respawns the daemon with them.`,
		);
		return 1;
	}
	// #617: nothing respawns a daemon whose supervisor is gone, stopped, or gave up.
	deps.io.error(
		`Rolled back to the previous binaries; restarting them failed${restartError} and ${down}, so starting the service through the service manager.`,
	);
	const recovered = await startAndVerifyRecovery(deps, paths, restartTimeoutMs);
	if (recovered.ok) {
		deps.io.error(
			`Started the service with the previous binaries; daemon pid ${recovered.value} is running.`,
		);
	} else {
		deps.io.error(
			`rollback recovery failed: ${recovered.error}. The previous binaries are installed but the service is down; run \`bound service start\`.`,
		);
	}
	return 1;
}

/** Owns release scratch files until staging finishes, including every early return. */
async function resolveAndStageBinaries(
	deps: ServiceUpgradeDeps,
	args: ServiceUpgradeArgs,
	paths: ServicePaths,
	target: ReleaseTarget | null,
	report: UpgradeReport,
): Promise<Result<ResolvedBinaries, string>> {
	let scratchDir: string | null = null;
	let staging: readonly UpgradeSlot[] | null = null;
	try {
		if (args.local === undefined) {
			scratchDir = mkdtempSync(join(deps.downloadScratchRoot, "bound-upgrade-download-"));
		}
		try {
			const resolved = await resolveBinaries(deps, args, paths, target, scratchDir);
			if (!resolved.ok) return resolved;
			const { slots, binaries, skipped } = resolved.value;
			report.skipped.push(...skipped);

			// #753: fail before the first `.next` write when the volume cannot hold the
			// staged binaries and rollback copies. Any scratch on this volume is already allocated.
			const binDir = dirname(paths.execPath);
			const required = stagingRequirement(slots, binaries, deps.platform);
			const available = deps.freeSpace(binDir);
			if (available === null) {
				deps.io.log(
					`warning: could not read the free space on the volume holding ${binDir}; staging ${required} bytes without the space check.`,
				);
			} else if (available < required) {
				return err(insufficientSpaceMessage(binDir, required, available, deps.platform));
			}

			staging = slots;
			await stage(deps, slots, binaries);
			return resolved;
		} finally {
			if (scratchDir !== null) rmSync(scratchDir, { recursive: true, force: true });
		}
	} catch (error) {
		if (staging !== null) removeStaged(staging);
		return err(
			`preparing the new binaries failed: ${errorMessage(error)}\nThe installed binaries and the running service are unchanged.`,
		);
	}
}

/**
 * #776: a legacy PATH copy can shadow the installed service binary. Warn if
 * it is older; only the service's own binary directory is updated.
 */
async function warnStalePathBinary(deps: ServiceUpgradeDeps, paths: ServicePaths): Promise<void> {
	try {
		const onPath = deps.findPathBinary();
		if (onPath === null) return;
		const same =
			deps.platform === "win32"
				? sameWin32Path(onPath, paths.execPath)
				: resolve(onPath) === resolve(paths.execPath);
		if (same) return;
		const installed = await deps.binaryVersion(paths.execPath);
		const pathVersion = await deps.binaryVersion(onPath);
		const older = binaryDowngrade(installed, pathVersion);
		if (older === null) return;
		deps.io.error(
			`warning: the bound on PATH (${onPath}) is ${describeBinaryVersion(pathVersion)}, older than the service's ${describeBinaryVersion(installed)} (${older}). \`bound service install\` run from that shell refuses to downgrade the service; update the PATH copy with the install script or \`just install\`.`,
		);
	} catch {
		// Advisory only: the upgrade itself succeeded.
	}
}

/** Null when the restarted daemon is up and stable; otherwise what went wrong. */
async function restartAndVerify(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	timeoutMs: number,
	before: SupervisorState,
	forward: { reexecRequested: boolean },
): Promise<string | null> {
	let newCommit: string | null = null;
	try {
		newCommit = await deps.buildCommit(paths.execPath);
	} catch {
		// Unknown commit: fall back to the daemon restart.
	}
	const plan = planSupervisorRestart(before, newCommit);
	if (plan.mode === "reexec") {
		deps.io.log(
			`The supervisor runs ${before.commit}, the new build is ${newCommit}; asking it to drain the daemon and re-exec.`,
		);
		forward.reexecRequested = true;
		const reexeced = await reexecAndWait(deps, paths, timeoutMs, before, newCommit);
		if (!reexeced.ok) return reexeced.error;
		deps.io.log(
			`Supervisor pid ${reexeced.value.supervisorPid} re-executed on ${reexeced.value.commit}.`,
		);
	} else {
		if (plan.staleSupervisor) {
			deps.io.log(
				`warning: the supervisor (pid ${before.supervisorPid}) runs ${before.commit} and cannot re-exec itself; the daemon restarts onto ${newCommit}, but supervisor changes apply at the next service-manager restart (\`bound service stop\` then \`bound service start\`).`,
			);
		}
		const code = await deps.restart(paths, timeoutMs);
		if (code !== 0) return `restart exited ${code}`;
	}
	const stable = await verifyStable(deps, paths, before.childPid ?? -1);
	if (!stable.ok) return stable.error;
	deps.io.log(`Daemon pid ${stable.value} stayed up for ${deps.stabilityMs}ms.`);
	const ready = await waitForHttpReady(deps, paths, stable.value);
	if (!ready.ok) return ready.error;
	deps.io.log(`Daemon pid ${stable.value} answers ${ready.value}.`);
	return null;
}

/**
 * Writes the re-exec request, then waits up to `timeoutMs` for supervisor.json
 * to come from a new supervisor image (a different `startedAt`) running a new
 * daemon on `expectedCommit` (any commit when null). execve keeps the pid, but
 * the check accepts whatever live supervisor pid the new state names.
 */
async function reexecAndWait(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	timeoutMs: number,
	before: SupervisorState,
	expectedCommit: string | null,
): Promise<Result<SupervisorState, string>> {
	try {
		deps.requestReexec(paths);
	} catch (error) {
		return err(`requesting the supervisor re-exec failed: ${errorMessage(error)}`);
	}
	const deadline = deps.now() + timeoutMs;
	for (;;) {
		const state = readSupervisorState(paths.stateFile);
		if (state) {
			const kind = state.lastEvent.kind;
			if (kind === "crash" || kind === "stop" || kind === "restart-storm") {
				return err(`supervisor reported "${kind}" instead of a re-exec`);
			}
			const fresh = state.startedAt !== before.startedAt;
			if (fresh && expectedCommit !== null && state.commit !== expectedCommit) {
				return err(
					`the supervisor re-executed on ${state.commit}, expected ${expectedCommit}; see service.log`,
				);
			}
			if (
				fresh &&
				state.childPid !== null &&
				state.childPid !== before.childPid &&
				isAlive(deps.kill, state.supervisorPid)
			) {
				return ok(state);
			}
			if (!fresh && state.restartCount > before.restartCount && state.childPid !== null) {
				return err(
					"the supervisor could not re-exec and respawned the daemon under its old image; see service.log",
				);
			}
		}
		if (deps.now() >= deadline) {
			return err(`the supervisor did not re-exec within ${timeoutMs}ms`);
		}
		await deps.sleep(deps.pollIntervalMs);
	}
}

/**
 * The live supervisor state when the supervisor has re-exec'd since `before`
 * (a different `startedAt`), whatever commit it landed on; otherwise null.
 */
function reexecedSupervisor(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	before: SupervisorState,
): SupervisorState | null {
	const state = readSupervisorState(paths.stateFile);
	if (!state || state.startedAt === before.startedAt) return null;
	return isAlive(deps.kill, state.supervisorPid) ? state : null;
}

/**
 * Null while `bound supervise` is alive and still running a daemon; otherwise
 * why nothing will respawn one (no state, supervisor exited, or it recorded
 * `stop` / `restart-storm`).
 */
function supervisorDown(deps: ServiceUpgradeDeps, paths: ServicePaths): string | null {
	const state = readSupervisorState(paths.stateFile);
	if (!state) return `${paths.stateFile} is missing`;
	if (!isAlive(deps.kill, state.supervisorPid)) {
		return `the supervisor (pid ${state.supervisorPid}) is not running`;
	}
	const kind = state.lastEvent.kind;
	if (kind === "stop" || kind === "restart-storm") return `the supervisor reported "${kind}"`;
	return null;
}

/**
 * Rollback recovery (#617): starts the service through the platform service
 * manager, then waits up to `timeoutMs` for supervisor.json to show a live
 * supervisor running a live daemon. Resolves with that daemon's pid.
 */
async function startAndVerifyRecovery(
	deps: ServiceUpgradeDeps,
	paths: ServicePaths,
	timeoutMs: number,
): Promise<Result<number, string>> {
	let started: Result<void, string>;
	try {
		started = await deps.startService(paths);
	} catch (error) {
		started = err(errorMessage(error));
	}
	if (!started.ok) return err(`starting the service failed: ${started.error}`);
	const deadline = deps.now() + timeoutMs;
	for (;;) {
		const state = readSupervisorState(paths.stateFile);
		const kind = state?.lastEvent.kind;
		if (
			state &&
			(kind === "start" || kind === "restart") &&
			isAlive(deps.kill, state.supervisorPid) &&
			isAlive(deps.kill, state.childPid)
		) {
			return ok(state.childPid);
		}
		if (deps.now() >= deadline) {
			return err(
				`the service manager started the service, but no supervised daemon came up within ${timeoutMs}ms (last: ${kind ?? "no state"})`,
			);
		}
		await deps.sleep(deps.pollIntervalMs);
	}
}

// Confirm the boundless binary a daemon-upgrade re-exec will run is the
// upgraded build (#814). `daemon:version_changed` can arrive before the rollout
// has replaced the binary on disk; re-exec'ing then lands on the old build. The
// TUI (#344) and the headless workspace worker (#807) share this probe.

/** The daemon build from `session:welcome`. */
export interface DaemonBuild {
	version: string;
	commit_hash: string;
}

/** The build in a `session:welcome`-shaped payload, or null when it is incomplete. */
export function toDaemonBuild(build: Partial<DaemonBuild> | null | undefined): DaemonBuild | null {
	return typeof build?.version === "string" && typeof build.commit_hash === "string"
		? { version: build.version, commit_hash: build.commit_hash }
		: null;
}

/** Version and commit a binary reports from `--version`. */
export interface ProbedBuild {
	version: string;
	commitHash: string;
}

export type InstalledBuildStatus = "ready" | "stale" | "cancelled";

/** Waits until the binary the re-exec will run reports `build` (or gives up). */
export type InstalledBuildCheck = (
	build: DaemonBuild,
	signal: AbortSignal,
) => Promise<InstalledBuildStatus>;
/** Default bounded window for the installed binary to catch up with the daemon. */
const INSTALLED_BUILD_WINDOW_MS = 3 * 60 * 1000;
const INITIAL_DELAY_MS = 1000;
const MAX_DELAY_MS = 10_000;
const PROBE_TIMEOUT_MS = 10_000;

/** Whether `main` is a `bun build --compile` entry (`/$bunfs/...` or `B:\~BUN\...`). */
export function isCompiledMain(main: string): boolean {
	return main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
}

/** Parse `formatVersionLine` output: `<binary> <version> (<commit>, built <time>)`. */
export function parseVersionLine(text: string): ProbedBuild | null {
	const match = /^\S+ (\S+) \(([^,\s)]+),/.exec(text.trim());
	if (!match) return null;
	return { version: match[1] as string, commitHash: match[2] as string };
}

function commitsMatch(a: string, b: string): boolean {
	if (a.length === 0 || b.length === 0 || a === "dev" || b === "dev") return false;
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	return x.startsWith(y) || y.startsWith(x);
}

/**
 * Whether a probed binary is the daemon's build. Release builds must match on
 * version and commit (short and full SHAs of one commit match); when either
 * side is a dev build the version carries no information, so only the commit
 * counts. An unknown (`dev`) commit never matches.
 */
export function buildMatches(probed: ProbedBuild, target: DaemonBuild): boolean {
	if (!commitsMatch(probed.commitHash, target.commit_hash)) return false;
	if (probed.version === "dev" || target.version === "dev") return true;
	return probed.version === target.version;
}

/** Run `<path> --version` and parse it; null when it fails or prints something else. */
async function probeBinaryVersion(path: string): Promise<ProbedBuild | null> {
	try {
		const proc = Bun.spawn([path, "--version"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: PROBE_TIMEOUT_MS,
		});
		const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return code === 0 ? parseVersionLine(text) : null;
	} catch {
		return null;
	}
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});
}

export interface WaitForInstalledBuildOptions {
	target: DaemonBuild;
	probe: () => Promise<ProbedBuild | null>;
	signal?: AbortSignal;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	initialDelayMs?: number;
	maxDelayMs?: number;
	windowMs?: number;
}

/**
 * Probe until the installed binary reports `target`, backing off from
 * `initialDelayMs` (doubling, capped at `maxDelayMs`). Resolves `"stale"` once
 * `windowMs` has passed without a match, `"cancelled"` when `signal` aborts.
 * A probe that throws or prints no version counts as not yet installed (the
 * binary may be mid-swap).
 */
export async function waitForInstalledBuild(
	opts: WaitForInstalledBuildOptions,
): Promise<InstalledBuildStatus> {
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => abortableSleep(ms, opts.signal));
	const maxDelay = opts.maxDelayMs ?? MAX_DELAY_MS;
	const windowMs = opts.windowMs ?? INSTALLED_BUILD_WINDOW_MS;
	let delay = opts.initialDelayMs ?? INITIAL_DELAY_MS;
	const start = now();
	for (;;) {
		if (opts.signal?.aborted) return "cancelled";
		let probed: ProbedBuild | null = null;
		try {
			probed = await opts.probe();
		} catch {
			probed = null;
		}
		if (opts.signal?.aborted) return "cancelled";
		if (probed && buildMatches(probed, opts.target)) return "ready";
		const remaining = windowMs - (now() - start);
		if (remaining <= 0) return "stale";
		await sleep(Math.min(delay, remaining));
		delay = Math.min(delay * 2, maxDelay);
	}
}

export interface InstalledBuildCheckOptions extends Omit<
	WaitForInstalledBuildOptions,
	"target" | "probe" | "signal"
> {
	/** The executable the re-exec runs (default `process.execPath`). */
	execPath?: string;
	/** The entry module (default `Bun.main`); a source entry skips the probe. */
	main?: string;
	probe?: (path: string) => Promise<ProbedBuild | null>;
}

/**
 * The check both re-exec paths use. A compiled boundless probes the binary it
 * will exec; a source run (`bun boundless.tsx`) re-execs the same sources and
 * has nothing on disk to wait for, so it is ready at once.
 */
export function createInstalledBuildCheck(
	opts: InstalledBuildCheckOptions = {},
): InstalledBuildCheck {
	const execPath = opts.execPath ?? process.execPath;
	const main = opts.main ?? Bun.main;
	const probe = opts.probe ?? probeBinaryVersion;
	return async (build, signal) => {
		if (!isCompiledMain(main)) return "ready";
		return waitForInstalledBuild({
			...opts,
			target: build,
			probe: () => probe(execPath),
			signal,
		});
	};
}

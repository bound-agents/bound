import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

/** Result of one git invocation. Injectable so tests can observe calls. */
interface GitRunResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

export type GitRunner = (args: string[], cwd: string) => Promise<GitRunResult>;

/** Repository-location variables that would override `git -C` discovery. */
const GIT_LOCATION_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
];

async function runGit(args: string[], cwd: string): Promise<GitRunResult> {
	const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of GIT_LOCATION_ENV) delete env[key];
	const proc = Bun.spawn(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env });
	const [stdout, stderr, exitCode] = await Promise.all([
		Bun.readableStreamToText(proc.stdout),
		Bun.readableStreamToText(proc.stderr),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

export interface WorktreeManagerLogger {
	info(event: string, data?: Record<string, unknown>): void;
	warn(event: string, data?: Record<string, unknown>): void;
}

export interface WorkspaceWorktreeManagerOptions {
	/** Main checkout every per-thread worktree is linked from. */
	repoPath: string;
	/** Directory holding the per-thread worktrees. Defaults to `<repo>/.worktrees`. */
	baseDir?: string;
	/** A worktree untouched this long is removed by {@link WorkspaceWorktreeManager.sweepIdle}. */
	idleTtlMs: number;
	logger?: WorktreeManagerLogger;
	git?: GitRunner;
	now?: () => number;
}

interface TrackedWorktree {
	path: string;
	lastUsedAt: number;
	busy: number;
}

/** Directory-safe form of a thread id (UUIDs pass through unchanged). */
export function worktreeDirName(threadId: string): string {
	return `ws-${threadId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

/**
 * Owns the isolated linked worktree each thread bound to a headless workspace
 * runs in (#342). A worktree is created lazily on the thread's first tool call
 * (`git worktree add --detach <base>/ws-<threadId> HEAD`), so two concurrent
 * threads never see each other's uncommitted changes.
 *
 * Git mutations on the shared repository are serialized: concurrent
 * `git worktree add` invocations race on `.git/worktrees` lock files.
 * Removal happens when the thread is unbound or deleted ({@link release},
 * forced) or after `idleTtlMs` without a call ({@link sweepIdle}, which uses a
 * non-forced remove so a worktree with uncommitted work survives the sweep).
 * Shutdown leaves worktrees on disk; a restarted worker reuses them.
 */
export class WorkspaceWorktreeManager {
	readonly repoPath: string;
	readonly baseDir: string;
	private readonly idleTtlMs: number;
	private readonly logger?: WorktreeManagerLogger;
	private readonly git: GitRunner;
	private readonly now: () => number;
	private readonly tracked = new Map<string, TrackedWorktree>();
	private readonly pending = new Map<string, Promise<string>>();
	private gitQueue: Promise<unknown> = Promise.resolve();

	constructor(opts: WorkspaceWorktreeManagerOptions) {
		this.repoPath = resolve(opts.repoPath);
		this.baseDir = resolve(opts.baseDir ?? join(this.repoPath, ".worktrees"));
		this.idleTtlMs = opts.idleTtlMs;
		this.logger = opts.logger;
		this.git = opts.git ?? runGit;
		this.now = opts.now ?? Date.now;
	}

	/** Path the thread's worktree lives at (whether or not it exists yet). */
	pathFor(threadId: string): string {
		return join(this.baseDir, worktreeDirName(threadId));
	}

	/** Threads with a tracked worktree. */
	threads(): string[] {
		return [...this.tracked.keys()];
	}

	/**
	 * Return the thread's worktree path, creating it on first use. Concurrent
	 * calls for one thread share a single creation.
	 */
	async ensure(threadId: string): Promise<string> {
		const known = this.tracked.get(threadId);
		if (known) {
			known.lastUsedAt = this.now();
			return known.path;
		}
		const inFlight = this.pending.get(threadId);
		if (inFlight) return inFlight;
		const creation = this.create(threadId).finally(() => this.pending.delete(threadId));
		this.pending.set(threadId, creation);
		return creation;
	}

	/**
	 * Hold the worktree against idle removal for the duration of a tool call.
	 * Returns the release function.
	 */
	acquire(threadId: string): () => void {
		const entry = this.tracked.get(threadId);
		if (!entry) return () => {};
		entry.busy++;
		entry.lastUsedAt = this.now();
		let done = false;
		return () => {
			if (done) return;
			done = true;
			entry.busy--;
			entry.lastUsedAt = this.now();
		};
	}

	/** Force-remove the thread's worktree (thread unbound or deleted). */
	async release(threadId: string): Promise<boolean> {
		await this.pending.get(threadId)?.catch(() => undefined);
		const entry = this.tracked.get(threadId);
		const path = entry?.path ?? this.pathFor(threadId);
		if (!entry && !existsSync(path)) return false;
		this.tracked.delete(threadId);
		return this.remove(threadId, path, true);
	}

	/**
	 * Remove worktrees idle past the TTL and not serving a call. A worktree
	 * with uncommitted changes refuses the non-forced remove; it stays tracked
	 * and is retried after another full TTL.
	 */
	async sweepIdle(): Promise<string[]> {
		const now = this.now();
		const removed: string[] = [];
		for (const [threadId, entry] of [...this.tracked]) {
			if (entry.busy > 0 || now - entry.lastUsedAt < this.idleTtlMs) continue;
			if (await this.remove(threadId, entry.path, false)) {
				this.tracked.delete(threadId);
				removed.push(threadId);
			} else {
				entry.lastUsedAt = now;
			}
		}
		return removed;
	}

	private serialize<T>(step: () => Promise<T>): Promise<T> {
		const next = this.gitQueue.then(step, step);
		this.gitQueue = next.catch(() => undefined);
		return next;
	}

	private async create(threadId: string): Promise<string> {
		const path = this.pathFor(threadId);
		await this.serialize(async () => {
			if (existsSync(join(path, ".git"))) {
				this.logger?.info("workspace_worktree_reused", { threadId, path });
				return;
			}
			mkdirSync(this.baseDir, { recursive: true });
			const result = await this.git(["worktree", "add", "--detach", path, "HEAD"], this.repoPath);
			if (result.exitCode !== 0) {
				throw new Error(
					`git worktree add failed for thread ${threadId}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
				);
			}
			this.logger?.info("workspace_worktree_created", { threadId, path });
		});
		this.tracked.set(threadId, { path, lastUsedAt: this.now(), busy: 0 });
		return path;
	}

	private remove(threadId: string, path: string, force: boolean): Promise<boolean> {
		return this.serialize(async () => {
			const args = force ? ["worktree", "remove", "--force", path] : ["worktree", "remove", path];
			const result = await this.git(args, this.repoPath);
			if (result.exitCode !== 0) {
				this.logger?.warn("workspace_worktree_remove_failed", {
					threadId,
					path,
					force,
					error: result.stderr.trim(),
				});
				return false;
			}
			this.logger?.info("workspace_worktree_removed", { threadId, path, force });
			return true;
		});
	}
}

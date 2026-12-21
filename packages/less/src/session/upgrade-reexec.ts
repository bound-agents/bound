// Re-exec boundless after its daemon was upgraded (#344). A daemon upgrade can
// change tool schemas, so a client that reconnects to a different build
// restarts itself, the way the upgraded binary on disk now runs, keeping its
// thread attachment. The restart waits until no turn is active and, when an
// installed-build check is wired (#814), until the binary it will exec reports
// the daemon's new build.

import { type DaemonBuild, type InstalledBuildCheck, isCompiledMain } from "./installed-build";

export interface UpgradeReexecGateOptions {
	/** Resolves once the binary the re-exec runs reports the daemon's build (#814). */
	awaitInstalledBuild?: InstalledBuildCheck;
	/** The installed binary never caught up within the check's window; no re-exec happens. */
	onStale?: (build: DaemonBuild) => void;
}

/** Tracks a pending daemon upgrade and fires once no turn is active and the new build is installed. */
export class UpgradeReexecGate {
	private pending = false;
	private turnActive = false;
	private fired = false;
	/** True when no check is wired, or the check confirmed the installed binary. */
	private installed = false;
	private checking: { key: string; controller: AbortController } | null = null;

	constructor(
		private readonly onReexec: () => void,
		private readonly options: UpgradeReexecGateOptions = {},
	) {}

	/**
	 * The daemon reported a different build than the one this session started
	 * against. With an installed-build check, `build` is what the binary on disk
	 * must report before the gate fires; without one (or without `build`) the
	 * gate only waits for the turn.
	 */
	noteDaemonUpgraded(build?: DaemonBuild | null): void {
		if (this.fired) return;
		const check = this.options.awaitInstalledBuild;
		if (!check || !build) {
			this.pending = true;
			this.installed = true;
			this.maybeFire();
			return;
		}
		const key = `${build.version}\u0000${build.commit_hash}`;
		if (this.pending && (this.checking?.key === key || this.installed)) return;
		this.checking?.controller.abort();
		this.pending = true;
		this.installed = false;
		const controller = new AbortController();
		const current = { key, controller };
		this.checking = current;
		void check(build, controller.signal)
			.catch(() => "stale" as const)
			.then((status) => {
				if (this.checking !== current || controller.signal.aborted) return;
				this.checking = null;
				if (status === "ready") {
					this.installed = true;
					this.maybeFire();
				} else if (status === "stale") {
					this.pending = false;
					this.options.onStale?.(build);
				}
			});
	}

	setTurnActive(active: boolean): void {
		this.turnActive = active;
		this.maybeFire();
	}

	get isPending(): boolean {
		return this.pending && !this.fired;
	}

	/** Cancel a running installed-build check; the gate never fires afterwards. */
	dispose(): void {
		this.checking?.controller.abort();
		this.checking = null;
		this.fired = true;
	}

	private maybeFire(): void {
		if (!this.pending || !this.installed || this.turnActive || this.fired) return;
		this.fired = true;
		this.onReexec();
	}
}

/**
 * The thread a TUI session is on, and the one to restart onto (#438). `/clear`
 * and thread switches move the session (and its lock) off the launch thread,
 * so the re-exec and the exit-time lock release must follow the active thread.
 * `null` is a draft session (#541): no thread materialized yet, no lock held,
 * and a restart relaunches without `--attach`.
 */
export class ReexecSession {
	private active: string | null;
	private requested = false;
	private target: string | null = null;

	constructor(initialThreadId: string | null) {
		this.active = initialThreadId;
	}

	get activeThreadId(): string | null {
		return this.active;
	}

	setActiveThread(threadId: string | null): void {
		this.active = threadId;
	}

	/** Mark a restart onto `threadId` (null: a draft session), the thread the TUI is viewing now. */
	requestReexec(threadId: string | null): void {
		this.active = threadId;
		this.target = threadId;
		this.requested = true;
	}

	/** Whether a restart was requested. */
	get reexecRequested(): boolean {
		return this.requested;
	}

	/**
	 * The thread to re-exec with `--attach`, or null when no restart was
	 * requested or the restart is from a draft session (see {@link reexecRequested}).
	 */
	get reexecThreadId(): string | null {
		return this.target;
	}
}

/**
 * The argv to re-exec this boundless with: the same flags, with `--attach`
 * pointing at `threadId` (replacing any earlier `--attach`), or no `--attach`
 * at all for a draft session (`threadId === null`, #541). In source mode
 * (`bun boundless.tsx`) the entry script is kept in front of the flags.
 * The retired `--fullscreen` flag is dropped: sessions started before
 * fullscreen became the only mode still carry it, and the upgraded binary
 * rejects it as an unknown flag.
 */
export function buildReexecArgv(
	execPath: string,
	main: string,
	args: readonly string[],
	threadId: string | null,
): string[] {
	const kept: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--attach") {
			i++;
			continue;
		}
		if (arg.startsWith("--attach=")) continue;
		if (arg === "--fullscreen") continue;
		kept.push(arg);
	}
	const compiled = isCompiledMain(main);
	const attach = threadId === null ? [] : ["--attach", threadId];
	return [execPath, ...(compiled ? [] : [main]), ...kept, ...attach];
}

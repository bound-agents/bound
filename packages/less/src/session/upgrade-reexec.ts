// Re-exec boundless after its daemon was upgraded (#344). A daemon upgrade can
// change tool schemas, so a client that reconnects to a different build
// restarts itself, the way the upgraded binary on disk now runs, keeping its
// thread attachment. The restart waits until no turn is active.

/** Tracks a pending daemon upgrade and fires once no turn is active. */
export class UpgradeReexecGate {
	private pending = false;
	private turnActive = false;
	private fired = false;

	constructor(private readonly onReexec: () => void) {}

	/** The daemon reported a different build than the one this session started against. */
	noteDaemonUpgraded(): void {
		this.pending = true;
		this.maybeFire();
	}

	setTurnActive(active: boolean): void {
		this.turnActive = active;
		this.maybeFire();
	}

	get isPending(): boolean {
		return this.pending && !this.fired;
	}

	private maybeFire(): void {
		if (!this.pending || this.turnActive || this.fired) return;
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
	const compiled = main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
	const attach = threadId === null ? [] : ["--attach", threadId];
	return [execPath, ...(compiled ? [] : [main]), ...kept, ...attach];
}

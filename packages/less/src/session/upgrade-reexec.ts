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
 * The argv to re-exec this boundless with: the same flags, with `--attach`
 * pointing at `threadId` (replacing any earlier `--attach`). In source mode
 * (`bun boundless.tsx`) the entry script is kept in front of the flags.
 */
export function buildReexecArgv(
	execPath: string,
	main: string,
	args: readonly string[],
	threadId: string,
): string[] {
	const kept: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (arg === "--attach") {
			i++;
			continue;
		}
		if (arg.startsWith("--attach=")) continue;
		kept.push(arg);
	}
	const compiled = main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(main);
	return [execPath, ...(compiled ? [] : [main]), ...kept, "--attach", threadId];
}

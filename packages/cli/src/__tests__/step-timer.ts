/**
 * Records how long each step of a test takes, and prints the times only when the test
 * was slow or did not finish (#1017).
 *
 * Call `report()` from `afterEach`: Bun runs it after a timeout too, but it does not run a
 * timed-out test's own `finally`. A step that blocks the thread for good prints nothing,
 * because then Bun cannot end the test either.
 */
export class StepTimer {
	private readonly steps: Array<{ name: string; at: number }> = [];
	private endedAt: number | undefined;

	constructor(
		private readonly label: string,
		private readonly slowMs: number,
		private readonly now: () => number = () => performance.now(),
		private readonly print: (text: string) => void = (text) => console.error(text),
	) {}

	/** Start a step, which ends the one before it. */
	step(name: string): void {
		this.steps.push({ name, at: this.now() });
	}

	/** The test reached its end. */
	finish(): void {
		this.endedAt = this.now();
	}

	report(): void {
		const first = this.steps[0];
		if (!first) return;
		const end = this.endedAt ?? this.now();
		if (this.endedAt !== undefined && end - first.at < this.slowMs) return;
		const lines = this.steps.map(({ name, at }, i) => {
			const next = this.steps[i + 1];
			const open = !next && this.endedAt === undefined ? " (did not finish)" : "";
			return `  ${name}: ${Math.round((next?.at ?? end) - at)} ms${open}`;
		});
		this.print(`[${this.label}] ${Math.round(end - first.at)} ms in total\n${lines.join("\n")}`);
	}
}

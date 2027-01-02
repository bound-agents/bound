/**
 * Usage of an external turn (2026-12-29-antigravity-external-turns.md R-ET147, R-ET148).
 *
 * The turn's usage is the sum of the usage in the final response to each of
 * its prompts; `usage_update` notifications never reach here (the ACP client
 * drops them, R-ET147). Counts follow Bound's convention: `input` is the
 * uncached input. ACP's `inputTokens` already excludes `cachedReadTokens`
 * (agy 1.6.5: `totalTokens` = `inputTokens` + `outputTokens` + `cachedReadTokens`,
 * and `outputTokens` includes `thoughtTokens`), so it is taken as is. The
 * total is `estimated` when a prompt was cancelled, failed, did not resolve,
 * or resolved without usage (R-ET148).
 */

/** The final usage of one prompt, as ACP's `PromptResponse.usage` reports it. */
export interface AgyPromptUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens?: number;
	thoughtTokens?: number | null;
	cachedReadTokens?: number | null;
	cachedWriteTokens?: number | null;
}

export interface AgyTurnUsage {
	/** Uncached input tokens. */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	estimated: boolean;
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export class AgyTurnUsageAccumulator {
	private nextId = 0;
	private readonly open = new Set<number>();
	private input = 0;
	private output = 0;
	private cacheRead = 0;
	private cacheWrite = 0;
	private estimated = false;

	/** A prompt was sent; returns its handle. */
	promptSent(): number {
		const id = this.nextId++;
		this.open.add(id);
		return id;
	}

	/** A prompt's final response. A repeat or an unknown handle adds nothing. */
	promptResolved(id: number, response: { stopReason: string; usage: AgyPromptUsage | null }): void {
		if (!this.open.delete(id)) return;
		if (response.stopReason === "cancelled") this.estimated = true;
		const usage = response.usage;
		if (!usage) {
			this.estimated = true;
			return;
		}
		const cacheRead = count(usage.cachedReadTokens);
		this.input += count(usage.inputTokens);
		this.output += count(usage.outputTokens);
		this.cacheRead += cacheRead;
		this.cacheWrite += count(usage.cachedWriteTokens);
	}

	/** A prompt ended without a response (the harness exited or was killed). */
	promptFailed(id: number): void {
		if (this.open.delete(id)) this.estimated = true;
	}

	total(): AgyTurnUsage {
		return {
			input: this.input,
			output: this.output,
			cacheRead: this.cacheRead,
			cacheWrite: this.cacheWrite,
			estimated: this.estimated || this.open.size > 0,
		};
	}
}

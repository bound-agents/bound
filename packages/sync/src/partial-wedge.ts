/**
 * Partial-wedge detection for the spoke's hub session (#377).
 *
 * A partially wedged session keeps delivering CONSISTENCY_RESPONSE,
 * ROW_PULL_RESPONSE, and CHANGELOG_ACK frames while hub→spoke CHANGELOG_PUSH
 * has stopped. Receive liveness stays green because inbound traffic never goes
 * idle. The signature is that consistency passes keep finding remote drift
 * (rows the hub holds newer or exclusively, including `hosts` heartbeats) while
 * `sync_state.last_received` for the hub never moves: the changelog stream
 * would have delivered that drift if it were flowing.
 *
 * The detector is a pure state machine over completed consistency passes. The
 * owner seeds a per-connection baseline with the changelog cursor read when the
 * socket opens (`reset(cursor)`), so the FIRST qualifying pass on a connection
 * can already count: `threshold` qualifying passes trigger on the
 * `threshold`-th pass. A qualifying pass sees remote drift with the cursor
 * still equal to the previous observation (the open-time baseline for the
 * first). Cursor movement is real changelog progress: it resets the count and
 * re-bases. A drift-free pass also resets. Without a seeded baseline (cursor
 * unreadable at open) the first observation only sets the baseline. Reaching
 * the threshold returns `reconnect` and resets, so one wedge produces one
 * reconnect request.
 */

export const DEFAULT_PARTIAL_WEDGE_THRESHOLD = 3;

export interface PartialWedgeObservation {
	/** The pass found rows to pull from the hub (remote-only or remote-newer). */
	remoteDrift: boolean;
	/** `sync_state.last_received` for the hub after the pass; null when absent. */
	changelogCursor: string | null;
}

export type PartialWedgeVerdict =
	| { action: "none"; stalledObservations: number }
	| { action: "reconnect"; stalledObservations: number; changelogCursor: string | null };

export class PartialWedgeDetector {
	private baseline: { cursor: string | null } | null = null;
	private stalled = 0;

	constructor(readonly threshold: number = DEFAULT_PARTIAL_WEDGE_THRESHOLD) {
		if (!Number.isInteger(threshold) || threshold < 1) {
			throw new RangeError(`partial-wedge threshold must be a positive integer, got ${threshold}`);
		}
	}

	get stalledObservations(): number {
		return this.stalled;
	}

	observe(observation: PartialWedgeObservation): PartialWedgeVerdict {
		const previous = this.baseline;
		this.baseline = { cursor: observation.changelogCursor };
		const progressed = previous === null || previous.cursor !== observation.changelogCursor;
		if (!observation.remoteDrift || progressed) {
			this.stalled = 0;
			return { action: "none", stalledObservations: 0 };
		}
		this.stalled += 1;
		if (this.stalled < this.threshold) {
			return { action: "none", stalledObservations: this.stalled };
		}
		const stalledObservations = this.stalled;
		this.reset();
		return {
			action: "reconnect",
			stalledObservations,
			changelogCursor: observation.changelogCursor,
		};
	}

	/**
	 * Start a new count. With a cursor (including `null` for "no sync_state row
	 * yet"), that value becomes the baseline the next observation compares to,
	 * so the next pass can count. With no argument the baseline is unknown and
	 * the next observation only re-establishes it.
	 */
	reset(...baseline: [] | [cursor: string | null]): void {
		this.baseline = baseline.length === 0 ? null : { cursor: baseline[0] };
		this.stalled = 0;
	}
}

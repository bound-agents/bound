/**
 * Typed markers for aux failures that no effect in a Yard run can recover
 * from. The aux tool sets one on its result metadata:
 * - AUX_DISPATCH_REJECTED_KEY when the aux runner refuses an errand because
 *   the parent's client session cannot be bound (#316);
 * - AUX_LOOP_ABORTED_KEY when the errand's loop ended `aborted` because the
 *   parent loop was cancelled (brake line pulled).
 * A nested yard carries the marker upward so the parent run ends too. Yard
 * matches on this metadata, never on the content text.
 */
export const AUX_DISPATCH_REJECTED_KEY = "aux_dispatch_rejected";
export const AUX_LOOP_ABORTED_KEY = "aux_loop_aborted";
export const AUX_DISPATCH_REASON_KEY = "aux_dispatch_reason";

/** The metadata key that marked a fatal aux result. */
export type AuxFatalKey = typeof AUX_DISPATCH_REJECTED_KEY | typeof AUX_LOOP_ABORTED_KEY;

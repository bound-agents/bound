/**
 * Ink render options shared by every boundless screen (#693).
 *
 * The live region repaints on the shared frame clock (~15.6 Hz) while a tool,
 * aux, or streaming-input card runs, and between ticks only the card's
 * spinner/elapsed row changes. Ink's default log-update erases and rewrites
 * every row of the previous frame on each repaint; incremental rendering
 * rewrites only the rows whose text changed, so a tick costs one row of
 * output instead of the whole viewport.
 */
export const BOUNDLESS_INK_RENDER_OPTIONS = {
	exitOnCtrlC: false,
	incrementalRendering: true,
} as const;

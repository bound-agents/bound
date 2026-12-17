/**
 * Ink render options shared by every boundless screen (#693, #761).
 *
 * While a tool, aux, or streaming-input card runs, between ticks only the
 * card's spinner/elapsed row changes. Ink's default log-update erases and
 * rewrites every row of the previous frame on each repaint; incremental
 * rendering rewrites only the rows whose text changed, so a tick costs one
 * row of output instead of the whole viewport.
 *
 * Each repaint still rebuilds the full frame before that diff, so `maxFps`
 * caps repaints at the 64 ms flush clock's rate (Ink's default is 30).
 */
export const BOUNDLESS_INK_RENDER_OPTIONS = {
	exitOnCtrlC: false,
	incrementalRendering: true,
	maxFps: 15,
} as const;

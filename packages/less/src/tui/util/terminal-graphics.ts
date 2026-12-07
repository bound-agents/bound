/**
 * Terminal graphics protocol support — progressive enhancement over the
 * half-block fallback.
 *
 * Two protocols cover the terminals worth targeting:
 *   - kitty graphics protocol (kitty, Ghostty, Konsole)
 *   - iTerm2 inline images (iTerm2, WezTerm)
 * Everything else degrades to half-block art (util/half-blocks.ts), which
 * needs nothing but truecolor. The escapes themselves are written out of band
 * by the viewport (see fullscreen-images.ts): a graphics escape paints N rows
 * behind what Ink measures as a short string, so it never enters a rendered
 * line.
 *
 * Detection is env-var based (synchronous, no terminal round-trip that could
 * hang the input loop). It can be forced or disabled with BOUND_TERM_GRAPHICS
 * = kitty | iterm2 | none | auto.
 */

export type GraphicsProtocol = "kitty" | "iterm2";

/**
 * Decide which graphics protocol (if any) the current terminal speaks.
 * `env` is injectable for tests. Returns null when nothing is detected or
 * the user disabled it — callers then fall back to half-blocks.
 */
export function detectGraphicsProtocol(
	env: Record<string, string | undefined> = process.env,
): GraphicsProtocol | null {
	const override = env.BOUND_TERM_GRAPHICS?.toLowerCase();
	if (override === "kitty") return "kitty";
	if (override === "iterm2" || override === "iterm") return "iterm2";
	if (override === "none" || override === "off") return null;
	// override "auto" (or unset) falls through to sniffing.

	// kitty-protocol terminals. KITTY_WINDOW_ID is set inside kitty; Ghostty
	// and Konsole implement the same protocol.
	if (env.TERM === "xterm-kitty" || env.KITTY_WINDOW_ID) return "kitty";
	if (env.TERM_PROGRAM === "ghostty" || env.GHOSTTY_RESOURCES_DIR) return "kitty";
	if (env.KONSOLE_VERSION) return "kitty";

	// iTerm2 (3.5+) and LC_TERMINAL=iTerm2 sessions use iTerm2's OWN inline-image
	// escape (ESC]1337 … OSC). We do NOT route iTerm2 through kitty: whatever the
	// exact cause — Ink measures text width via string-width→strip-ansi, and
	// strip-ansi's regex recognizes CSI and OSC but NOT APC (ESC _ … ESC\), so a
	// kitty payload can measure at full width and get line-wrapped/shattered; and
	// iTerm2's kitty support through this render path proved unreliable in the
	// field — the observed result was the raw base64 leaking as text instead of
	// rasterizing (the 1b4c6140 regression). iTerm2's OSC escape strips to zero
	// width, so Ink never touches it and it reaches the terminal intact. The cost
	// is iTerm2's OSC advances the cursor irreversibly (no net-zero mode), so a
	// continuous card border down the image's left edge is out of reach there —
	// but the image renders, which beats a clean border over leaked base64.
	if (env.TERM_PROGRAM === "iTerm.app" || env.LC_TERMINAL === "iTerm2") return "iterm2";

	// WezTerm speaks both; the iTerm2 protocol is a single escape (no
	// chunking), so it's the simpler, more reliable choice there.
	if (env.TERM_PROGRAM === "WezTerm" || env.WEZTERM_EXECUTABLE) return "iterm2";

	return null;
}

export interface CellBox {
	/** Width in terminal columns (cells). */
	cols: number;
	/** Height in terminal rows (cells). */
	rows: number;
}

/**
 * Fit an image of `imgW`×`imgH` pixels into a `maxCols`×`maxRows` cell box,
 * preserving the image's aspect ratio and correcting for the terminal cell's
 * own aspect (a monospace cell is roughly twice as tall as it is wide, so a
 * square image needs about half as many rows as columns).
 */
export function fitCellBox(imgW: number, imgH: number, maxCols: number, maxRows: number): CellBox {
	if (imgW <= 0 || imgH <= 0) return { cols: 1, rows: 1 };
	const CELL_ASPECT = 2; // cell height ≈ 2× cell width
	const colsPerRow = (imgW / imgH) * CELL_ASPECT;
	// Width-constrained first.
	let cols = maxCols;
	let rows = Math.round(cols / colsPerRow);
	if (rows > maxRows) {
		rows = maxRows;
		cols = Math.round(rows * colsPerRow);
	}
	return {
		cols: Math.max(1, Math.min(maxCols, cols)),
		rows: Math.max(1, Math.min(maxRows, rows)),
	};
}

/**
 * stdout proxy for the fullscreen TUI (#322): lets out-of-band image draws
 * ride inside Ink's own frame writes.
 *
 * iTerm2-protocol images live in the cells they were drawn into, and Ink
 * overwrites those cells on the next repaint that touches them: incremental
 * rendering (ink-render-options.ts) rewrites every row whose text changed, and
 * a frame that fills the viewport falls back to clearing and redrawing the
 * whole screen. An image drawn between frames is therefore wiped by the next
 * repaint over its rows. So the viewport registers a frame overlay (the
 * escapes that draw every visible iTerm2 image, see fullscreen-images.ts), and
 * this proxy splices it in right before the end of each synchronized update
 * Ink writes: the terminal paints the frame and its images as one update,
 * with no flicker between the rewrite and the image redraw.
 *
 * Ink 8 brackets every interactive frame in DEC 2026 (BSU … ESU), writing the
 * ESU as its own chunk or at the tail of the frame chunk; a chunk ending in
 * ESU is therefore the end of a frame. Off a TTY Ink writes no brackets and
 * nothing is spliced (nothing on the other end draws images).
 */

import { SYNC_OUTPUT_END } from "./fullscreen";

type FrameOverlay = () => string;

let frameOverlay: FrameOverlay | null = null;

/** Register (or clear, with null) the escapes appended to every Ink frame. */
export function setFullscreenFrameOverlay(overlay: FrameOverlay | null): void {
	frameOverlay = overlay;
}

/** `chunk` with the current overlay spliced in before its trailing ESU. */
function spliceFrameOverlay(chunk: string, overlay: FrameOverlay | null): string {
	if (!overlay || !chunk.endsWith(SYNC_OUTPUT_END)) return chunk;
	const extra = overlay();
	if (extra.length === 0) return chunk;
	return `${chunk.slice(0, -SYNC_OUTPUT_END.length)}${extra}${SYNC_OUTPUT_END}`;
}

/**
 * Wrap `target` so every string write passes through
 * {@link spliceFrameOverlay}. Everything else (columns, rows, isTTY, resize
 * events) reads through to the real stream.
 */
export function createFullscreenStdout<T extends NodeJS.WritableStream>(
	target: T,
	overlay: () => FrameOverlay | null = () => frameOverlay,
): T {
	const write = (chunk: unknown, ...rest: unknown[]): boolean =>
		(target.write as (...args: unknown[]) => boolean).call(
			target,
			typeof chunk === "string" ? spliceFrameOverlay(chunk, overlay()) : chunk,
			...rest,
		);
	return new Proxy(target, {
		get(obj, prop) {
			if (prop === "write") return write;
			const value = Reflect.get(obj, prop, obj);
			return typeof value === "function" ? value.bind(obj) : value;
		},
	});
}

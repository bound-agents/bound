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
 * with no flicker between the rewrite and the image redraw. kitty placements
 * survive the repaint but move with it, so they ride the same overlay (#1013).
 *
 * Ink never rewrites a cell whose text did not change, so blank cells that held
 * an iTerm2 image would keep it when the image moves away. The proxy remembers
 * the cells drawn last and, right after the start of the next update, erases
 * those the coming frame does not draw again. At that point Ink's text there is
 * still blank, so no text is lost, and Ink then writes what changed (#1013).
 *
 * Ink 8 brackets every interactive frame in DEC 2026 (BSU … ESU), writing the
 * ESU as its own chunk or at the tail of the frame chunk; a chunk ending in
 * ESU is therefore the end of a frame. Layout is done before the BSU, so the
 * overlay is read once there. Off a TTY Ink writes no brackets and nothing is
 * spliced (nothing on the other end draws images).
 */

import { SYNC_OUTPUT_BEGIN, SYNC_OUTPUT_END } from "./fullscreen";
import { eraseVacatedCells, type ImageCells } from "./fullscreen-images";

interface FrameImages {
	/** Escapes appended to the frame. */
	escapes: string;
	/** Cells those escapes draw iTerm2 images into. */
	cells: readonly ImageCells[];
}

type FrameOverlay = () => FrameImages;

const NO_IMAGES: FrameImages = { escapes: "", cells: [] };
/** Entering or leaving the alternate screen: the cells drawn before are not on it. */
const SCREEN_SWITCH = "\u001B[?1049";

let frameOverlay: FrameOverlay | null = null;

/** Register (or clear, with null) the images drawn at the end of every Ink frame. */
export function setFullscreenFrameOverlay(overlay: FrameOverlay | null): void {
	frameOverlay = overlay;
}

/**
 * Wrap `target` so every string write passes through the overlay splice.
 * Everything else (columns, rows, isTTY, resize events) reads through to the
 * real stream.
 */
export function createFullscreenStdout<T extends NodeJS.WritableStream>(
	target: T,
	overlay: () => FrameOverlay | null = () => frameOverlay,
): T {
	let drawn: readonly ImageCells[] = [];
	/** Images of the update that has begun but not ended. */
	let pending: FrameImages | null = null;
	const splice = (chunk: string): string => {
		let out = chunk;
		if (chunk.startsWith(SYNC_OUTPUT_BEGIN)) {
			pending = overlay()?.() ?? NO_IMAGES;
			const erase = eraseVacatedCells(
				drawn,
				pending.cells,
				target as { rows?: number; columns?: number },
			);
			drawn = [];
			out = `${SYNC_OUTPUT_BEGIN}${erase}${chunk.slice(SYNC_OUTPUT_BEGIN.length)}`;
		}
		if (chunk.includes(SCREEN_SWITCH)) drawn = [];
		if (!chunk.endsWith(SYNC_OUTPUT_END)) return out;
		const images = pending ?? overlay()?.() ?? NO_IMAGES;
		pending = null;
		drawn = images.cells;
		return `${out.slice(0, -SYNC_OUTPUT_END.length)}${images.escapes}${SYNC_OUTPUT_END}`;
	};
	const write = (chunk: unknown, ...rest: unknown[]): boolean =>
		(target.write as (...args: unknown[]) => boolean).call(
			target,
			typeof chunk === "string" ? splice(chunk) : chunk,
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

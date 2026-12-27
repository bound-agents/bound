/**
 * Viewport-aware inline images (#400, #322).
 *
 * The viewport repaints on every scroll and keystroke, so an escape embedded
 * in a viewport line would re-transmit and stack the image on each frame
 * (and Ink 8 strips unknown OSC/APC strings out of rendered text anyway).
 * Instead:
 *
 * 1. MessageBlock renders a marker (an OSC 8 link with a private scheme
 *    around one space) on the image's first reserved row.
 * 2. {@link prepareViewportLines} lifts each marker off its line into
 *    `TranscriptLine.images`, recording the cell column it sat at. The text
 *    keeps the blank reserved rows and the `[image …]` caption.
 * 3. {@link visibleImagePlacements} maps every visible image to a viewport
 *    cell box, and the protocol decides how it is drawn:
 *    - kitty: a {@link FullscreenImageManager} uploads each image once under
 *      a stable id, places it by cursor position, re-places it when the
 *      viewport scrolls or re-wraps, and deletes the placement when its rows
 *      leave the window. kitty placements survive text erasure.
 *    - iTerm2 (iTerm2, WezTerm): the protocol has no upload-by-id, place, or
 *      delete; an image lives in the cells it was drawn into until something
 *      is written there. So {@link itermFrameOverlay} re-draws each visible
 *      image after every Ink frame, inside that frame's synchronized update
 *      (see fullscreen-stdout.ts). Ink skips cells whose text did not change,
 *      so before the frame {@link eraseVacatedCells} blanks the cells of an
 *      image that moved or left (#1013).
 *
 * An image partly scrolled out of the window is cropped to its visible rows
 * (#509), so a placement never paints over the chrome above or below the
 * viewport: kitty places a source rectangle of the uploaded image; iTerm2
 * draws a PNG re-encoded from the visible pixel rows (image-crop.ts). Without
 * a crop source (an iTerm2 raw payload Bun could not decode) the clipped
 * image is left undrawn and only its reserved rows and caption show.
 */

import { plainCellWidth, stripAnsi } from "./fullscreen-selection";
import { cropPixelRows, croppedPngBase64, type ImageCrop } from "./image-crop";
import { getImageGraphics } from "./image-preview";
import type { GraphicsProtocol } from "./terminal-graphics";
import { stripGraphicsEscapes } from "./transcript-lines";
import type { TranscriptLine, TranscriptLineImage } from "./viewport";

const ESC = "\u001B";
const ST = "\u001B\\";

// Ink 8 sanitizes every OSC and APC it does not recognize out of rendered
// text; OSC 8 hyperlinks are the one string escape it passes through intact.
// So the marker is an OSC 8 link with a private `bound-image:` scheme around a
// single space: one blank cell on an otherwise blank reserved row, measured
// as exactly that by Ink. It never reaches the terminal: prepareViewportLines
// removes the link escapes and keeps the space.
const MARKER_SCHEME = "bound-image:";
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const MARKER_OPEN_RE = /\u001B\]8;[^;\u0007\u001B]*;bound-image:([0-9a-f]{8})(?:\u0007|\u001B\\)/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches terminal escape sequences, which start with ESC
const OSC8_CLOSE_RE = /\u001B\]8;;(?:\u0007|\u001B\\)/;

/** Zero-payload placeholder MessageBlock renders where a fullscreen image starts. */
export function imageMarker(hash: string): string {
	return `\u001B]8;;${MARKER_SCHEME}${hash}\u0007 \u001B]8;;\u0007`;
}

/**
 * Pull image markers out of one rendered line. Each marker's column is the
 * visible width of the text before it, so a marker inside a bordered card
 * lands to the right of the stripe.
 */
export function extractImageMarkers(text: string): {
	text: string;
	images: TranscriptLineImage[];
} {
	if (!text.includes(MARKER_SCHEME)) return { text, images: [] };
	const images: TranscriptLineImage[] = [];
	let rest = text;
	let out = "";
	for (;;) {
		const open = MARKER_OPEN_RE.exec(rest);
		if (!open) break;
		out += rest.slice(0, open.index);
		images.push({ hash: open[1], col: plainCellWidth(stripAnsi(out)) });
		rest = rest.slice(open.index + open[0].length);
		const close = OSC8_CLOSE_RE.exec(rest);
		if (close) {
			out += rest.slice(0, close.index);
			rest = rest.slice(close.index + close[0].length);
		}
	}
	return { text: out + rest, images };
}

/** One rendered row → viewport row: markers lifted, stray graphics dropped. */
export function prepareViewportLine(raw: string): { text: string; images?: TranscriptLineImage[] } {
	const { text, images } = extractImageMarkers(raw);
	const clean = stripGraphicsEscapes(text);
	return images.length > 0 ? { text: clean, images } : { text: clean };
}

/** Rendered transcript lines → viewport lines: markers lifted, stray graphics dropped. */
export function prepareViewportLines(lines: readonly TranscriptLine[]): TranscriptLine[] {
	return lines.map((line) => ({ itemKey: line.itemKey, ...prepareViewportLine(line.text) }));
}

interface FullscreenImageSource {
	protocol: GraphicsProtocol;
	/** Image bytes, base64 (PNG for kitty; PNG, JPEG, GIF, or WebP for iTerm2). */
	pngBase64: string;
	/** Decoded byte length of `pngBase64` (iTerm2's `size=` argument). */
	byteLength: number;
	/** Cell box the image is scaled into. */
	rows: number;
	cols: number;
	/** Pixel size of the kitty PNG; a cropped kitty placement needs it. */
	pixelWidth?: number;
	pixelHeight?: number;
	/** PNG a cropped iTerm2 placement is cut from. */
	cropSource?: Uint8Array;
}

export type FullscreenImageLookup = (hash: string) => FullscreenImageSource | undefined;

/** The paste-time graphics payload for `hash`, when this terminal speaks a graphics protocol. */
export const lookupFullscreenImage: FullscreenImageLookup = (hash) => getImageGraphics(hash);

export interface ImagePlacement {
	hash: string;
	/** Viewport row (0-based) of the drawn top edge. */
	row: number;
	/** Cell column (0-based) of the image's left edge. */
	col: number;
	/** Rows drawn: the full height, or the visible slice when cropped. */
	rows: number;
	cols: number;
	/** Present only when the image straddles a viewport edge (#509). */
	crop?: ImageCrop;
}

/**
 * How far above the window to look for an image whose top is scrolled off.
 * Cell boxes are at most 24 rows tall (inline-media.ts), so this is generous.
 */
const IMAGE_LOOKBACK_ROWS = 64;

/**
 * Placements for every image with at least one row inside the window
 * `[top, top + height)`. An image straddling an edge is cropped to the rows
 * that fall inside, with `crop` recording the hidden top rows.
 */
export function visibleImagePlacements(
	lines: readonly TranscriptLine[],
	top: number,
	height: number,
	lookup: FullscreenImageLookup,
): ImagePlacement[] {
	const placements: ImagePlacement[] = [];
	const windowEnd = top + Math.max(0, height);
	const end = Math.min(lines.length, windowEnd);
	for (let index = Math.max(0, top - IMAGE_LOOKBACK_ROWS); index < end; index++) {
		const images = lines[index]?.images;
		if (!images) continue;
		for (const image of images) {
			const source = lookup(image.hash);
			if (!source) continue;
			const visibleTop = Math.max(index, top);
			const visibleEnd = Math.min(index + source.rows, windowEnd);
			if (visibleEnd <= visibleTop) continue;
			const placement: ImagePlacement = {
				hash: image.hash,
				row: visibleTop - top,
				col: image.col,
				rows: visibleEnd - visibleTop,
				cols: source.cols,
			};
			if (placement.rows < source.rows) {
				placement.crop = { top: visibleTop - index, fullRows: source.rows };
			}
			placements.push(placement);
		}
	}
	return placements;
}

/** Stable kitty image id for a preview hash (ids must be non-zero u32). */
export function kittyImageId(hash: string): number {
	const id = Number.parseInt(hash, 16) >>> 0;
	return id === 0 ? 1 : id;
}

const KITTY_CHUNK = 4096;

/** Transmit (`a=t`) a PNG under `id` without displaying it. Chunked per spec. */
export function kittyTransmit(id: number, pngBase64: string): string {
	const controls = `a=t,f=100,i=${id},q=2`;
	if (pngBase64.length <= KITTY_CHUNK) return `${ESC}_G${controls};${pngBase64}${ST}`;
	const parts: string[] = [];
	for (let offset = 0; offset < pngBase64.length; offset += KITTY_CHUNK) {
		const chunk = pngBase64.slice(offset, offset + KITTY_CHUNK);
		const more = offset + KITTY_CHUNK < pngBase64.length ? 1 : 0;
		parts.push(
			offset === 0
				? `${ESC}_G${controls},m=${more};${chunk}${ST}`
				: `${ESC}_Gm=${more};${chunk}${ST}`,
		);
	}
	return parts.join("");
}

/**
 * Move to the placement's cell and display image `id` there as placement 1,
 * scaled to its cell box, without moving the cursor (C=1). Re-placing the
 * same id/placement pair replaces the old one, so a scroll never stacks.
 * `originRow` is the terminal row (1-based) of viewport row 0. A cropped
 * placement shows only the source rectangle (x, y, w, h in image pixels)
 * covering its visible rows; `pixels` is the uploaded image's size.
 */
export function kittyPlace(
	id: number,
	placement: ImagePlacement,
	originRow = 1,
	pixels?: { width: number; height: number },
): string {
	const cup = `${ESC}[${originRow + placement.row};${placement.col + 1}H`;
	let rect = "";
	if (placement.crop && pixels) {
		const { y, height } = cropPixelRows(placement.crop, placement.rows, pixels.height);
		rect = `,x=0,y=${y},w=${pixels.width},h=${height}`;
	}
	return `${cup}${ESC}_Ga=p,i=${id},p=1${rect},c=${placement.cols},r=${placement.rows},C=1,q=2${ST}`;
}

/** Pixel size a cropped kitty placement needs, or null when the source lacks it. */
function kittyPixels(source: FullscreenImageSource): { width: number; height: number } | null {
	return source.pixelWidth && source.pixelHeight
		? { width: source.pixelWidth, height: source.pixelHeight }
		: null;
}

/** Delete image `id`'s placement, keeping the uploaded data for a later re-place. */
export function kittyDeletePlacement(id: number): string {
	return `${ESC}_Ga=d,d=i,i=${id},p=1,q=2${ST}`;
}

/** Delete every placement of image `id` and free its data. */
export function kittyFreeImage(id: number): string {
	return `${ESC}_Ga=d,d=I,i=${id},q=2${ST}`;
}

/** DECSC / DECRC: out-of-frame writes must leave Ink's cursor where Ink left it. */
const SAVE_CURSOR = `${ESC}7`;
const RESTORE_CURSOR = `${ESC}8`;
const BEL = "\u0007";

/**
 * Move to the placement's cell and draw an iTerm2 inline image scaled to
 * exactly its cell box. `doNotMoveCursor=1` (iTerm2 3.5+, WezTerm) keeps
 * the cursor in place; the DECSC/DECRC bracket restores it on terminals that
 * ignore the argument, which is safe here because a placement lies inside
 * the viewport and never scrolls the screen. `preserveAspectRatio=0` pins the
 * paint to the box, which is already fitted to the image's aspect. A cropped
 * placement draws the visible pixel rows re-encoded as PNG; null when the
 * source has nothing to crop from.
 */
function itermPlace(
	hash: string,
	source: FullscreenImageSource,
	placement: ImagePlacement,
	originRow = 1,
): string | null {
	let payload = source.pngBase64;
	let size = source.byteLength;
	if (placement.crop) {
		if (!source.cropSource) return null;
		const slice = croppedPngBase64(hash, source.cropSource, placement.crop, placement.rows);
		if (!slice) return null;
		payload = slice.base64;
		size = slice.byteLength;
	}
	const cup = `${ESC}[${originRow + placement.row};${placement.col + 1}H`;
	const args = `inline=1;width=${placement.cols};height=${placement.rows};preserveAspectRatio=0;doNotMoveCursor=1;size=${size}`;
	return `${SAVE_CURSOR}${cup}${ESC}]1337;File=${args}:${payload}${BEL}${RESTORE_CURSOR}`;
}

/** Terminal cells an iTerm2 image was drawn into: 1-based row, 0-based column. */
export interface ImageCells {
	row: number;
	col: number;
	rows: number;
	cols: number;
}

/**
 * Escapes that blank the cells of every `before` image that is not drawn into
 * the same box in `after`. The text under an image is blank, so this leaves the
 * screen as Ink last wrote it, provided it runs before Ink's next frame. The
 * last column is left alone: after a resize an image can be wide enough to
 * cover the scrollbar there, which Ink would not write again.
 */
export function eraseVacatedCells(
	before: readonly ImageCells[],
	after: readonly ImageCells[],
	terminal: { rows?: number; columns?: number },
): string {
	const { rows = Number.POSITIVE_INFINITY, columns = Number.POSITIVE_INFINITY } = terminal;
	let out = "";
	for (const b of before) {
		const kept = after.some(
			(a) => a.row === b.row && a.col === b.col && a.rows === b.rows && a.cols === b.cols,
		);
		const width = Math.min(b.cols, columns - 1 - b.col);
		if (kept || width <= 0) continue;
		for (let row = b.row; row < b.row + b.rows && row <= rows; row++) {
			out += `${ESC}[${row};${b.col + 1}H${ESC}[${width}X`;
		}
	}
	return out.length > 0 ? `${SAVE_CURSOR}${ESC}[0m${out}${RESTORE_CURSOR}` : "";
}

/**
 * Escapes that re-draw every iTerm2 placement in `placements`, for appending
 * to an Ink frame. kitty placements are skipped: the manager owns those. The
 * cells of each image drawn are added to `cells`.
 */
export function itermFrameOverlay(
	placements: readonly ImagePlacement[],
	lookup: FullscreenImageLookup,
	originRow = 1,
	cells: ImageCells[] = [],
): string {
	let out = "";
	const drawn = new Set<string>();
	for (const p of placements) {
		if (drawn.has(p.hash)) continue;
		const source = lookup(p.hash);
		if (source?.protocol !== "iterm2") continue;
		const drawImage = itermPlace(p.hash, source, p, originRow);
		if (drawImage === null) continue;
		drawn.add(p.hash);
		cells.push({ row: originRow + p.row, col: p.col, rows: p.rows, cols: p.cols });
		out += drawImage;
	}
	return out;
}

function placementKey(p: ImagePlacement, originRow: number): string {
	return `${originRow + p.row}:${p.col}:${p.rows}:${p.cols}:${p.crop?.top ?? 0}`;
}

export interface FullscreenImageManager {
	/**
	 * Escapes that bring the terminal from the current placements to
	 * `desired`: upload anything never sent, place new or moved images, and
	 * delete placements that left the window. Empty when nothing changed.
	 * `originRow` is the terminal row (1-based) of viewport row 0; a change to
	 * it alone also moves the images (#1013).
	 */
	sync(
		desired: readonly ImagePlacement[],
		lookup: FullscreenImageLookup,
		originRow?: number,
	): string;
	/** Delete every placement but keep uploads (the viewport is hidden). */
	hide(): string;
	/** Delete every placement and free every upload (thread switch, `/clear`, exit). */
	reset(): string;
	/** Current placements by hash. */
	readonly placed: ReadonlyMap<string, ImagePlacement>;
	/** Hashes whose bytes the terminal holds. */
	readonly uploaded: ReadonlySet<string>;
}

/**
 * kitty placement manager. Sources of any other protocol are ignored, so the
 * full placement list can be passed straight through.
 */
export function createFullscreenImageManager(): FullscreenImageManager {
	const uploaded = new Set<string>();
	const placed = new Map<string, ImagePlacement>();
	const placedKeys = new Map<string, string>();
	const bracket = (ops: string): string =>
		ops.length > 0 ? `${SAVE_CURSOR}${ops}${RESTORE_CURSOR}` : "";
	return {
		sync(desired, lookup, originRow = 1) {
			let ops = "";
			const want = new Map<string, ImagePlacement>();
			// One placement per image id: a hash shown twice keeps its first slot.
			for (const p of desired) {
				if (want.has(p.hash)) continue;
				const source = lookup(p.hash);
				if (source?.protocol !== "kitty") continue;
				// A crop needs the uploaded image's pixel size for its source rectangle.
				if (p.crop && !kittyPixels(source)) continue;
				want.set(p.hash, p);
			}
			for (const [hash] of placed) {
				if (!want.has(hash)) {
					ops += kittyDeletePlacement(kittyImageId(hash));
					placed.delete(hash);
				}
			}
			for (const [hash, p] of want) {
				const key = placementKey(p, originRow);
				if (placed.has(hash) && placedKeys.get(hash) === key) continue;
				const id = kittyImageId(hash);
				const source = lookup(hash);
				if (!source) continue;
				if (!uploaded.has(hash)) {
					ops += kittyTransmit(id, source.pngBase64);
					uploaded.add(hash);
				}
				ops += kittyPlace(id, p, originRow, kittyPixels(source) ?? undefined);
				placed.set(hash, p);
				placedKeys.set(hash, key);
			}
			return bracket(ops);
		},
		hide() {
			let ops = "";
			for (const [hash] of placed) ops += kittyDeletePlacement(kittyImageId(hash));
			placed.clear();
			return bracket(ops);
		},
		reset() {
			let ops = "";
			for (const hash of uploaded) ops += kittyFreeImage(kittyImageId(hash));
			uploaded.clear();
			placed.clear();
			return bracket(ops);
		},
		placed,
		uploaded,
	};
}

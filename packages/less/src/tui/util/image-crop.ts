/**
 * Row-slice crops of a graphics payload for an image partly scrolled out of
 * the viewport (#509).
 *
 * kitty crops on the terminal side with a source rectangle on the placement,
 * so only the pixel math lives here. iTerm2 has no source rectangle: the
 * visible slice is re-encoded as its own PNG. The overlay re-draws every
 * frame, so both the decoded source and the encoded slices are cached.
 */
import { type DecodedImage, decodePng, encodePng } from "./png";

export interface ImageCrop {
	/** Cell rows hidden above the viewport's top edge. */
	top: number;
	/** The image's full height in cell rows. */
	fullRows: number;
}

/** Pixel rows `[y, y + height)` of an image `pixelHeight` tall covering `visibleRows` of the crop. */
export function cropPixelRows(
	crop: ImageCrop,
	visibleRows: number,
	pixelHeight: number,
): { y: number; height: number } {
	const full = Math.max(1, crop.fullRows);
	const y = Math.min(pixelHeight - 1, Math.max(0, Math.floor((crop.top * pixelHeight) / full)));
	const end = Math.min(
		pixelHeight,
		Math.max(y + 1, Math.round(((crop.top + visibleRows) * pixelHeight) / full)),
	);
	return { y, height: end - y };
}

/** Copy pixel rows `[y, y + height)` out of `img`. */
function cropRgbaRows(img: DecodedImage, y: number, height: number): DecodedImage {
	const stride = img.width * 4;
	return {
		width: img.width,
		height,
		pixels: img.pixels.slice(y * stride, (y + height) * stride),
	};
}

const DECODED_CAP = 4;
const SLICE_CAP = 16;
const decodedSources = new Map<string, DecodedImage | null>();
const slices = new Map<string, { base64: string; byteLength: number }>();

function remember<V>(cache: Map<string, V>, cap: number, key: string, value: V): V {
	if (!cache.has(key) && cache.size >= cap) {
		const first = cache.keys().next();
		if (!first.done) cache.delete(first.value);
	}
	cache.set(key, value);
	return value;
}

/**
 * The visible slice of `sourcePng` as a base64 PNG, for an image cached under
 * `hash`. Null when the source does not decode.
 */
export function croppedPngBase64(
	hash: string,
	sourcePng: Uint8Array,
	crop: ImageCrop,
	visibleRows: number,
): { base64: string; byteLength: number } | null {
	let decoded = decodedSources.get(hash);
	if (decoded === undefined) {
		decoded = remember(decodedSources, DECODED_CAP, hash, decodePng(sourcePng));
	}
	if (!decoded) return null;
	const { y, height } = cropPixelRows(crop, visibleRows, decoded.height);
	const key = `${hash}:${y}:${height}`;
	const hit = slices.get(key);
	if (hit) return hit;
	const png = encodePng(cropRgbaRows(decoded, y, height));
	return remember(slices, SLICE_CAP, key, {
		base64: Buffer.from(png).toString("base64"),
		byteLength: png.byteLength,
	});
}

/** Test seam. */
export function clearImageCrops(): void {
	decodedSources.clear();
	slices.clear();
}

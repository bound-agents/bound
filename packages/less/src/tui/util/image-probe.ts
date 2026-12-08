/**
 * Container-header probing and transcoding for shown images (#490).
 *
 * {@link probeImage} reads an image's format and pixel size from its
 * container header alone (PNG IHDR, JPEG SOFn, GIF logical screen, WebP
 * VP8/VP8L/VP8X), without decoding pixels. iTerm2 draws JPEG, GIF, and WebP
 * natively, so the probed size is all it needs to fit the cell box.
 *
 * kitty's `f=100` transmit takes PNG only, and half-block art needs RGBA, so
 * {@link transcodeToPng} turns the other formats into a PNG our own decoder
 * reads. It rides `Bun.Image` (libjpeg-turbo / libwebp / GIF first frame,
 * statically linked into Bun), so the compiled `boundless` binary needs no
 * native module or WASM asset.
 */
import { pngDimensions } from "./png";

type ProbedImageFormat = "png" | "jpeg" | "gif" | "webp";

export interface ProbedImage {
	format: ProbedImageFormat;
	width: number;
	height: number;
}

function ascii(bytes: Uint8Array, at: number, length: number): string {
	if (at + length > bytes.length) return "";
	return String.fromCharCode(...bytes.subarray(at, at + length));
}

function u16be(bytes: Uint8Array, at: number): number {
	return (bytes[at] << 8) | bytes[at + 1];
}

function u16le(bytes: Uint8Array, at: number): number {
	return bytes[at] | (bytes[at + 1] << 8);
}

function u24le(bytes: Uint8Array, at: number): number {
	return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
}

function sized(format: ProbedImageFormat, width: number, height: number): ProbedImage | null {
	return width > 0 && height > 0 ? { format, width, height } : null;
}

/**
 * JPEG: walk the marker segments to the first start-of-frame. SOF0–SOF15
 * carry `precision(1) height(2) width(2)`; C4 (DHT), C8 (JPG), and CC (DAC)
 * share the range but are not frames.
 */
function probeJpeg(bytes: Uint8Array): ProbedImage | null {
	let off = 2;
	while (off + 4 <= bytes.length) {
		if (bytes[off] !== 0xff) return null;
		const marker = bytes[off + 1];
		// Fill bytes between markers.
		if (marker === 0xff) {
			off += 1;
			continue;
		}
		// Standalone markers carry no length.
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			off += 2;
			continue;
		}
		// End of image or start of scan before any frame header.
		if (marker === 0xd9 || marker === 0xda) return null;
		const length = u16be(bytes, off + 2);
		if (length < 2) return null;
		const isFrame =
			marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
		if (isFrame) {
			if (off + 9 > bytes.length) return null;
			return sized("jpeg", u16be(bytes, off + 7), u16be(bytes, off + 5));
		}
		off += 2 + length;
	}
	return null;
}

/** GIF87a/GIF89a: the logical screen size follows the 6-byte signature, little-endian. */
function probeGif(bytes: Uint8Array): ProbedImage | null {
	if (bytes.length < 10) return null;
	return sized("gif", u16le(bytes, 6), u16le(bytes, 8));
}

/**
 * WebP: `RIFF <size> WEBP` then the first chunk.
 * - `VP8 ` (lossy): a 3-byte frame tag, the 9D 01 2A start code, then 14-bit
 *   width and height (the top 2 bits are a scale hint).
 * - `VP8L` (lossless): a 0x2F signature, then (width-1) and (height-1) packed
 *   as two 14-bit fields.
 * - `VP8X` (extended): flags(4), then canvas (width-1) and (height-1) as 24-bit fields.
 */
function probeWebp(bytes: Uint8Array): ProbedImage | null {
	const chunk = ascii(bytes, 12, 4);
	const data = 20;
	if (chunk === "VP8 ") {
		if (data + 10 > bytes.length) return null;
		if (bytes[data + 3] !== 0x9d || bytes[data + 4] !== 0x01 || bytes[data + 5] !== 0x2a) {
			return null;
		}
		return sized("webp", u16le(bytes, data + 6) & 0x3fff, u16le(bytes, data + 8) & 0x3fff);
	}
	if (chunk === "VP8L") {
		if (data + 5 > bytes.length || bytes[data] !== 0x2f) return null;
		const bits =
			(bytes[data + 1] |
				(bytes[data + 2] << 8) |
				(bytes[data + 3] << 16) |
				(bytes[data + 4] << 24)) >>>
			0;
		return sized("webp", (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
	}
	if (chunk === "VP8X") {
		if (data + 10 > bytes.length) return null;
		return sized("webp", u24le(bytes, data + 4) + 1, u24le(bytes, data + 7) + 1);
	}
	return null;
}

/** Format and pixel size from the container header; null for anything else or a truncated header. */
export function probeImage(bytes: Uint8Array): ProbedImage | null {
	if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") {
		const dims = pngDimensions(bytes);
		return dims ? sized("png", dims.width, dims.height) : null;
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return probeJpeg(bytes);
	}
	const gifSig = ascii(bytes, 0, 6);
	if (gifSig === "GIF87a" || gifSig === "GIF89a") return probeGif(bytes);
	if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return probeWebp(bytes);
	return null;
}

/** Longest edge a transcoded preview keeps; the largest consumer (kitty) draws ≤ 80×24 cells. */
const TRANSCODE_MAX_EDGE = 1024;
/** Refuse headers that claim an absurd canvas before any pixel buffer exists. */
const TRANSCODE_MAX_PIXELS = 64_000_000;

/**
 * Decode any image Bun can read (JPEG, GIF first frame, WebP, and PNG variants
 * our own decoder skips) and re-encode it as an 8-bit PNG, downscaled to fit a
 * {@link TRANSCODE_MAX_EDGE} square. EXIF orientation is applied. Null when the
 * bytes do not decode.
 */
export async function transcodeToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
	try {
		return await new Bun.Image(bytes, { maxPixels: TRANSCODE_MAX_PIXELS })
			.resize(TRANSCODE_MAX_EDGE, TRANSCODE_MAX_EDGE, {
				fit: "inside",
				withoutEnlargement: true,
			})
			.png()
			.bytes();
	} catch {
		return null;
	}
}

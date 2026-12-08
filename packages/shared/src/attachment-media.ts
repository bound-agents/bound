/**
 * Media-attachment policy for user uploads (#486).
 *
 * The web UI stages files, uploads them to the files table, and sends their
 * ids with `message:send`. The server sniffs each stored file: images become
 * `image` prompt blocks and videos become `document` blocks carrying a
 * `video/*` media type, which the media gallery renders as a player tile.
 * This module holds the shared accept list, size caps, and magic-byte sniff so
 * the client picker and the server agree on what counts as a video.
 *
 * Browser-safe: no Node imports.
 */

/** Image media types accepted as `image` prompt blocks (the AI SDK image set). */
export const SUPPORTED_IMAGE_ATTACHMENT_TYPES = [
	"image/jpeg",
	"image/png",
	"image/gif",
	"image/webp",
] as const;

/** Video media types the web UI accepts as attachments and browsers can play. */
export const SUPPORTED_VIDEO_ATTACHMENT_TYPES = [
	"video/mp4",
	"video/webm",
	"video/quicktime",
	"video/ogg",
] as const;

export type SupportedVideoMediaType = (typeof SUPPORTED_VIDEO_ATTACHMENT_TYPES)[number];

/** Decoded byte cap for one inline image attachment. */
export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Decoded byte cap for one video attachment (matches the files-table storage cap). */
export const MAX_VIDEO_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/** File extension → video media type for the supported set. */
const VIDEO_EXTENSION_TYPES: Record<string, SupportedVideoMediaType> = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".qt": "video/quicktime",
	".ogv": "video/ogg",
};

/**
 * Extensions that name a video container the web UI does not accept. A file
 * with one of these names (or a `video/*` type outside the supported set) is
 * rejected at pick time instead of uploading as an opaque attachment. The
 * extension check applies only when the declared type is empty or `video/*`,
 * so a non-video file that shares an extension is never rejected. `.ts` is
 * deliberately absent: it names TypeScript source far more often than an
 * MPEG transport stream.
 */
const UNSUPPORTED_VIDEO_EXTENSIONS = new Set([
	".mkv",
	".avi",
	".wmv",
	".flv",
	".3gp",
	".3g2",
	".mpg",
	".mpeg",
	".m2ts",
]);

/** Lowercased media type with parameters stripped (`video/mp4; codecs=…` → `video/mp4`). */
export function normalizeMediaType(mediaType: string | null | undefined): string {
	return (mediaType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isSupportedVideoMediaType(mediaType: string | null | undefined): boolean {
	return (SUPPORTED_VIDEO_ATTACHMENT_TYPES as readonly string[]).includes(
		normalizeMediaType(mediaType),
	);
}

export function isVideoMediaType(mediaType: string | null | undefined): boolean {
	return normalizeMediaType(mediaType).startsWith("video/");
}

function extensionOf(name: string): string {
	const base = name.slice(name.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Supported video media type implied by a filename's extension, or null. */
export function videoMediaTypeFromName(name: string): SupportedVideoMediaType | null {
	return VIDEO_EXTENSION_TYPES[extensionOf(name)] ?? null;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
	let out = "";
	for (let i = start; i < start + length && i < bytes.length; i++) {
		out += String.fromCharCode(bytes[i] as number);
	}
	return out;
}

function containsAscii(bytes: Uint8Array, needle: string, limit = bytes.length): boolean {
	const end = Math.min(bytes.length, limit) - needle.length;
	outer: for (let i = 0; i <= end; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (bytes[i + j] !== needle.charCodeAt(j)) continue outer;
		}
		return true;
	}
	return false;
}

/** ISO-BMFF major brands that are still images or audio, never video. */
const NON_VIDEO_FTYP_BRANDS = new Set([
	"heic",
	"heix",
	"heim",
	"heis",
	"hevc",
	"hevx",
	"mif1",
	"msf1",
	"avif",
	"avis",
	"M4A ",
	"M4B ",
	"M4P ",
	"F4A ",
	"F4B ",
]);

/**
 * Sniff a supported video container from leading bytes. Pass at least the
 * first few hundred bytes: WebM and Ogg are identified by a doctype/codec
 * marker past the container magic. Returns null for anything else, including
 * HEIF/AVIF images and M4A audio (same `ftyp` box as MP4), Matroska files that
 * are not WebM, and Ogg streams without a Theora video header.
 */
export function sniffVideoMediaType(bytes: Uint8Array): SupportedVideoMediaType | null {
	if (bytes.length < 12) return null;
	// ISO-BMFF (MP4 / QuickTime): size(4) "ftyp" brand(4)
	if (ascii(bytes, 4, 4) === "ftyp") {
		const brand = ascii(bytes, 8, 4);
		if (NON_VIDEO_FTYP_BRANDS.has(brand)) return null;
		return brand === "qt  " ? "video/quicktime" : "video/mp4";
	}
	// QuickTime files without an ftyp box start with a moov/mdat/wide atom.
	const atom = ascii(bytes, 4, 4);
	if (atom === "moov" || atom === "mdat" || atom === "wide" || atom === "free") {
		return "video/quicktime";
	}
	// EBML (Matroska family): 1A 45 DF A3, DocType "webm" in the header.
	if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
		return containsAscii(bytes, "webm", 64) ? "video/webm" : null;
	}
	// Ogg: "OggS", video only when the first page carries a Theora header.
	if (ascii(bytes, 0, 4) === "OggS") {
		return containsAscii(bytes, "theora", 128) ? "video/ogg" : null;
	}
	return null;
}

export type AttachmentValidation =
	| { ok: true; kind: "video"; mediaType: SupportedVideoMediaType }
	| { ok: true; kind: "other" }
	| { ok: false; reason: string };

/**
 * Pick-time check for a staged attachment. Videos must use a supported
 * container and stay under `MAX_VIDEO_ATTACHMENT_BYTES`; every other file
 * passes (the upload route enforces the general storage cap).
 */
export function validateAttachment(file: {
	name: string;
	type?: string | null;
	size: number;
}): AttachmentValidation {
	const declared = normalizeMediaType(file.type);
	const ext = extensionOf(file.name);
	// Browsers commonly label `.ts` files video/mp2t from the OS MIME table even
	// when they are TypeScript source; a `.ts` file is never blocked as video.
	if (ext === ".ts" && (declared === "" || declared === "video/mp2t")) {
		return { ok: true, kind: "other" };
	}
	const declaredVideo = declared.startsWith("video/");
	// A concrete non-video type wins over the filename: `foo.mp4` declared as
	// text/plain, or `foo.mkv` as application/octet-stream, is an ordinary file.
	const nameApplies = declared === "" || declaredVideo;
	const fromName = nameApplies ? videoMediaTypeFromName(file.name) : null;
	const unsupportedExt = nameApplies && UNSUPPORTED_VIDEO_EXTENSIONS.has(ext);
	if (!declaredVideo && !fromName && !unsupportedExt) return { ok: true, kind: "other" };

	const mediaType = declaredVideo
		? isSupportedVideoMediaType(declared)
			? (declared as SupportedVideoMediaType)
			: null
		: unsupportedExt
			? null
			: fromName;
	if (!mediaType) {
		const shown = declared || extensionOf(file.name) || "unknown";
		return {
			ok: false,
			reason: `${file.name}: unsupported video type ${shown} (supported: MP4, WebM, QuickTime, Ogg)`,
		};
	}
	if (file.size > MAX_VIDEO_ATTACHMENT_BYTES) {
		return {
			ok: false,
			reason: `${file.name}: video is larger than ${MAX_VIDEO_ATTACHMENT_BYTES / (1024 * 1024)}MB`,
		};
	}
	return { ok: true, kind: "video", mediaType };
}

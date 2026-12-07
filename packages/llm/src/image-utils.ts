type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

/**
 * Anthropic (and Bedrock's Anthropic passthrough) rejects any image whose
 * BASE64 payload exceeds 5 MB — the limit is measured on the encoded string,
 * not the raw bytes (verified against a live rejection: a 4,063,198-byte PNG
 * was refused as "5417600 bytes > 5242880 bytes", exactly its base64 length).
 */
export const PROVIDER_IMAGE_BASE64_MAX_BYTES = 5 * 1024 * 1024;

/**
 * The corresponding RAW byte budget: base64 inflates 3→4, so raw bytes must
 * stay under 3/4 of the base64 cap to encode inside it.
 */
export const PROVIDER_IMAGE_RAW_MAX_BYTES = (PROVIDER_IMAGE_BASE64_MAX_BYTES / 4) * 3;

/**
 * Aggregate base64 budget for ALL images hydrated inline into one request.
 * The per-image cap alone lets several individually valid images sum past a
 * gateway's request-body limit: four ~1.2 MiB PNGs (~5.8 MiB base64) drew an
 * HTTP 413 from GitHub Copilot. 4 MiB keeps one to three typical screenshots
 * inline; the newest image is always admitted when it fits the per-image cap.
 */
export const PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Sniff the actual image format from magic bytes.
 *
 * Upstream sources (Discord, MCP servers) sometimes declare a MIME type that
 * doesn't match the actual payload — e.g., a copy-pasted webp URL whose bytes
 * are really PNG.  Bedrock and Anthropic both validate bytes vs declared type
 * and reject mismatches, so we sniff here as a last-resort safety net.
 */
export function sniffImageMediaType(bytes: Uint8Array): ImageMediaType | null {
	if (bytes.length < 12) return null;
	// PNG: \x89PNG\r\n\x1a\n
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		return "image/png";
	}
	// JPEG: \xFF\xD8\xFF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	// GIF: GIF87a or GIF89a
	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
		return "image/gif";
	}
	// WebP: RIFF....WEBP
	if (
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return null;
}

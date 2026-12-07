/**
 * Inline media the agent shows with a reply (#458), rendered in the viewport.
 *
 * Shown media lives on the assistant row's `metadata.inline_media`, as files
 * table ids (or remote URLs). Rendering is synchronous, so images load out of
 * band: ChatView asks {@link pendingInlineMediaImageIds} which ids still need
 * bytes, fetches them, and {@link loadInlineMediaImage} parks the half-block
 * preview (and, on a kitty/iTerm2 terminal, the graphics payload) in the same
 * session caches pasted images use, keyed by content hash. MessageBlock then
 * finds the preview through {@link getInlineMediaLoad}.
 *
 * Only PNG decodes here, so other image formats, video, and audio render as a
 * text label plus an OSC 8 link the terminal can open.
 */
import type { Message } from "@bound/shared";
import {
	type InlineMediaItem,
	inlineMediaHref,
	parseInlineMedia,
} from "@bound/shared/inline-media";
import { renderHalfBlocks } from "./half-blocks";
import { hashImageBytes, storeImageGraphics, storeImagePreview } from "./image-preview";
import { decodePng, fitPngToByteBudget } from "./png";
import { fitCellBox, type GraphicsProtocol } from "./terminal-graphics";

/**
 * Raw byte budget for an iTerm2 image payload. iTerm2 has no upload-by-id,
 * so a visible image is re-sent with every frame (see fullscreen-stdout.ts);
 * larger images are downscaled to keep a spinner tick cheap.
 */
const ITERM_FRAME_IMAGE_BYTES = 96 * 1024;

export interface CachedImagePreview {
	/** Preview-cache key (FNV-1a of the bytes). */
	hash: string;
	/** Decoded pixel size; 0×0 when the bytes are not a decodable PNG. */
	width: number;
	height: number;
	/** True when the bytes decoded and a preview was cached. */
	decoded: boolean;
}

/**
 * Decode PNG bytes and park the half-block preview (and, when `protocol` is
 * set, the graphics payload) under the bytes' hash. Shared by Ctrl+V paste
 * and shown media, so both render through the same caches.
 */
export function cacheImagePreview(
	bytes: Uint8Array,
	opts: { columns: number; protocol: GraphicsProtocol | null },
): CachedImagePreview {
	const hash = hashImageBytes(bytes);
	const decoded = decodePng(bytes);
	if (!decoded) {
		storeImagePreview(hash, []);
		return { hash, width: 0, height: 0, decoded: false };
	}
	// Readable but never viewport-dominating. Every line is one real text row
	// (half-block art is pure SGR), so the transcript height stays counted.
	storeImagePreview(
		hash,
		renderHalfBlocks(decoded, {
			maxCols: Math.min(64, Math.max(20, opts.columns - 8)),
			maxRows: 9,
		}),
	);
	if (opts.protocol) {
		const box = fitCellBox(
			decoded.width,
			decoded.height,
			Math.min(80, Math.max(20, opts.columns - 4)),
			24,
		);
		// kitty uploads the bytes once by id; iTerm2 re-draws them with every
		// frame, so its payload is fitted under a byte budget first.
		const payload =
			opts.protocol === "iterm2"
				? (fitPngToByteBudget(bytes, ITERM_FRAME_IMAGE_BYTES)?.bytes ?? null)
				: bytes;
		if (payload) {
			storeImageGraphics(hash, {
				protocol: opts.protocol,
				pngBase64: Buffer.from(payload).toString("base64"),
				byteLength: payload.byteLength,
				rows: box.rows,
				cols: box.cols,
			});
		}
	}
	return { hash, width: decoded.width, height: decoded.height, decoded: true };
}

export type InlineMediaLoad =
	| { status: "loading" }
	/** Preview cached under `hash`. */
	| { status: "ready"; hash: string }
	/** Fetched, but not a PNG this terminal can draw. */
	| { status: "unrenderable" }
	| { status: "failed" };

const loads = new Map<string, InlineMediaLoad>();
/** Bounded like the preview caches it feeds. */
const LOAD_CAP = 64;

function setLoad(fileId: string, load: InlineMediaLoad): void {
	if (!loads.has(fileId) && loads.size >= LOAD_CAP) {
		const first = loads.keys().next();
		if (!first.done) loads.delete(first.value);
	}
	loads.set(fileId, load);
}

export function getInlineMediaLoad(fileId: string): InlineMediaLoad | undefined {
	return loads.get(fileId);
}

/** Test seam. */
export function clearInlineMediaLoads(): void {
	loads.clear();
}

/** The validated shown-media list on an assistant message; empty for every other role. */
export function inlineMediaForMessage(
	message: Pick<Message, "role" | "metadata">,
): InlineMediaItem[] {
	if (message.role !== "assistant") return [];
	return parseInlineMedia(message.metadata);
}

/** Files-table image ids across `messages` that have not started loading. */
export function pendingInlineMediaImageIds(
	messages: ReadonlyArray<Pick<Message, "role" | "metadata">>,
): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		for (const item of inlineMediaForMessage(message)) {
			if (item.kind !== "image" || !item.file_id) continue;
			if (seen.has(item.file_id) || loads.has(item.file_id)) continue;
			seen.add(item.file_id);
			ids.push(item.file_id);
		}
	}
	return ids;
}

/**
 * Fetch one shown image and cache its preview. Never throws: a fetch error
 * records `failed`, bytes that are not a PNG record `unrenderable`, and both
 * fall back to the label + link. Returns the final state.
 */
export async function loadInlineMediaImage(
	fileId: string,
	fetchBytes: (fileId: string) => Promise<Uint8Array>,
	opts: { columns: number; protocol: GraphicsProtocol | null },
): Promise<InlineMediaLoad> {
	setLoad(fileId, { status: "loading" });
	let load: InlineMediaLoad;
	try {
		const bytes = await fetchBytes(fileId);
		const cached = cacheImagePreview(bytes, opts);
		load = cached.decoded ? { status: "ready", hash: cached.hash } : { status: "unrenderable" };
	} catch {
		load = { status: "failed" };
	}
	setLoad(fileId, load);
	return load;
}

/** Absolute URL a terminal link opens for an item; null without a server base URL. */
export function inlineMediaUrl(item: InlineMediaItem, baseUrl: string | undefined): string | null {
	if (item.url) return item.url;
	if (!baseUrl) return null;
	return `${baseUrl.replace(/\/+$/, "")}${inlineMediaHref(item)}`;
}

/** Render-cache signature fragment for a message's shown images: changes when any finishes loading. */
export function inlineMediaSignature(message: Pick<Message, "role" | "metadata">): string {
	return inlineMediaForMessage(message)
		.map((item) =>
			item.file_id ? `${item.file_id}:${loads.get(item.file_id)?.status ?? "-"}` : "url",
		)
		.join(",");
}

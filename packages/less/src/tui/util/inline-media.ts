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
 * PNG decodes in-process; JPEG, GIF, and WebP are probed from their headers
 * and transcoded to PNG through Bun.Image (image-probe.ts, #490). Other
 * formats, video, and audio render as a text label plus an OSC 8 link the
 * terminal can open.
 */
import type { Message } from "@bound/shared";
import {
	type InlineMediaItem,
	inlineMediaHref,
	parseInlineMedia,
} from "@bound/shared/inline-media";
import { renderHalfBlocks } from "./half-blocks";
import { hashImageBytes, storeImageGraphics, storeImagePreview } from "./image-preview";
import { probeImage, transcodeToPng } from "./image-probe";
import { type DecodedImage, decodePng, fitPngToByteBudget, isPng } from "./png";
import { fitCellBox, type GraphicsProtocol } from "./terminal-graphics";
import { toolResultImages } from "./tool-result-media";

/**
 * Raw byte budget for an iTerm2 image payload. iTerm2 has no upload-by-id,
 * so a visible image is re-sent with every frame (see fullscreen-stdout.ts);
 * larger images are downscaled to keep a spinner tick cheap.
 */
const ITERM_FRAME_IMAGE_BYTES = 96 * 1024;

export interface CachedImagePreview {
	/** Preview-cache key (FNV-1a of the bytes). */
	hash: string;
	/** Decoded pixel size; 0×0 when the bytes did not decode. */
	width: number;
	height: number;
	/** True when the bytes decoded and a preview was cached. */
	decoded: boolean;
	/** True when a graphics payload was cached (it can exist without a decode on iTerm2). */
	graphics: boolean;
}

interface PreviewOptions {
	columns: number;
	protocol: GraphicsProtocol | null;
}

function cellBox(width: number, height: number, columns: number) {
	return fitCellBox(width, height, Math.min(80, Math.max(20, columns - 4)), 24);
}

/**
 * Park the half-block preview and (when `opts.protocol` is set) the graphics
 * payload for one image under `hash`.
 *
 * `png` is the PNG `decoded` came from: kitty uploads it, and iTerm2 fits it
 * under {@link ITERM_FRAME_IMAGE_BYTES} for its payload and crop source.
 * `raw`, when given, is a JPEG/GIF/WebP iTerm2 can draw as-is; it is sent
 * instead of the PNG while it fits the frame budget.
 */
function storePreviews(
	hash: string,
	decoded: DecodedImage,
	png: Uint8Array,
	opts: PreviewOptions,
	raw?: Uint8Array,
): boolean {
	// Readable but never viewport-dominating. Every line is one real text row
	// (half-block art is pure SGR), so the transcript height stays counted.
	storeImagePreview(
		hash,
		renderHalfBlocks(decoded, {
			maxCols: Math.min(64, Math.max(20, opts.columns - 8)),
			maxRows: 9,
		}),
	);
	if (!opts.protocol) return false;
	const box = cellBox(decoded.width, decoded.height, opts.columns);
	if (opts.protocol === "kitty") {
		storeImageGraphics(hash, {
			protocol: "kitty",
			pngBase64: Buffer.from(png).toString("base64"),
			byteLength: png.byteLength,
			rows: box.rows,
			cols: box.cols,
			pixelWidth: decoded.width,
			pixelHeight: decoded.height,
		});
		return true;
	}
	// iTerm2 re-draws its payload with every frame, so it is fitted under a
	// byte budget first. The fitted PNG doubles as the crop source (#509).
	const fitted = fitPngToByteBudget(png, ITERM_FRAME_IMAGE_BYTES)?.bytes ?? null;
	const payload = raw && raw.byteLength <= ITERM_FRAME_IMAGE_BYTES ? raw : fitted;
	if (!payload) return false;
	storeImageGraphics(hash, {
		protocol: "iterm2",
		pngBase64: Buffer.from(payload).toString("base64"),
		byteLength: payload.byteLength,
		rows: box.rows,
		cols: box.cols,
		...(fitted ? { cropSource: fitted } : {}),
	});
	return true;
}

/**
 * Decode PNG bytes and park the half-block preview (and, when `protocol` is
 * set, the graphics payload) under the bytes' hash. Synchronous and PNG-only:
 * Ctrl+V paste uses it directly; shown media goes through
 * {@link cacheShownImage}, which adds the other formats.
 */
export function cacheImagePreview(bytes: Uint8Array, opts: PreviewOptions): CachedImagePreview {
	const hash = hashImageBytes(bytes);
	const decoded = decodePng(bytes);
	if (!decoded) {
		storeImagePreview(hash, []);
		return { hash, width: 0, height: 0, decoded: false, graphics: false };
	}
	const graphics = storePreviews(hash, decoded, bytes, opts);
	return { hash, width: decoded.width, height: decoded.height, decoded: true, graphics };
}

/**
 * Cache a shown image of any probed format (#490). A PNG our decoder reads
 * takes the synchronous path. JPEG, GIF, WebP, and PNG variants it skips are
 * transcoded to PNG for kitty and half-blocks; iTerm2 still receives the
 * original JPEG/GIF/WebP bytes. When the transcode fails, iTerm2 draws the raw
 * bytes at their probed size and the other renderers fall back to the label.
 */
export async function cacheShownImage(
	bytes: Uint8Array,
	opts: PreviewOptions,
): Promise<CachedImagePreview> {
	const probed = probeImage(bytes);
	if (probed?.format === "png" || (!probed && isPng(bytes))) {
		const direct = cacheImagePreview(bytes, opts);
		if (direct.decoded || !probed) return direct;
	}
	const hash = hashImageBytes(bytes);
	const none = { hash, width: 0, height: 0, decoded: false, graphics: false };
	if (!probed) {
		storeImagePreview(hash, []);
		return none;
	}
	const raw = probed.format === "png" ? undefined : bytes;
	const png = await transcodeToPng(bytes);
	const decoded = png ? decodePng(png) : null;
	if (png && decoded) {
		const graphics = storePreviews(hash, decoded, png, opts, raw);
		return { hash, width: probed.width, height: probed.height, decoded: true, graphics };
	}
	storeImagePreview(hash, []);
	if (opts.protocol === "iterm2" && raw && raw.byteLength <= ITERM_FRAME_IMAGE_BYTES) {
		const box = cellBox(probed.width, probed.height, opts.columns);
		storeImageGraphics(hash, {
			protocol: "iterm2",
			pngBase64: Buffer.from(raw).toString("base64"),
			byteLength: raw.byteLength,
			rows: box.rows,
			cols: box.cols,
		});
		return { ...none, width: probed.width, height: probed.height, graphics: true };
	}
	return none;
}

export type InlineMediaLoad =
	| { status: "loading" }
	/** Preview cached under `hash`. */
	| { status: "ready"; hash: string }
	/** Fetched, but not an image this terminal can draw. */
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

/**
 * Files-table image ids a message draws: shown media on an assistant reply
 * (#458) and `file_ref` image blocks in a tool_result, e.g. an image read (#627).
 */
function mediaImageIdsForMessage(
	message: Pick<Message, "role" | "metadata" | "content">,
): string[] {
	const ids: string[] = [];
	for (const item of inlineMediaForMessage(message)) {
		if (item.kind === "image" && item.file_id) ids.push(item.file_id);
	}
	for (const image of toolResultImages(message)) ids.push(image.file_id);
	return ids;
}

/** Files-table image ids across `messages` that have not started loading. */
export function pendingInlineMediaImageIds(
	messages: ReadonlyArray<Pick<Message, "role" | "metadata" | "content">>,
): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	for (const message of messages) {
		for (const id of mediaImageIdsForMessage(message)) {
			if (seen.has(id) || loads.has(id)) continue;
			seen.add(id);
			ids.push(id);
		}
	}
	return ids;
}

/**
 * Fetch one shown image and cache its preview. Never throws: a fetch error
 * records `failed`, bytes no renderer can draw record `unrenderable`, and
 * both fall back to the label + link. Returns the final state.
 */
export async function loadInlineMediaImage(
	fileId: string,
	fetchBytes: (fileId: string) => Promise<Uint8Array>,
	opts: PreviewOptions,
): Promise<InlineMediaLoad> {
	setLoad(fileId, { status: "loading" });
	let load: InlineMediaLoad;
	try {
		const bytes = await fetchBytes(fileId);
		const cached = await cacheShownImage(bytes, opts);
		load =
			cached.decoded || cached.graphics
				? { status: "ready", hash: cached.hash }
				: { status: "unrenderable" };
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

/** Render-cache signature fragment for a message's images: changes when any finishes loading. */
export function inlineMediaSignature(
	message: Pick<Message, "role" | "metadata" | "content">,
): string {
	const shown = inlineMediaForMessage(message).map((item) =>
		item.file_id ? `${item.file_id}:${loads.get(item.file_id)?.status ?? "-"}` : "url",
	);
	const read = toolResultImages(message).map(
		(image) => `${image.file_id}:${loads.get(image.file_id)?.status ?? "-"}`,
	);
	return shown.concat(read).join(",");
}

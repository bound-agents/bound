/**
 * Inline media the agent shows the user as part of a reply (#458).
 *
 * The `show` agent tool stages media while a turn runs; the loop attaches the
 * staged items to the turn's final assistant row under
 * `metadata[INLINE_MEDIA_METADATA_KEY]`. Media rides in metadata rather than
 * `content` because content replays to the model on later turns, and most
 * providers reject audio/video (and many reject images) on assistant turns.
 * The web UI and boundless read the same metadata to render the media after
 * the reply text.
 *
 * Browser-safe: no Node imports.
 */

export type InlineMediaKind = "image" | "video" | "audio";

export interface InlineMediaItem {
	kind: InlineMediaKind;
	/** IANA media type, e.g. `image/png`, `video/mp4`, `audio/mpeg`. */
	media_type: string;
	/** Display filename (basename of the source path or URL). */
	name: string;
	/** Optional caption the agent attached. */
	caption?: string;
	/** `files` table id holding the bytes. Exactly one of `file_id` / `url` is set. */
	file_id?: string;
	/** Remote http(s) URL the client loads directly. */
	url?: string;
}

/** Metadata key on an assistant `messages` row that carries `InlineMediaItem[]`. */
export const INLINE_MEDIA_METADATA_KEY = "inline_media";

/** Per-reply cap on shown media items. */
export const MAX_INLINE_MEDIA_ITEMS = 20;

/** Longest caption kept on an item. */
export const MAX_INLINE_MEDIA_CAPTION_LENGTH = 500;

/** Extension → media type for every format the clients can render inline. */
const MEDIA_EXTENSION_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".svg": "image/svg+xml",
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".ogv": "video/ogg",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".opus": "audio/ogg",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".flac": "audio/flac",
};

/**
 * Media type for a path or URL pathname by extension, or null when the
 * extension is not a renderable media format. Query strings and fragments
 * are ignored.
 */
export function mediaTypeFromPath(path: string): string | null {
	const bare = path.split(/[?#]/, 1)[0] ?? "";
	const slash = bare.lastIndexOf("/");
	const base = bare.slice(slash + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return null;
	return MEDIA_EXTENSION_TYPES[base.slice(dot).toLowerCase()] ?? null;
}

/** The inline kind for a media type, or null when it is not image/video/audio. */
export function inlineMediaKind(mediaType: string): InlineMediaKind | null {
	const base = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (/^image\/[a-z0-9.+-]+$/.test(base)) return "image";
	if (/^video\/[a-z0-9.+-]+$/.test(base)) return "video";
	if (/^audio\/[a-z0-9.+-]+$/.test(base)) return "audio";
	return null;
}

/**
 * True when a media type may be served with `Content-Disposition: inline`.
 * SVG is excluded: an SVG document opened directly can run script, so it is
 * only ever served as an attachment (an `<img>` still renders it).
 */
export function isInlineSafeMediaType(mediaType: string): boolean {
	const base = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (base === "image/svg+xml") return false;
	return inlineMediaKind(base) !== null;
}

/** True for an absolute http(s) URL. */
export function isHttpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

/** Same-origin API path that serves a `files` row's bytes. */
export function fileDownloadPath(fileId: string): string {
	return `/api/files/download?id=${encodeURIComponent(fileId)}`;
}

/** Where a client loads an item: the remote URL, or the files download path. */
export function inlineMediaHref(item: InlineMediaItem): string {
	return item.url ?? fileDownloadPath(item.file_id ?? "");
}

function parseItem(value: unknown): InlineMediaItem | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.media_type !== "string") return null;
	const kind = inlineMediaKind(raw.media_type);
	if (!kind || raw.kind !== kind) return null;
	if (typeof raw.name !== "string" || raw.name.length === 0) return null;
	const fileId = typeof raw.file_id === "string" && raw.file_id ? raw.file_id : undefined;
	const url = typeof raw.url === "string" && isHttpUrl(raw.url) ? raw.url : undefined;
	if ((fileId === undefined) === (url === undefined)) return null;
	const item: InlineMediaItem = { kind, media_type: raw.media_type, name: raw.name };
	if (typeof raw.caption === "string" && raw.caption) {
		item.caption = raw.caption.slice(0, MAX_INLINE_MEDIA_CAPTION_LENGTH);
	}
	if (fileId) item.file_id = fileId;
	if (url) item.url = url;
	return item;
}

/**
 * Read the validated inline media list off a message's metadata (a JSON
 * string, an already-parsed object, or null). Malformed entries are dropped,
 * never thrown on, and the list is capped at {@link MAX_INLINE_MEDIA_ITEMS}.
 */
export function parseInlineMedia(
	metadata: string | Record<string, unknown> | null | undefined,
): InlineMediaItem[] {
	let bag: unknown = metadata;
	if (typeof metadata === "string") {
		try {
			bag = JSON.parse(metadata);
		} catch {
			return [];
		}
	}
	if (!bag || typeof bag !== "object" || Array.isArray(bag)) return [];
	const list = (bag as Record<string, unknown>)[INLINE_MEDIA_METADATA_KEY];
	if (!Array.isArray(list)) return [];
	const out: InlineMediaItem[] = [];
	for (const entry of list) {
		const item = parseItem(entry);
		if (item) out.push(item);
		if (out.length >= MAX_INLINE_MEDIA_ITEMS) break;
	}
	return out;
}

/** One-line text label for clients that cannot render the item: `[audio: clip.mp3 · caption]`. */
export function inlineMediaLabel(item: InlineMediaItem): string {
	const detail = item.caption ? `${item.name} · ${item.caption}` : item.name;
	return `[${item.kind}: ${detail}]`;
}

/** Marker content for a reply with no text when the items carry no names. */
export const INLINE_MEDIA_FALLBACK_MARKER = "[showed inline media]";

/**
 * Content persisted for a reply that is only shown media: `[showed: chart.png, clip.mp3]`.
 * Replay needs non-empty assistant text (Anthropic and Bedrock reject an
 * empty text part), and the marker tells the model on later turns what it
 * showed.
 */
export function inlineMediaReplyMarker(items: readonly Pick<InlineMediaItem, "name">[]): string {
	const names = items.map((item) => item.name.trim()).filter((name) => name.length > 0);
	return names.length > 0 ? `[showed: ${names.join(", ")}]` : INLINE_MEDIA_FALLBACK_MARKER;
}

/**
 * True when `content` is the marker {@link inlineMediaReplyMarker} writes for
 * `items`, so clients rendering those items can drop the redundant text.
 */
export function isInlineMediaReplyMarker(
	content: string,
	items: readonly Pick<InlineMediaItem, "name">[],
): boolean {
	if (items.length === 0) return false;
	const trimmed = content.trim();
	return trimmed === "" || trimmed === inlineMediaReplyMarker(items);
}

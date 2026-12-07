/**
 * Media projection shared by message bubbles and tool results (#475, #459).
 *
 * A persisted ContentBlock with a renderable `source` (inline base64 or a
 * files-table `file_ref`) becomes a `MediaItem`; consecutive items collapse
 * into one gallery so a message with several attachments renders as a
 * thumbnail grid instead of full-size media stacked down the transcript.
 */

import { fileDownloadPath, inlineMediaHref, parseInlineMedia } from "@bound/shared/inline-media";

/** Image or video: renders as a gallery tile. */
export interface VisualMediaItem {
	kind: "image" | "video";
	src: string;
	alt: string;
}

/** Audio: renders as its own player row, never a gallery tile. */
export interface AudioMediaItem {
	kind: "audio";
	src: string;
	alt: string;
}

export type MediaItem = VisualMediaItem | AudioMediaItem;

export interface MediaGalleryPart {
	kind: "gallery";
	items: VisualMediaItem[];
}

/** Thumbnails shown in the grid before the last tile turns into a `+N` overflow tile. */
export const GALLERY_MAX_VISIBLE = 4;

export interface GalleryLayout {
	/** Tiles rendered in the grid. */
	visible: number;
	/** Items hidden behind the last visible tile's `+N` badge. */
	overflow: number;
	/** Grid columns. */
	columns: number;
}

export function galleryLayout(count: number, maxVisible = GALLERY_MAX_VISIBLE): GalleryLayout {
	const cap = Math.max(1, maxVisible);
	const visible = Math.min(Math.max(count, 0), cap);
	const overflow = Math.max(count - visible, 0);
	const columns = visible <= 1 ? 1 : visible === 3 ? 3 : 2;
	return { visible, overflow, columns };
}

/**
 * Turn an `image` block (or any block whose source media type is `video/*` or
 * `audio/*`) into a media item. Returns null when the block has no renderable
 * source.
 */
export function mediaItemFromBlock(block: Record<string, unknown>): MediaItem | null {
	const source = block.source as Record<string, unknown> | undefined;
	if (!source || typeof source !== "object") return null;
	const mediaType = typeof source.media_type === "string" ? source.media_type : "";
	const isVideo = mediaType.startsWith("video/");
	const isAudio = mediaType.startsWith("audio/");
	if (block.type !== "image" && !isVideo && !isAudio) return null;
	const kind: MediaItem["kind"] = isVideo ? "video" : isAudio ? "audio" : "image";
	const alt =
		typeof block.description === "string" && block.description
			? block.description
			: typeof block.title === "string" && block.title
				? block.title
				: kind;
	if (source.type === "base64" && typeof source.data === "string") {
		const media = mediaType || "image/png";
		return { kind, src: `data:${media};base64,${source.data}`, alt };
	}
	if (source.type === "file_ref" && typeof source.file_id === "string") {
		return { kind, src: fileDownloadPath(source.file_id), alt };
	}
	return null;
}

/**
 * Media the agent showed with a reply (#458): the validated
 * `metadata.inline_media` list as display items, in order.
 */
export function mediaItemsFromMetadata(
	metadata: string | Record<string, unknown> | null | undefined,
): MediaItem[] {
	return parseInlineMedia(metadata).map((item) => ({
		kind: item.kind,
		src: inlineMediaHref(item),
		alt: item.caption || item.name,
	}));
}

function isVisualMediaItem(part: { kind: string }): part is VisualMediaItem {
	return part.kind === "image" || part.kind === "video";
}

/**
 * Collapse every run of consecutive image/video parts into one gallery part.
 * Other parts (audio included) pass through in order, so text between two
 * images splits them into two galleries and the reading order survives.
 */
export function groupMedia<T extends { kind: string }>(
	parts: readonly T[],
): Array<Exclude<T, VisualMediaItem> | MediaGalleryPart> {
	const out: Array<Exclude<T, VisualMediaItem> | MediaGalleryPart> = [];
	for (const part of parts) {
		if (isVisualMediaItem(part)) {
			const prev = out[out.length - 1];
			const item: VisualMediaItem = { kind: part.kind, src: part.src, alt: part.alt };
			if (prev && prev.kind === "gallery") (prev as MediaGalleryPart).items.push(item);
			else out.push({ kind: "gallery", items: [item] });
		} else {
			out.push(part as Exclude<T, VisualMediaItem>);
		}
	}
	return out;
}

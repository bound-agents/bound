/**
 * Image previews in tool results and multi-image layout (#627).
 *
 * An image read (`boundless_read` / `bms_read` on a PNG, JPEG, …) returns a
 * `file_ref` image block in its tool_result. ChatView fetches those bytes
 * through the same out-of-band path shown media uses (inline-media.ts) and
 * MessageBlock finds the preview by file id. Several images in one message lay
 * out side by side when the stripe is wide enough, stacked otherwise.
 */
import type { ContentBlock } from "@bound/llm";
import type { Message } from "@bound/shared";
import { parseMessageContent } from "./message-text";

export interface ToolResultImage {
	file_id: string;
	/** Caption text: the block's description, else `image`. */
	label: string;
}

/** `file_ref` image blocks in a tool_result's content; empty for every other row. */
export function toolResultImages(message: Pick<Message, "role" | "content">): ToolResultImage[] {
	if (message.role !== "tool_result") return [];
	const parsed = parseMessageContent<ContentBlock>(message.content);
	if (typeof parsed === "string") return [];
	const out: ToolResultImage[] = [];
	for (const block of parsed) {
		if (block.type !== "image") continue;
		const source = (block as { source?: { type?: string; file_id?: unknown } }).source;
		if (source?.type !== "file_ref" || typeof source.file_id !== "string") continue;
		const description = (block as { description?: unknown }).description;
		out.push({
			file_id: source.file_id,
			label: typeof description === "string" && description.trim() !== "" ? description : "image",
		});
	}
	return out;
}

/** Columns between two side-by-side images. */
export const IMAGE_GALLERY_GAP = 2;

/**
 * Group image widths (in cells) into rows that fit `width`: greedy, in
 * order, at least one image per row. Returns item indices per row.
 */
export function layoutImageRows(widths: readonly number[], width: number): number[][] {
	const rows: number[][] = [];
	let current: number[] = [];
	let used = 0;
	widths.forEach((w, i) => {
		const need = current.length === 0 ? w : used + IMAGE_GALLERY_GAP + w;
		if (current.length > 0 && need > width) {
			rows.push(current);
			current = [i];
			used = w;
			return;
		}
		current.push(i);
		used = need;
	});
	if (current.length > 0) rows.push(current);
	return rows;
}

/** Caption for image `index` of `total`: indices only when there is more than one. */
export function imageCaption(label: string, index: number, total: number): string {
	return total > 1 ? `[${index + 1}/${total}] ${label}` : `[${label}]`;
}

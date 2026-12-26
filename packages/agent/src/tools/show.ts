/**
 * `show`: present images, video, and audio to the user inline with the reply
 * (#458).
 *
 * Each item is a sandbox file path or an http(s) URL. File bytes are copied
 * into the `files` table under `shown-media/<id>/<name>` (a snapshot, so a
 * later edit of the source file never changes what an old reply shows), and
 * the item is staged for this thread. The loop attaches staged items to the
 * turn's final assistant row; the web UI and boundless render them after the
 * reply text. The model sees only this tool's text confirmation — the media
 * never replays into context.
 */
import { randomUUID } from "node:crypto";
import { findThreadOwnerId, insertRow } from "@bound/core";
import {
	type InlineMediaItem,
	inlineMediaKind,
	isHttpUrl,
	MAX_FILE_STORAGE_BYTES,
	MAX_INLINE_MEDIA_CAPTION_LENGTH,
	MAX_INLINE_MEDIA_ITEMS,
	mediaTypeFromPath,
} from "@bound/shared";
import { z } from "zod";
import { peekStagedInlineMedia, stageInlineMedia } from "../inline-media-staging.js";
import type { RegisteredTool, ToolContext } from "../types";
import { defineToolSchema } from "./tool-schema";

const DEFAULT_CWD = "/home/user";

const itemSchema = z.object({
	path: z
		.string()
		.optional()
		.describe(
			"Sandbox file path (absolute, or relative to /home/user). Set exactly one of path/url.",
		),
	url: z.string().optional().describe("http(s) URL of the media. Set exactly one of path/url."),
	caption: z.string().optional().describe("Short caption shown under the media."),
	media_type: z
		.string()
		.optional()
		.describe(
			"IANA media type (image/*, video/*, audio/*). Only needed when the extension does not identify it.",
		),
});

const showSchema = z.object({
	items: z
		.array(itemSchema)
		.min(1)
		.max(MAX_INLINE_MEDIA_ITEMS)
		.describe("Media to show, in display order."),
});

type ShowItemInput = z.infer<typeof itemSchema>;

function basename(path: string): string {
	const bare = path.split(/[?#]/, 1)[0] ?? path;
	const trimmed = bare.replace(/\/+$/, "");
	return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "media";
}

function resolveMediaType(input: ShowItemInput, source: string): string | Error {
	if (input.media_type) {
		if (!inlineMediaKind(input.media_type)) {
			return new Error(`media_type ${input.media_type} is not an image, video, or audio type`);
		}
		return input.media_type.split(";", 1)[0]?.trim().toLowerCase() ?? input.media_type;
	}
	const detected = mediaTypeFromPath(source);
	if (!detected) {
		return new Error(
			`cannot tell the media type of ${source}; pass media_type (image/*, video/*, or audio/*)`,
		);
	}
	return detected;
}

function caption(input: ShowItemInput): string | undefined {
	const text = input.caption?.trim();
	return text ? text.slice(0, MAX_INLINE_MEDIA_CAPTION_LENGTH) : undefined;
}

export function createShowTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"show",
		"Show images, videos, or audio to the user inline as part of your reply. Each item is a sandbox file path or an http(s) URL. The media appears after your reply text, in order; you do not see it again in context. Call it before writing the reply that refers to the media.",
		showSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Each call stages (and for paths, copies) more media.
		idempotent: false,
		execute: async (raw: Record<string, unknown>) => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const { items } = parsed.value;
			const threadId = ctx.threadId;
			if (!threadId) return "Error: show needs a thread to attach media to.";

			const room = MAX_INLINE_MEDIA_ITEMS - peekStagedInlineMedia(threadId).length;
			if (items.length > room) {
				return `Error: a reply can show at most ${MAX_INLINE_MEDIA_ITEMS} items; ${Math.max(0, room)} slot(s) left this turn.`;
			}

			// Validate and read everything before persisting anything, so a bad
			// item fails the whole call without leaving orphaned file rows.
			const prepared: Array<{ item: InlineMediaItem; bytes?: Uint8Array; path?: string }> = [];
			for (const [index, input] of items.entries()) {
				const label = `item ${index + 1}`;
				if ((input.path ? 1 : 0) + (input.url ? 1 : 0) !== 1) {
					return `Error: ${label}: set exactly one of path or url.`;
				}
				if (input.url) {
					if (!isHttpUrl(input.url)) return `Error: ${label}: url must be an absolute http(s) URL.`;
					const pathname = new URL(input.url).pathname;
					const mediaType = resolveMediaType(input, pathname);
					if (mediaType instanceof Error) return `Error: ${label}: ${mediaType.message}`;
					const kind = inlineMediaKind(mediaType);
					if (!kind) return `Error: ${label}: unsupported media type ${mediaType}.`;
					prepared.push({
						item: {
							kind,
							media_type: mediaType,
							name: basename(pathname),
							url: input.url,
							...(caption(input) ? { caption: caption(input) } : {}),
						},
					});
					continue;
				}
				const fs = ctx.fs;
				if (!fs) return "Error: no sandbox filesystem is available to read media from.";
				const path = fs.resolvePath(DEFAULT_CWD, input.path as string);
				const mediaType = resolveMediaType(input, path);
				if (mediaType instanceof Error) return `Error: ${label}: ${mediaType.message}`;
				const kind = inlineMediaKind(mediaType);
				if (!kind) return `Error: ${label}: unsupported media type ${mediaType}.`;
				let bytes: Uint8Array;
				try {
					const stat = await fs.stat(path);
					if (stat.isDirectory) return `Error: ${label}: ${path} is a directory.`;
					bytes = await fs.readFileBuffer(path);
				} catch {
					return `Error: ${label}: file not found: ${path}`;
				}
				if (bytes.byteLength === 0) return `Error: ${label}: ${path} is empty.`;
				if (bytes.byteLength > MAX_FILE_STORAGE_BYTES) {
					return `Error: ${label}: ${path} is ${bytes.byteLength} bytes; the limit is ${MAX_FILE_STORAGE_BYTES}.`;
				}
				prepared.push({
					item: {
						kind,
						media_type: mediaType,
						name: basename(path),
						...(caption(input) ? { caption: caption(input) } : {}),
					},
					bytes,
					path,
				});
			}

			const createdBy = findThreadOwnerId(ctx.db, threadId);
			const staged: InlineMediaItem[] = [];
			for (const entry of prepared) {
				if (!entry.bytes) {
					staged.push(entry.item);
					continue;
				}
				const id = randomUUID();
				const now = new Date().toISOString();
				insertRow(
					ctx.db,
					"files",
					{
						id,
						path: `shown-media/${id}/${entry.item.name}`,
						content: Buffer.from(entry.bytes).toString("base64"),
						is_binary: 1,
						size_bytes: entry.bytes.byteLength,
						created_at: now,
						modified_at: now,
						deleted: 0,
						created_by: createdBy,
						host_origin: ctx.siteId,
					},
					ctx.siteId,
				);
				staged.push({ ...entry.item, file_id: id });
			}
			stageInlineMedia(threadId, staged);

			const lines = staged.map(
				(item, i) =>
					`- ${item.kind} ${item.name}${prepared[i]?.path ? ` (${prepared[i]?.path})` : item.url ? ` (${item.url})` : ""}`,
			);
			return `Showing ${staged.length} item(s) to the user after your reply:\n${lines.join("\n")}`;
		},
	};
}

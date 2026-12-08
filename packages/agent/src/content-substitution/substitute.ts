/**
 * Stage 5b content-block substitution. See `index.ts` for the
 * architectural rationale and post-condition contract.
 */

import type { Database } from "bun:sqlite";
import type { BackendCapabilities, LLMMessage } from "@bound/llm";
import {
	PROVIDER_IMAGE_BASE64_MAX_BYTES,
	PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES,
} from "@bound/llm";

/**
 * Aggregate inline-image budget shared across every message of ONE request.
 * Callers walk the assembled history newest-to-oldest and pass the same
 * object to each call, so the most recent images stay inline and older ones
 * degrade to placeholders once the budget is spent. Mutated in place.
 */
export interface InlineImageBudget {
	/** Base64 bytes still available for inline images in this request. */
	remainingBytes: number;
	/** Images admitted so far. The first (newest) one is always admitted. */
	admitted: number;
}

export function createInlineImageBudget(
	maxTotalImageBase64Bytes: number = PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES,
): InlineImageBudget {
	return { remainingBytes: maxTotalImageBase64Bytes, admitted: 0 };
}

/**
 * Charge one image against the budget. The newest image is admitted even when
 * it alone exceeds the aggregate cap (the per-image cap already bounds it), so
 * a single large screenshot keeps its existing behavior.
 */
function admitImage(budget: InlineImageBudget | undefined, base64Bytes: number): boolean {
	if (!budget) return true;
	if (budget.admitted > 0 && base64Bytes > budget.remainingBytes) return false;
	budget.admitted++;
	budget.remainingBytes -= base64Bytes;
	return true;
}

function budgetPlaceholder(
	description: string,
	base64Bytes: number,
): {
	type: "text";
	text: string;
} {
	return {
		type: "text",
		text: `[Image omitted to stay within request size limit: ${description} (${base64Bytes} bytes base64)]`,
	};
}

export interface SubstituteUnsupportedBlocksParams {
	msg: LLMMessage;
	targetCapabilities: BackendCapabilities;
	/** DB handle for resolving `file_ref` source blocks. */
	db: Database;
	/**
	 * Request-wide inline-image budget. Omitted → only the per-image cap
	 * applies. Images within a message are charged last-to-first, matching the
	 * caller's newest-first walk across messages.
	 */
	imageBudget?: InlineImageBudget;
}

export function substituteUnsupportedBlocks(params: SubstituteUnsupportedBlocksParams): LLMMessage {
	const { msg, targetCapabilities, db, imageBudget } = params;

	// Try to parse content as ContentBlock[] (may be a JSON string or already an array).
	let blocks: Array<{ type: string; [key: string]: unknown }> | null = null;
	if (Array.isArray(msg.content)) {
		blocks = msg.content as Array<{ type: string; [key: string]: unknown }>;
	} else if (typeof msg.content === "string") {
		try {
			const parsed = JSON.parse(msg.content);
			if (Array.isArray(parsed)) blocks = parsed;
		} catch {
			// Not JSON — plain text, no block substitution needed.
		}
	}

	if (!blocks) return msg;

	const hasImage = blocks.some((b) => b.type === "image");
	const hasDocument = blocks.some((b) => b.type === "document");
	if (!hasImage && !hasDocument) return msg;

	const substituteBlock = (block: { type: string; [key: string]: unknown }) => {
		if (block.type === "image" && !targetCapabilities.vision) {
			const description = typeof block.description === "string" ? block.description : "image";
			return { type: "text" as const, text: `[Image: ${description}]` };
		}

		if (block.type === "document") {
			const source = block.source as
				{ type?: string; file_id?: string; data?: string; media_type?: string } | undefined;

			// Video/audio attachments (#486) persist as document blocks so the web
			// gallery can play them. No configured backend accepts them as file
			// parts, and one rejected part would fail every later turn that
			// replays the row, so the model always sees the text representation.
			const mediaType = (source?.media_type ?? "").toLowerCase();
			if (mediaType.startsWith("video/") || mediaType.startsWith("audio/")) {
				const label = typeof block.title === "string" && block.title ? block.title : mediaType;
				return {
					type: "text" as const,
					text:
						typeof block.text_representation === "string" && block.text_representation
							? block.text_representation
							: `[${mediaType.startsWith("video/") ? "Video" : "Audio"} attachment: ${label}]`,
				};
			}

			// base64 documents pass through as-is.
			if (source?.type === "base64") {
				return block;
			}

			// file_ref documents: resolve from files table.
			if (source?.type === "file_ref" && source.file_id) {
				const fileRow = db
					.query("SELECT content, is_binary FROM files WHERE id = ? AND deleted = 0")
					.get(source.file_id) as { content: string | null; is_binary: number } | null;

				if (fileRow?.content) {
					return {
						type: "document" as const,
						source: {
							type: "base64" as const,
							media_type: source.media_type ?? "application/octet-stream",
							data: fileRow.content,
						},
						text_representation:
							typeof block.text_representation === "string"
								? (block.text_representation as string)
								: undefined,
						title: typeof block.title === "string" ? (block.title as string) : undefined,
						filename: typeof block.filename === "string" ? (block.filename as string) : undefined,
					};
				}
			}

			// Fall back to text_representation, else a stub.
			const textRep =
				typeof block.text_representation === "string"
					? block.text_representation
					: "[Document: content unavailable]";
			return { type: "text" as const, text: textRep };
		}

		// Handle file_ref image sources that need DB lookup.
		if (block.type === "image" && targetCapabilities.vision) {
			const source = block.source as
				{ type?: string; file_id?: string; data?: string; media_type?: string } | undefined;
			// Oversized inline base64 (legacy rows that predate the file_ref
			// rewrite): same provider cap applies — degrade instead of shipping
			// a payload the API is guaranteed to reject.
			if (
				source?.type === "base64" &&
				typeof source.data === "string" &&
				source.data.length > PROVIDER_IMAGE_BASE64_MAX_BYTES
			) {
				const description = typeof block.description === "string" ? block.description : "image";
				return {
					type: "text" as const,
					text: `[Image omitted: ${description} — ${source.data.length} bytes base64 exceeds the provider 5 MB image limit]`,
				};
			}
			if (source?.type === "base64" && typeof source.data === "string") {
				if (!admitImage(imageBudget, source.data.length)) {
					const description = typeof block.description === "string" ? block.description : "image";
					return budgetPlaceholder(description, source.data.length);
				}
				return block;
			}
			if (source?.type === "file_ref" && source.file_id) {
				const fileRow = db
					.query("SELECT content, is_binary FROM files WHERE id = ? AND deleted = 0")
					.get(source.file_id) as { content: string | null; is_binary: number } | null;

				if (!fileRow?.content) {
					return {
						type: "text" as const,
						text: `[Image file unavailable: ${source.file_id}]`,
					};
				}
				// Provider image cap guard: Anthropic rejects the WHOLE request when
				// any single image's base64 exceeds 5 MB (5,242,880 bytes, measured
				// on the encoded string — files.content stores base64, so length is
				// the exact number the API checks). One oversized image persisted
				// into history would otherwise wedge its thread permanently: every
				// subsequent turn re-hydrates the same block and dies at the same
				// validation. Degrade to a labeled placeholder instead.
				if (fileRow.content.length > PROVIDER_IMAGE_BASE64_MAX_BYTES) {
					const description = typeof block.description === "string" ? block.description : "image";
					return {
						type: "text" as const,
						text: `[Image omitted: ${description} — ${fileRow.content.length} bytes base64 exceeds the provider 5 MB image limit]`,
					};
				}
				if (!admitImage(imageBudget, fileRow.content.length)) {
					const description = typeof block.description === "string" ? block.description : "image";
					return budgetPlaceholder(description, fileRow.content.length);
				}
				const mediaType = (source.media_type ?? "image/jpeg") as
					"image/jpeg" | "image/png" | "image/gif" | "image/webp";
				return {
					type: "image" as const,
					source: {
						type: "base64" as const,
						media_type: mediaType,
						data: fileRow.content,
					},
					description: block.description,
				};
			}
		}

		return block;
	};

	// Last-to-first so the request-wide image budget favors the newest images.
	const substituted = new Array<unknown>(blocks.length);
	for (let i = blocks.length - 1; i >= 0; i--) substituted[i] = substituteBlock(blocks[i]);

	return { ...msg, content: substituted as LLMMessage["content"] };
}

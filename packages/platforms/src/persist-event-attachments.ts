/**
 * #506: connector image attachments must never be persisted as inline base64.
 *
 * Connectors (Discord, Telegram) download small image attachments and carry
 * them on the event data as `{ type: "image", source: { type: "base64", ... } }`
 * because the in-process MCP server has no database handle. The registry is
 * the first layer that does, so it rewrites every such block before the event
 * lands in `durable_work` (leader-local `connector_intake`) or `messages`
 * (hub-relay developer message): the bytes go to the `files` table through the
 * change-log outbox, and the block's source becomes
 * `{ type: "file_ref", file_id, media_type }` — the same shape the web prompt
 * path and `tool-result-images.ts` produce, which Stage 5b content
 * substitution hydrates at inference time.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { findFileById, insertRow } from "@bound/core";

type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

interface InlineImageBlock {
	type: "image";
	source: { type: "base64"; media_type?: string; data: string };
	[key: string]: unknown;
}

function isInlineImageBlock(value: unknown): value is InlineImageBlock {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	if (v.type !== "image") return false;
	return hasInlineBase64Source(v);
}

/**
 * #1121: a small non-image connector attachment (PDF, CSV, log, JSON, ...)
 * carried inline as `{ type: "file", filename, size, media_type?, source: { type: "base64", data } }`.
 */
interface InlineFileBlock {
	type: "file";
	source: { type: "base64"; data: string };
	[key: string]: unknown;
}

function isInlineFileBlock(value: unknown): value is InlineFileBlock {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	if (v.type !== "file") return false;
	return hasInlineBase64Source(v);
}

function hasInlineBase64Source(v: Record<string, unknown>): boolean {
	const source = v.source as Record<string, unknown> | undefined;
	return (
		source !== undefined &&
		source !== null &&
		source.type === "base64" &&
		typeof source.data === "string" &&
		source.data.length > 0
	);
}

/**
 * Deterministic UUID-shaped id derived from an event's idempotency scope and
 * the block's position. A crash-replayed event re-derives the same id, so the
 * replay neither duplicates the files row nor leaves an orphan behind.
 */
export function deterministicId(scope: string, position: number): string {
	const hex = createHash("sha256").update(`${scope}#${position}`).digest("hex");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		`5${hex.slice(13, 16)}`,
		((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20),
		hex.slice(20, 32),
	].join("-");
}

/**
 * Return a copy of `data` with every inline-base64 image block (at any depth —
 * `attachments`, `target_message.attachments`, …) replaced by a `file_ref`
 * image block whose bytes were written to `files`, and every inline-base64
 * `file` block (#1121) replaced by `{ type: "file", file_id, path, filename,
 * media_type?, size }`, where `path` is where the workspace loads the row.
 * Returns the original reference when nothing needed rewriting.
 *
 * `scope` must be stable per event (the intake idempotency key) so replays map
 * onto the same file ids. `createdBy` is the delivery thread's owner (#865).
 */
export function persistEventImageAttachments<T>(
	db: Database,
	siteId: string,
	data: T,
	scope: string,
	createdBy: string | null,
): T {
	let position = 0;
	let changed = false;

	/** Write the bytes to `files` once per derived id; returns the id and stored path. */
	const persist = (base64: string, filename: string): { fileId: string; path: string } => {
		const fileId = deterministicId(scope, position++);
		const path = `connector-attachment/${fileId}/${filename.slice(0, 200)}`;
		if (!findFileById(db, fileId)) {
			const now = new Date().toISOString();
			insertRow(
				db,
				"files",
				{
					id: fileId,
					path,
					content: base64,
					is_binary: 1,
					size_bytes: base64.length,
					created_at: now,
					modified_at: now,
					deleted: 0,
					created_by: createdBy,
					host_origin: siteId,
				},
				siteId,
			);
		}
		changed = true;
		return { fileId, path };
	};

	const walk = (value: unknown): unknown => {
		if (Array.isArray(value)) {
			let localChange = false;
			const out = value.map((item) => {
				const next = walk(item);
				if (next !== item) localChange = true;
				return next;
			});
			return localChange ? out : value;
		}
		if (value === null || typeof value !== "object") return value;

		if (isInlineImageBlock(value)) {
			const { source, ...rest } = value;
			const filename = typeof rest.filename === "string" ? rest.filename : "image";
			const { fileId } = persist(source.data, filename);
			return {
				...rest,
				type: "image",
				source: {
					type: "file_ref",
					file_id: fileId,
					media_type: source.media_type as ImageMediaType | undefined,
				},
			};
		}

		if (isInlineFileBlock(value)) {
			const { source, ...rest } = value;
			const filename = typeof rest.filename === "string" ? rest.filename : "attachment";
			const { fileId, path } = persist(source.data, filename);
			return {
				...rest,
				type: "file",
				file_id: fileId,
				path: `/${path}`,
			};
		}

		const obj = value as Record<string, unknown>;
		let localChange = false;
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(obj)) {
			const next = walk(child);
			if (next !== child) localChange = true;
			out[key] = next;
		}
		return localChange ? out : value;
	};

	const result = walk(data) as T;
	return changed ? result : data;
}

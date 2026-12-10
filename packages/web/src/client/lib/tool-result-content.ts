/**
 * Display projection of a persisted `tool_result` message's `content`.
 *
 * Tools that return structured content (boundless file/shell tools, MCP tools
 * with images) persist a JSON-serialized `ContentBlock[]` (see
 * packages/llm/src/types.ts). Rendering that string raw dumps
 * `[{"type":"text","text":"..."}]` into the transcript. This module turns it
 * into display parts the web UI can render directly:
 *
 * - agent-facing metadata blocks are dropped — the `[boundless]` /
 *   `[boundless:mcp]` provenance tag and the `<subtree-context` directory
 *   guidance a read appends — mirroring boundless's
 *   `withoutBoundlessProvenance` (packages/less/src/tui/util/transcript.ts);
 * - the trailing `[duration: N.NNNs]` block the dispatch layer appends
 *   (`appendToolDuration` in @bound/shared/strings) becomes a separate
 *   `duration` hint instead of a body line;
 * - consecutive text blocks join with `\n` into one text part;
 * - `image` blocks become an inline image source (data URI or files-table
 *   download URL), and `document` blocks become a short label — never raw
 *   base64 or JSON.
 *
 * Anything that is not a recognizable block array — plain text, a tool that
 * returned `[1, 2, 3]` or `[{"id": 1}]`, a truncated array — passes through
 * unchanged as a single text part.
 */

import {
	isShellDisplayToolName,
	parseShellOutput,
	type ShellOutputDisplay,
} from "@bound/shared/shell-output";
import { parseToolGuard, type ToolGuardVerdict } from "@bound/shared/tool-guard";
import { type MediaItem, mediaItemFromBlock } from "./media-gallery";

type ToolResultPart =
	{ kind: "text"; text: string } | MediaItem | { kind: "attachment"; label: string };

export interface ToolResultDisplay {
	parts: ToolResultPart[];
	/** The `[duration: …]` footer value (e.g. `0.665s`) when the result carried one. */
	duration: string | null;
	/**
	 * Shell tools only (#534): the result's streams with the model-facing
	 * `Exit code:` / `stdout:` / `stderr:` chrome removed. Set only when a
	 * shell tool name was passed and the body is text-only.
	 */
	shell?: ShellOutputDisplay;
	/**
	 * Set when the whole text body is a tool-guard verdict (#581): a guard
	 * (db-guard, shell complexity, …) refused the call before it ran. Renders
	 * as a distinct guard banner rather than a raw error body.
	 */
	guard?: ToolGuardVerdict;
}

const BLOCK_TYPES = new Set(["text", "image", "document"]);
const PROVENANCE_PREFIXES = ["[boundless]", "[boundless:mcp]", "<subtree-context"];
const DURATION_MARKER_RE = /^\[duration: (\d+(?:\.\d+)?s)\]$/;
const DURATION_SUFFIX_RE = /\n\n\[duration: (\d+(?:\.\d+)?s)\]$/;

type Block = Record<string, unknown> & { type: string };

function isBlock(value: unknown): value is Block {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const type = (value as { type?: unknown }).type;
	if (typeof type !== "string" || !BLOCK_TYPES.has(type)) return false;
	if (type === "text") return typeof (value as { text?: unknown }).text === "string";
	return true;
}

/** Parse `content` as a `ContentBlock[]`; null when it is anything else. */
function parseBlocks(content: string): Block[] | null {
	if (!content.trimStart().startsWith("[")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed) || parsed.length === 0) return null;
	return parsed.every(isBlock) ? parsed : null;
}

function isMetadataBlock(block: Block): boolean {
	if (block.type !== "text") return false;
	const text = block.text as string;
	return PROVENANCE_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function imagePart(block: Block): ToolResultPart {
	return mediaItemFromBlock(block) ?? { kind: "attachment", label: "[image]" };
}

function documentPart(block: Block): ToolResultPart {
	const video = mediaItemFromBlock(block);
	if (video) return video;
	const source = block.source as Record<string, unknown> | undefined;
	const name =
		(typeof block.title === "string" && block.title) ||
		(typeof block.filename === "string" && block.filename) ||
		"";
	const media = typeof source?.media_type === "string" ? source.media_type : "";
	const detail = [name, media].filter(Boolean).join(" · ");
	return { kind: "attachment", label: detail ? `[document: ${detail}]` : "[document]" };
}

/**
 * Project a tool_result's persisted content into display parts. Passing the
 * originating tool's name lets shell results carry a stream projection.
 */
export function parseToolResultContent(content: string, toolName?: string): ToolResultDisplay {
	const display = parseDisplay(content);
	if (!display.parts.every((p) => p.kind === "text")) return display;
	const text = display.parts.map((p) => (p as { text: string }).text).join("\n");
	const guard = parseToolGuard(text);
	if (guard) {
		display.guard = guard;
		return display;
	}
	if (toolName && isShellDisplayToolName(toolName)) {
		display.shell = parseShellOutput(text);
	}
	return display;
}

function parseDisplay(content: string): ToolResultDisplay {
	const blocks = parseBlocks(content);
	if (!blocks) {
		const suffix = DURATION_SUFFIX_RE.exec(content);
		if (suffix) {
			return {
				parts: [{ kind: "text", text: content.slice(0, suffix.index) }],
				duration: suffix[1],
			};
		}
		return { parts: [{ kind: "text", text: content }], duration: null };
	}

	let body = blocks;
	let duration: string | null = null;
	const last = body[body.length - 1];
	const marker = last.type === "text" ? DURATION_MARKER_RE.exec(last.text as string) : null;
	if (marker) {
		duration = marker[1];
		body = body.slice(0, -1);
	}
	// Hide metadata only when something operator-visible remains (as boundless does).
	const visible = body.filter((block) => !isMetadataBlock(block));
	if (visible.length > 0) body = visible;

	const parts: ToolResultPart[] = [];
	for (const block of body) {
		if (block.type === "text") {
			const prev = parts[parts.length - 1];
			if (prev?.kind === "text") prev.text = `${prev.text}\n${block.text as string}`;
			else parts.push({ kind: "text", text: block.text as string });
		} else if (block.type === "image") {
			parts.push(imagePart(block));
		} else {
			parts.push(documentPart(block));
		}
	}
	return { parts, duration };
}

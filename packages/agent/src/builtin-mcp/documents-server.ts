/**
 * Built-in document viewer MCP App server (#167a).
 *
 * Runs in-process inside the daemon (no subprocess, no BMS VM) and is reached
 * over an SDK `InMemoryTransport`, so it presents to the agent and the web UI
 * like any other connected MCP server while staying out of the agent's reach:
 * the server is code, its entry is injected by the effective-config merge, and
 * no config file or `bms-mcp` command can define, replace, or remove it.
 *
 * Documents come from the agent VFS only (never host paths), read through a
 * late-bound {@link DocumentSource}. Scroll and highlight targets are hashline
 * `LINE:HASH` anchors — the same anchors the VFS `read` tool emits and the edit
 * tools consume — resolved with the shared drift-tolerant matcher.
 */

import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	computeLineHash,
	DOCUMENT_VIEWER_RESOURCE_URI,
	formatWithHashes,
	type HashlineLine,
	resolveAnchorRange,
} from "@bound/shared";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DOCUMENT_VIEWER_HTML } from "./document-viewer-html";

/** MIME type the MCP Apps extension assigns to app HTML resources. */
export const MCP_APP_HTML_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * Largest document the server opens, in UTF-16 code units (64 MiB). The viewer
 * never receives a whole document: it loads one page at a time (#555).
 */
export const MAX_DOCUMENT_CHARS = 64 * 1024 * 1024;

/** Lines per viewer page when the caller sets no `limit`. */
export const DEFAULT_PAGE_LINES = 500;

/** Largest `limit` a page request accepts. */
export const MAX_PAGE_LINES = 2000;

/** Text budget of one page, in UTF-16 code units; a page always holds at least one line. */
export const MAX_PAGE_CHARS = 128 * 1024;

/** Lines of the focused range echoed back to the model in hashline form. */
const MAX_EXCERPT_LINES = 40;

/** App-only tool the viewer calls to load (and page through) a document. */
export const READ_DOCUMENT_PAGE_TOOL = "read_document_page";

/** Read access to the agent VFS; `null` until the sandbox VFS is ready. */
export interface DocumentSource {
	readFile(path: string): Promise<string>;
}

/** A resolved inclusive 1-based line range. */
interface DocumentRange {
	startLine: number;
	endLine: number;
}

/** The page of lines a payload carries. */
export interface DocumentWindow extends DocumentRange {
	/** Page size the window was cut with (the next page starts at `endLine + 1`). */
	limit: number;
}

/** Viewer payload (`structuredContent` of `read_document_page`): one page of a document. */
export interface DocumentViewPayload {
	path: string;
	lineCount: number;
	window: DocumentWindow;
	lines: HashlineLine[];
	focus: DocumentRange | null;
	highlights: DocumentRange[];
}

/** Arguments both tools accept. */
export interface DocumentViewArgs {
	path: string;
	start?: string;
	end?: string;
	highlights?: Array<{ start: string; end?: string }>;
	offset?: number;
	limit?: number;
}

const anchorSchema = z
	.string()
	.min(1)
	.describe('Hashline anchor "LINE:HASH" from a VFS read (e.g. "12:a3f1"), or a bare HASH');

const rangeSchema = z.object({
	start: anchorSchema,
	end: anchorSchema.optional().describe("Last line of the range; defaults to start"),
});

const documentArgsSchema = z.object({
	path: z.string().min(1).describe("Absolute VFS path, e.g. /home/user/notes.md"),
	start: anchorSchema.optional().describe("First line to scroll to"),
	end: anchorSchema.optional().describe("Last line of the focused range"),
	highlights: z.array(rangeSchema).max(64).optional().describe("Ranges to highlight"),
	offset: z
		.number()
		.int()
		.min(1)
		.optional()
		.describe("First line of the page to show; defaults to the page around the focus"),
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_PAGE_LINES)
		.optional()
		.describe(`Lines per page (default ${DEFAULT_PAGE_LINES})`),
});

function textResult(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], ...(isError && { isError: true }) };
}

function normalizePath(path: string): string | null {
	const trimmed = path.trim();
	if (!trimmed.startsWith("/")) return null;
	if (trimmed.split("/").includes("..")) return null;
	return trimmed;
}

/** Same line split as the hashline helpers: a trailing newline adds no line. */
function splitLines(content: string): string[] {
	if (content === "") return [];
	const body = content.endsWith("\n") ? content.slice(0, -1) : content;
	return body.split("\n");
}

/**
 * Cut the page to show: an explicit `offset` wins; otherwise the page opens a
 * quarter-page above the focus so it lands in view; otherwise line 1. The page
 * stops early once its text passes {@link MAX_PAGE_CHARS}.
 */
function cutWindow(
	lines: readonly string[],
	focus: DocumentRange | null,
	offset: number | undefined,
	limit: number,
): DocumentWindow {
	const lineCount = lines.length;
	if (lineCount === 0) return { startLine: 1, endLine: 0, limit };
	let startLine: number;
	if (offset !== undefined) startLine = offset;
	else if (focus) startLine = focus.startLine - Math.floor(limit / 4);
	else startLine = 1;
	startLine = Math.min(Math.max(1, startLine), lineCount);
	const last = Math.min(lineCount, startLine + limit - 1);
	let endLine = startLine;
	let chars = lines[startLine - 1]?.length ?? 0;
	while (endLine < last) {
		const next = lines[endLine]?.length ?? 0;
		if (chars + next > MAX_PAGE_CHARS) break;
		chars += next;
		endLine++;
	}
	return { startLine, endLine, limit };
}

/**
 * Build one page of a document: the payload the viewer renders plus a compact
 * model-facing summary with the focused lines in hashline form.
 */
export async function buildDocumentView(
	source: DocumentSource | null,
	args: DocumentViewArgs,
): Promise<
	{ ok: true; payload: DocumentViewPayload; summary: string } | { ok: false; error: string }
> {
	if (!source) {
		return { ok: false, error: "The VFS is not ready on this host yet; retry shortly." };
	}
	const path = normalizePath(args.path);
	if (!path) {
		return { ok: false, error: `Path must be an absolute VFS path without "..": ${args.path}` };
	}
	let content: string;
	try {
		content = await source.readFile(path);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: `Cannot read ${path} from the VFS: ${message}` };
	}
	if (content.length > MAX_DOCUMENT_CHARS) {
		return {
			ok: false,
			error: `${path} is ${content.length} characters; the viewer opens at most ${MAX_DOCUMENT_CHARS}.`,
		};
	}

	let focus: DocumentRange | null = null;
	if (args.start !== undefined) {
		const resolved = resolveAnchorRange(content, args.start, args.end);
		if (!resolved.ok) return { ok: false, error: `Focus ${resolved.error}` };
		focus = { startLine: resolved.startLine, endLine: resolved.endLine };
	} else if (args.end !== undefined) {
		return { ok: false, error: "`end` requires `start`." };
	}

	const highlights: DocumentRange[] = [];
	for (const [i, range] of (args.highlights ?? []).entries()) {
		const resolved = resolveAnchorRange(content, range.start, range.end);
		if (!resolved.ok) return { ok: false, error: `Highlight ${i + 1}: ${resolved.error}` };
		highlights.push({ startLine: resolved.startLine, endLine: resolved.endLine });
	}
	// Scrolling follows the explicit focus, else the first highlight.
	if (!focus && highlights.length > 0) focus = { ...highlights[0] };

	const all = splitLines(content);
	const limit = Math.min(Math.max(1, args.limit ?? DEFAULT_PAGE_LINES), MAX_PAGE_LINES);
	const window = cutWindow(all, focus, args.offset, limit);
	const lines: HashlineLine[] = [];
	for (let n = window.startLine; n <= window.endLine; n++) {
		const text = all[n - 1] ?? "";
		lines.push({ line: n, hash: computeLineHash(text), text });
	}
	const payload: DocumentViewPayload = {
		path,
		lineCount: all.length,
		window,
		lines,
		focus,
		highlights,
	};

	const parts = [`Showing ${path} (${all.length} lines) in the document viewer.`];
	if (all.length > 0 && (window.startLine > 1 || window.endLine < all.length)) {
		parts.push(`The viewer page holds lines ${window.startLine}-${window.endLine}.`);
	}
	if (focus) parts.push(`Scrolled to lines ${focus.startLine}-${focus.endLine}.`);
	if (highlights.length > 0) {
		parts.push(`Highlighted ${highlights.map((h) => `${h.startLine}-${h.endLine}`).join(", ")}.`);
	}
	if (focus) {
		const count = Math.min(focus.endLine - focus.startLine + 1, MAX_EXCERPT_LINES);
		parts.push(`Focused lines:\n${formatWithHashes(content, focus.startLine, count)}`);
	}
	return { ok: true, payload, summary: parts.join(" ") };
}

/** Build one in-process document viewer server instance. */
export function createDocumentsMcpServer(deps: {
	getSource: () => DocumentSource | null;
	version?: string;
}): McpServer {
	const server = new McpServer(
		{ name: BUILTIN_DOCUMENTS_SERVER_NAME, version: deps.version ?? "1.0.0" },
		{
			instructions:
				"Built-in document viewer. `show_document` opens a VFS file in the user's web UI and " +
				"scrolls to / highlights line ranges addressed by hashline LINE:HASH anchors from a VFS read. " +
				"A later call for the same path updates the viewer already open in the thread.",
		},
	);

	server.registerResource(
		"document-viewer",
		DOCUMENT_VIEWER_RESOURCE_URI,
		{
			title: "Document viewer",
			description: "Renders a VFS document with hashline-anchored scroll and highlight.",
			mimeType: MCP_APP_HTML_MIME_TYPE,
		},
		async () => ({
			contents: [
				{
					uri: DOCUMENT_VIEWER_RESOURCE_URI,
					mimeType: MCP_APP_HTML_MIME_TYPE,
					text: DOCUMENT_VIEWER_HTML,
				},
			],
		}),
	);

	server.registerTool(
		"show_document",
		{
			title: "Show document",
			description:
				"Open a file from the agent VFS in the web UI document viewer. Optionally scroll to a " +
				"line range (`start`/`end`) and highlight ranges (`highlights`), each addressed by " +
				'hashline anchors ("LINE:HASH") from an earlier VFS read. Anchors tolerate line drift ' +
				"the same way edit anchors do. Large documents open one page at a time " +
				"(`offset`/`limit`); the user pages through the rest in the viewer. Calling it again " +
				"for a path already open in the thread moves that viewer's scroll and highlights in " +
				"place. Host filesystem paths are not readable.",
			inputSchema: documentArgsSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: DOCUMENT_VIEWER_RESOURCE_URI } },
		},
		async (args) => {
			const view = await buildDocumentView(deps.getSource(), args);
			if (!view.ok) return textResult(view.error, true);
			// The model gets the summary only; the viewer loads its page lines through
			// the app-only `read_document_page`, so no document text lands in the
			// persisted tool result.
			const { lines: _lines, ...located } = view.payload;
			return {
				content: [{ type: "text" as const, text: view.summary }],
				structuredContent: located as unknown as Record<string, unknown>,
			};
		},
	);

	server.registerTool(
		READ_DOCUMENT_PAGE_TOOL,
		{
			title: "Read document page",
			description:
				"Document viewer data feed: one page of a VFS document with hashline anchors, plus " +
				"resolved focus and highlight ranges. Called by the viewer app, not the model.",
			inputSchema: documentArgsSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: DOCUMENT_VIEWER_RESOURCE_URI, visibility: ["app"] } },
		},
		async (args) => {
			const view = await buildDocumentView(deps.getSource(), args);
			if (!view.ok) return textResult(view.error, true);
			return {
				content: [
					{
						type: "text" as const,
						text: `${view.payload.path} lines ${view.payload.window.startLine}-${view.payload.window.endLine} of ${view.payload.lineCount}`,
					},
				],
				structuredContent: view.payload as unknown as Record<string, unknown>,
			};
		},
	);

	return server;
}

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
	DOCUMENT_VIEWER_RESOURCE_URI,
	formatWithHashes,
	type HashlineLine,
	resolveAnchorRange,
	toHashlineLines,
} from "@bound/shared";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DOCUMENT_VIEWER_HTML } from "./document-viewer-html";

/** MIME type the MCP Apps extension assigns to app HTML resources. */
export const MCP_APP_HTML_MIME_TYPE = "text/html;profile=mcp-app";

/** Largest document the viewer loads, in UTF-16 code units (~2 MiB of text). */
export const MAX_DOCUMENT_CHARS = 2 * 1024 * 1024;

/** Lines of the focused range echoed back to the model in hashline form. */
const MAX_EXCERPT_LINES = 40;

/** Read access to the agent VFS; `null` until the sandbox VFS is ready. */
export interface DocumentSource {
	readFile(path: string): Promise<string>;
}

/** A resolved inclusive 1-based line range. */
interface DocumentRange {
	startLine: number;
	endLine: number;
}

/** `structuredContent` of a `show_document` result, consumed by the viewer. */
export interface DocumentViewPayload {
	path: string;
	lineCount: number;
	lines: HashlineLine[];
	focus: DocumentRange | null;
	highlights: DocumentRange[];
}

const anchorSchema = z
	.string()
	.min(1)
	.describe('Hashline anchor "LINE:HASH" from a VFS read (e.g. "12:a3f1"), or a bare HASH');

const rangeSchema = z.object({
	start: anchorSchema,
	end: anchorSchema.optional().describe("Last line of the range; defaults to start"),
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

/**
 * Build the `show_document` result: the payload the viewer renders plus a
 * compact model-facing summary with the focused lines in hashline form.
 */
export async function buildDocumentView(
	source: DocumentSource | null,
	args: {
		path: string;
		start?: string;
		end?: string;
		highlights?: Array<{ start: string; end?: string }>;
	},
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
			error: `${path} is ${content.length} characters; the viewer loads at most ${MAX_DOCUMENT_CHARS}.`,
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

	const lines = toHashlineLines(content);
	const payload: DocumentViewPayload = { path, lineCount: lines.length, lines, focus, highlights };

	const parts = [`Showing ${path} (${lines.length} lines) in the document viewer.`];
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
				"scrolls to / highlights line ranges addressed by hashline LINE:HASH anchors from a VFS read.",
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
				"the same way edit anchors do. Host filesystem paths are not readable.",
			inputSchema: z.object({
				path: z.string().min(1).describe("Absolute VFS path, e.g. /home/user/notes.md"),
				start: anchorSchema.optional().describe("First line to scroll to"),
				end: anchorSchema.optional().describe("Last line of the focused range"),
				highlights: z.array(rangeSchema).max(64).optional().describe("Ranges to highlight"),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: DOCUMENT_VIEWER_RESOURCE_URI } },
		},
		async (args) => {
			const view = await buildDocumentView(deps.getSource(), args);
			if (!view.ok) return textResult(view.error, true);
			return {
				content: [{ type: "text" as const, text: view.summary }],
				structuredContent: view.payload as unknown as Record<string, unknown>,
			};
		},
	);

	return server;
}

import { describe, expect, it } from "bun:test";
import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	DOCUMENT_VIEWER_RESOURCE_URI,
	formatWithHashes,
} from "@bound/shared";
import {
	buildDocumentView,
	createDocumentsMcpServer,
	DEFAULT_PAGE_LINES,
	type DocumentSource,
	type DocumentViewPayload,
	MAX_DOCUMENT_CHARS,
	MAX_PAGE_CHARS,
	MCP_APP_HTML_MIME_TYPE,
	READ_DOCUMENT_PAGE_TOOL,
} from "../builtin-mcp/documents-server";
import { MCPClient } from "../mcp-client";

const DOC = "# Title\n\nalpha\nbeta\ngamma\n";

function anchor(content: string, line: number): string {
	const row = formatWithHashes(content).split("\n")[line - 1] ?? "";
	return row.slice(0, row.indexOf("|"));
}

function source(files: Record<string, string>): DocumentSource {
	return {
		readFile: async (path) => {
			const content = files[path];
			if (content === undefined) throw new Error(`ENOENT: ${path}`);
			return content;
		},
	};
}

describe("buildDocumentView (#167a)", () => {
	const vfs = source({ "/home/user/doc.md": DOC });

	it("loads every line with its hashline anchor", async () => {
		const view = await buildDocumentView(vfs, { path: "/home/user/doc.md" });
		expect(view.ok).toBe(true);
		if (!view.ok) return;
		expect(view.payload.lineCount).toBe(5);
		expect(view.payload.lines[2]).toEqual({
			line: 3,
			hash: anchor(DOC, 3).split(":")[1] ?? "",
			text: "alpha",
		});
		expect(view.payload.focus).toBeNull();
		expect(view.payload.highlights).toEqual([]);
	});

	it("resolves focus and highlight anchors to line ranges", async () => {
		const view = await buildDocumentView(vfs, {
			path: "/home/user/doc.md",
			start: anchor(DOC, 3),
			end: anchor(DOC, 4),
			highlights: [{ start: anchor(DOC, 5) }],
		});
		expect(view.ok).toBe(true);
		if (!view.ok) return;
		expect(view.payload.focus).toEqual({ startLine: 3, endLine: 4 });
		expect(view.payload.highlights).toEqual([{ startLine: 5, endLine: 5 }]);
		expect(view.summary).toContain("Scrolled to lines 3-4");
		expect(view.summary).toContain(`${anchor(DOC, 3)}|alpha`);
	});

	it("scrolls to the first highlight when no focus is given", async () => {
		const view = await buildDocumentView(vfs, {
			path: "/home/user/doc.md",
			highlights: [{ start: anchor(DOC, 4), end: anchor(DOC, 5) }],
		});
		expect(view.ok && view.payload.focus).toEqual({ startLine: 4, endLine: 5 });
	});

	it("follows anchors after the document drifts", async () => {
		const stale = anchor(DOC, 4);
		const drifted = source({ "/d.md": `inserted\n${DOC}` });
		const view = await buildDocumentView(drifted, { path: "/d.md", start: stale });
		expect(view.ok && view.payload.focus).toEqual({ startLine: 5, endLine: 5 });
	});

	it("rejects relative and traversing paths, unreadable files, and bad anchors", async () => {
		for (const path of ["doc.md", "/home/user/../etc/passwd"]) {
			const view = await buildDocumentView(vfs, { path });
			expect(view.ok).toBe(false);
		}
		const missing = await buildDocumentView(vfs, { path: "/nope.md" });
		expect(!missing.ok && missing.error).toContain("ENOENT");
		const bad = await buildDocumentView(vfs, { path: "/home/user/doc.md", start: "3:ffff" });
		expect(bad.ok).toBe(false);
		const endOnly = await buildDocumentView(vfs, {
			path: "/home/user/doc.md",
			end: anchor(DOC, 1),
		});
		expect(endOnly.ok).toBe(false);
	});

	it("reports an unready VFS and oversized documents", async () => {
		const unready = await buildDocumentView(null, { path: "/home/user/doc.md" });
		expect(!unready.ok && unready.error).toContain("not ready");
		const big = source({ "/big.txt": "x".repeat(MAX_DOCUMENT_CHARS + 1) });
		const view = await buildDocumentView(big, { path: "/big.txt" });
		expect(view.ok).toBe(false);
	});
});

describe("buildDocumentView paging (#555)", () => {
	const LONG = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n");
	const vfs = source({ "/long.txt": LONG });

	it("opens the first page of a long document", async () => {
		const view = await buildDocumentView(vfs, { path: "/long.txt" });
		expect(view.ok).toBe(true);
		if (!view.ok) return;
		expect(view.payload.lineCount).toBe(3000);
		expect(view.payload.window).toEqual({
			startLine: 1,
			endLine: DEFAULT_PAGE_LINES,
			limit: DEFAULT_PAGE_LINES,
		});
		expect(view.payload.lines).toHaveLength(DEFAULT_PAGE_LINES);
		expect(view.payload.lines[0]?.line).toBe(1);
		expect(view.summary).toContain(`lines 1-${DEFAULT_PAGE_LINES}`);
	});

	it("honors offset and limit with true line numbers", async () => {
		const view = await buildDocumentView(vfs, { path: "/long.txt", offset: 2990, limit: 50 });
		expect(view.ok && view.payload.window).toEqual({ startLine: 2990, endLine: 3000, limit: 50 });
		expect(view.ok && view.payload.lines.map((l) => l.text)[0]).toBe("line 2990");
	});

	it("opens the page around the focus when no offset is given", async () => {
		const view = await buildDocumentView(vfs, {
			path: "/long.txt",
			start: anchor(LONG, 2000),
			limit: 100,
		});
		expect(view.ok).toBe(true);
		if (!view.ok) return;
		expect(view.payload.focus).toEqual({ startLine: 2000, endLine: 2000 });
		expect(view.payload.window).toEqual({ startLine: 1975, endLine: 2074, limit: 100 });
		expect(view.payload.lines.some((l) => l.line === 2000)).toBe(true);
	});

	it("stops a page at the character budget but keeps at least one line", async () => {
		const wide = "y".repeat(MAX_PAGE_CHARS / 2 + 1);
		const view = await buildDocumentView(source({ "/wide.txt": `${wide}\n${wide}\n${wide}` }), {
			path: "/wide.txt",
		});
		expect(view.ok && view.payload.window).toEqual({
			startLine: 1,
			endLine: 1,
			limit: DEFAULT_PAGE_LINES,
		});
	});

	it("pages documents past the old 2 MiB refusal", async () => {
		const huge = `${"z".repeat(1024)}\n`.repeat(3 * 1024);
		const view = await buildDocumentView(source({ "/huge.txt": huge }), {
			path: "/huge.txt",
			offset: 3000,
		});
		expect(view.ok).toBe(true);
		if (!view.ok) return;
		expect(view.payload.lineCount).toBe(3072);
		expect(view.payload.window.startLine).toBe(3000);
		expect(view.payload.window.endLine).toBe(3072);
	});
});

describe("built-in documents server over the in-process transport (#167a)", () => {
	function connect(files: Record<string, string>): MCPClient {
		return new MCPClient(
			{ name: BUILTIN_DOCUMENTS_SERVER_NAME, transport: "builtin" },
			{ inProcessServer: () => createDocumentsMcpServer({ getSource: () => source(files) }) },
		);
	}

	it("advertises show_document bound to the viewer UI resource", async () => {
		const client = connect({});
		await client.connect();
		try {
			const tools = await client.listTools();
			const tool = tools.find((t) => t.name === "show_document");
			expect(tool).toBeDefined();
			expect((tool?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
				DOCUMENT_VIEWER_RESOURCE_URI,
			);
			const resource = (await client.readResourceRaw(DOCUMENT_VIEWER_RESOURCE_URI)) as {
				contents: Array<{ mimeType?: string; text?: string }>;
			};
			expect(resource.contents[0]?.mimeType).toBe(MCP_APP_HTML_MIME_TYPE);
			expect(resource.contents[0]?.text).toContain("ui/initialize");
			expect(resource.contents[0]?.text).toContain("ui/notifications/tool-result");
		} finally {
			await client.disconnect();
		}
	});

	it("keeps document text out of show_document and serves pages to the app", async () => {
		const client = connect({ "/home/user/doc.md": DOC });
		await client.connect();
		try {
			const shown = (await client.callToolRaw("show_document", {
				path: "/home/user/doc.md",
				start: anchor(DOC, 3),
			})) as { structuredContent?: Partial<DocumentViewPayload>; isError?: boolean };
			expect(shown.isError).toBeFalsy();
			expect(shown.structuredContent?.focus).toEqual({ startLine: 3, endLine: 3 });
			expect(shown.structuredContent?.lines).toBeUndefined();

			const tools = await client.listTools();
			const pageTool = tools.find((t) => t.name === READ_DOCUMENT_PAGE_TOOL);
			expect((pageTool?._meta as { ui?: { visibility?: string[] } })?.ui?.visibility).toEqual([
				"app",
			]);
			const page = (await client.callToolRaw(READ_DOCUMENT_PAGE_TOOL, {
				path: "/home/user/doc.md",
				start: anchor(DOC, 3),
			})) as { structuredContent?: DocumentViewPayload; isError?: boolean };
			expect(page.isError).toBeFalsy();
			expect(page.structuredContent?.focus).toEqual({ startLine: 3, endLine: 3 });
			expect(page.structuredContent?.lines).toHaveLength(5);
		} finally {
			await client.disconnect();
		}
	});

	it("reconnects with a fresh server instance after disconnect", async () => {
		let built = 0;
		const client = new MCPClient(
			{ name: BUILTIN_DOCUMENTS_SERVER_NAME, transport: "builtin" },
			{
				inProcessServer: () => {
					built++;
					return createDocumentsMcpServer({ getSource: () => null });
				},
			},
		);
		await client.connect();
		await client.disconnect();
		await client.reconnect();
		expect(built).toBe(2);
		expect(client.isConnected()).toBe(true);
		await client.disconnect();
	});

	it("embeds syntactically valid inline viewer JavaScript", async () => {
		const { DOCUMENT_VIEWER_HTML } = await import("../builtin-mcp/document-viewer-html");
		const match = DOCUMENT_VIEWER_HTML.match(/<script>([\s\S]*?)<\/script>/);
		expect(match).not.toBeNull();
		expect(() => new Function(match?.[1] ?? "")).not.toThrow();
	});

	it("fails to connect a builtin entry with no registered server", async () => {
		const client = new MCPClient({ name: "ghost", transport: "builtin" });
		await expect(client.connect()).rejects.toThrow("no in-process server");
	});
});

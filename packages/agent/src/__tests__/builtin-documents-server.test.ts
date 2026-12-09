import { describe, expect, it } from "bun:test";
import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	DOCUMENT_VIEWER_RESOURCE_URI,
	formatWithHashes,
} from "@bound/shared";
import {
	buildDocumentView,
	createDocumentsMcpServer,
	type DocumentSource,
	type DocumentViewPayload,
	MAX_DOCUMENT_CHARS,
	MCP_APP_HTML_MIME_TYPE,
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

	it("returns the viewer payload as structuredContent", async () => {
		const client = connect({ "/home/user/doc.md": DOC });
		await client.connect();
		try {
			const raw = (await client.callToolRaw("show_document", {
				path: "/home/user/doc.md",
				start: anchor(DOC, 3),
			})) as { structuredContent?: DocumentViewPayload; isError?: boolean };
			expect(raw.isError).toBeFalsy();
			expect(raw.structuredContent?.focus).toEqual({ startLine: 3, endLine: 3 });
			expect(raw.structuredContent?.lines).toHaveLength(5);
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

	it("fails to connect a builtin entry with no registered server", async () => {
		const client = new MCPClient({ name: "ghost", transport: "builtin" });
		await expect(client.connect()).rejects.toThrow("no in-process server");
	});
});

/**
 * stdio MCP server fixture for MCP Apps (#508). Run as a child process
 * (`bun <this file>`) and spoken to over stdin/stdout by a real `MCPClient`.
 *
 * Exposes one UI-bearing tool (`show_widget`, `_meta.ui.resourceUri`), one plain
 * tool (`secret_tool`, for allow-list tests), and the `ui://` app resource the
 * UI-bearing tool points at.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

export const UI_RESOURCE_URI = "ui://widget/app.html";
export const UI_HTML = "<!doctype html><html><body>widget</body></html>";

const server = new McpServer({ name: "ui-stdio-fixture", version: "1.2.3" });

server.registerTool(
	"show_widget",
	{
		description: "Render the widget app",
		inputSchema: z.object({ label: z.string().optional() }),
		_meta: { ui: { resourceUri: UI_RESOURCE_URI } },
	},
	async ({ label }) => ({
		content: [{ type: "text", text: `widget:${label ?? ""}` }],
		structuredContent: { label: label ?? "" },
		_meta: { fixture: true },
	}),
);

server.registerTool(
	"secret_tool",
	{ description: "Not on the allow-list", inputSchema: z.object({}) },
	async () => ({ content: [{ type: "text", text: "secret" }] }),
);

server.registerResource(
	"widget-app",
	UI_RESOURCE_URI,
	{ mimeType: "text/html;profile=mcp-app" },
	async (uri) => ({
		contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: UI_HTML }],
	}),
);

if (import.meta.main) {
	await server.connect(new StdioServerTransport());
}

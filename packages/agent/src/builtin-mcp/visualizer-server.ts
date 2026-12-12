/**
 * Built-in generative-UI visualizer MCP App server (#552).
 *
 * Runs in-process inside the daemon like `bound-documents`. Two model-facing
 * tools:
 * - `read_me({ modules })` returns only the design-guideline modules asked for
 *   (diagram, chart, interactive, mockup, art), so the guidelines cost context
 *   only when a widget needs them.
 * - `show_widget({ title, html, height? })` renders an HTML/SVG fragment inline
 *   in the web UI through `ui://bound-visualizer/widget.html`. The fragment
 *   streams into the frame while the model writes it; the tool result carries
 *   no HTML back to the model.
 *
 * The widget resource declares a CSP that admits exactly the four CDN origins
 * in {@link VISUALIZER_CDN_ORIGINS}; the web UI's frame builder turns that into
 * the frame's `<meta http-equiv="Content-Security-Policy">`.
 */

import {
	BUILTIN_VISUALIZER_SERVER_NAME,
	VISUALIZER_CDN_ORIGINS,
	VISUALIZER_SHOW_WIDGET_TOOL,
	VISUALIZER_WIDGET_HTML,
	VISUALIZER_WIDGET_RESOURCE_URI,
} from "@bound/shared";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MCP_APP_HTML_MIME_TYPE } from "./documents-server";
import {
	buildVisualizerGuidelines,
	VISUALIZER_GUIDELINE_MODULES,
	type VisualizerGuidelineModule,
} from "./visualizer-guidelines";

/** Guideline tool the model calls before its first widget. */
export const VISUALIZER_READ_ME_TOOL = "read_me";

/** Largest `html` fragment `show_widget` accepts, in UTF-16 code units (512 KiB). */
const MAX_WIDGET_HTML_CHARS = 512 * 1024;

/** Largest initial widget height, in px. */
const MAX_WIDGET_HEIGHT = 4000;

/** CSP the widget resource declares: the CDN allowlist and nothing else. */
export function visualizerWidgetCsp(): { resourceDomains: string[]; connectDomains: string[] } {
	return {
		resourceDomains: [...VISUALIZER_CDN_ORIGINS],
		connectDomains: [...VISUALIZER_CDN_ORIGINS],
	};
}

const readMeArgsSchema = z.object({
	modules: z
		.array(z.enum(VISUALIZER_GUIDELINE_MODULES))
		.min(1)
		.max(VISUALIZER_GUIDELINE_MODULES.length)
		.describe(
			`Guideline modules to load: ${VISUALIZER_GUIDELINE_MODULES.join(", ")}. Ask only for the ones the widget needs.`,
		),
});

const showWidgetArgsSchema = z.object({
	title: z.string().min(1).max(200).describe("Short caption shown above the widget"),
	html: z
		.string()
		.min(1)
		.max(MAX_WIDGET_HTML_CHARS)
		.describe(
			"Body fragment to render: one <style> first, then markup, then <script> tags last. No <html>/<head>/<body>.",
		),
	height: z
		.number()
		.int()
		.min(1)
		.max(MAX_WIDGET_HEIGHT)
		.optional()
		.describe("Minimum widget height in px, for content that sizes itself after scripts run"),
});

/** Model-facing summary of a rendered widget. */
export function summarizeWidget(args: { title: string; html: string }): string {
	const svgCount = (args.html.match(/<svg[\s>]/gi) ?? []).length;
	const scriptCount = (args.html.match(/<script[\s>]/gi) ?? []).length;
	const parts = [`Rendered widget "${args.title}" (${args.html.length} characters`];
	if (svgCount > 0) parts.push(`, ${svgCount} SVG${svgCount === 1 ? "" : "s"}`);
	if (scriptCount > 0) parts.push(`, ${scriptCount} script${scriptCount === 1 ? "" : "s"}`);
	parts.push(") inline in the user's web UI.");
	return parts.join("");
}

/** Build one in-process visualizer server instance. */
export function createVisualizerMcpServer(deps: { version?: string } = {}): McpServer {
	const server = new McpServer(
		{ name: BUILTIN_VISUALIZER_SERVER_NAME, version: deps.version ?? "1.0.0" },
		{
			instructions:
				"Built-in visualizer. Draw diagrams, charts, interactive widgets, UI mockups, and " +
				"generative art inline in the user's web UI. Call `read_me` with the modules you need " +
				"before your first `show_widget` in a thread, then `show_widget` with an HTML/SVG fragment.",
		},
	);

	const csp = visualizerWidgetCsp();
	server.registerResource(
		"visualizer-widget",
		VISUALIZER_WIDGET_RESOURCE_URI,
		{
			title: "Visualizer widget",
			description: "Renders a streamed HTML/SVG widget fragment with Bound's design tokens.",
			mimeType: MCP_APP_HTML_MIME_TYPE,
			_meta: { ui: { csp } },
		},
		async () => ({
			contents: [
				{
					uri: VISUALIZER_WIDGET_RESOURCE_URI,
					mimeType: MCP_APP_HTML_MIME_TYPE,
					text: VISUALIZER_WIDGET_HTML,
					_meta: { ui: { csp } },
				},
			],
		}),
	);

	server.registerTool(
		VISUALIZER_READ_ME_TOOL,
		{
			title: "Visualizer guidelines",
			description:
				"Design guidelines for show_widget, tailored to Bound's paper-and-ink tokens. Returns the " +
				"core rules plus only the requested modules: diagram (SVG layout, viewBox, arrows; Mermaid " +
				"for ERDs only), chart (SVG or on-demand Chart.js), interactive (controls and state), " +
				"mockup (UI wireframes), art (generative pieces). Call once per thread before the first widget.",
			inputSchema: readMeArgsSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async (args) => ({
			content: [
				{
					type: "text" as const,
					text: buildVisualizerGuidelines(args.modules as VisualizerGuidelineModule[]),
				},
			],
		}),
	);

	server.registerTool(
		VISUALIZER_SHOW_WIDGET_TOOL,
		{
			title: "Show widget",
			description:
				"Render an HTML/SVG fragment inline in the user's web UI: diagrams, charts, interactive " +
				"widgets, mockups, art. The fragment streams in as you write it, so put one <style> first, " +
				"markup next, and <script> tags last (scripts run once, after the fragment completes). " +
				"Use Bound's CSS variables (--paper, --ink, --line-T, ...) for colors. Only cdnjs.cloudflare.com, " +
				"esm.sh, cdn.jsdelivr.net, and unpkg.com load; every other origin is blocked. Call read_me first.",
			inputSchema: showWidgetArgsSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: VISUALIZER_WIDGET_RESOURCE_URI } },
		},
		async (args) => ({
			content: [{ type: "text" as const, text: summarizeWidget(args) }],
			structuredContent: {
				title: args.title,
				...(args.height !== undefined && { height: args.height }),
			},
		}),
	);

	return server;
}

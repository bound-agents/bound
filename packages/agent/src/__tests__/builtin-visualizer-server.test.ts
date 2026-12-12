import { describe, expect, it } from "bun:test";
import {
	BUILTIN_VISUALIZER_SERVER_NAME,
	VISUALIZER_CDN_ORIGINS,
	VISUALIZER_SHOW_WIDGET_TOOL,
	VISUALIZER_WIDGET_RESOURCE_URI,
} from "@bound/shared";
import { MCP_APP_HTML_MIME_TYPE } from "../builtin-mcp/documents-server";
import {
	buildVisualizerGuidelines,
	isVisualizerGuidelineModule,
	VISUALIZER_CORE_GUIDELINES,
	VISUALIZER_GUIDELINE_MODULES,
} from "../builtin-mcp/visualizer-guidelines";
import {
	createVisualizerMcpServer,
	summarizeWidget,
	VISUALIZER_READ_ME_TOOL,
	visualizerWidgetCsp,
} from "../builtin-mcp/visualizer-server";
import { MCPClient } from "../mcp-client";

describe("visualizer guidelines (#552a)", () => {
	it("returns the core rules plus only the requested modules, once each", () => {
		const text = buildVisualizerGuidelines(["chart", "chart"]);
		expect(text.startsWith(VISUALIZER_CORE_GUIDELINES)).toBe(true);
		expect(text).toContain("# Module: chart");
		expect(text.match(/# Module: chart/g)).toHaveLength(1);
		for (const other of ["diagram", "interactive", "mockup", "art"]) {
			expect(text).not.toContain(`# Module: ${other}`);
		}
	});

	it("keeps the requested module order", () => {
		const text = buildVisualizerGuidelines(["art", "diagram"]);
		expect(text.indexOf("# Module: art")).toBeLessThan(text.indexOf("# Module: diagram"));
	});

	it("covers every module with Bound tokens and the CDN rules", () => {
		const all = buildVisualizerGuidelines(VISUALIZER_GUIDELINE_MODULES);
		expect(all).toContain("viewBox");
		expect(all).toContain('marker id="arr"');
		expect(all).toContain("https://cdnjs.cloudflare.com/ajax/libs/Chart.js");
		expect(all).toContain("https://esm.sh/mermaid@11");
		expect(all).toContain("--paper");
		expect(all).toContain("--line-T");
		expect(all).toContain("<script> blocks last");
		for (const origin of VISUALIZER_CDN_ORIGINS) expect(all).toContain(origin);
	});

	it("names only real modules", () => {
		expect(isVisualizerGuidelineModule("diagram")).toBe(true);
		expect(isVisualizerGuidelineModule("everything")).toBe(false);
	});
});

describe("summarizeWidget", () => {
	it("counts SVGs and scripts without echoing html", () => {
		const summary = summarizeWidget({
			title: "Flow",
			html: "<svg viewBox='0 0 1 1'></svg><svg></svg><script>x()</script>",
		});
		expect(summary).toContain('"Flow"');
		expect(summary).toContain("2 SVGs");
		expect(summary).toContain("1 script");
		expect(summary).not.toContain("x()");
	});
});

describe("built-in visualizer server over the in-process transport (#552)", () => {
	function connect(): MCPClient {
		return new MCPClient(
			{ name: BUILTIN_VISUALIZER_SERVER_NAME, transport: "builtin" },
			{ inProcessServer: () => createVisualizerMcpServer() },
		);
	}

	it("advertises read_me and show_widget, binding only show_widget to the widget UI", async () => {
		const client = connect();
		await client.connect();
		try {
			const tools = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual([
				VISUALIZER_READ_ME_TOOL,
				VISUALIZER_SHOW_WIDGET_TOOL,
			]);
			const show = tools.find((t) => t.name === VISUALIZER_SHOW_WIDGET_TOOL);
			expect((show?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(
				VISUALIZER_WIDGET_RESOURCE_URI,
			);
			const readMe = tools.find((t) => t.name === VISUALIZER_READ_ME_TOOL);
			expect((readMe?._meta as { ui?: unknown } | undefined)?.ui).toBeUndefined();
		} finally {
			await client.disconnect();
		}
	});

	it("serves the widget shell with the four-CDN CSP", async () => {
		const client = connect();
		await client.connect();
		try {
			const resource = (await client.readResourceRaw(VISUALIZER_WIDGET_RESOURCE_URI)) as {
				contents: Array<{
					mimeType?: string;
					text?: string;
					_meta?: { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[] } } };
				}>;
			};
			const content = resource.contents[0];
			expect(content?.mimeType).toBe(MCP_APP_HTML_MIME_TYPE);
			expect(content?.text).toContain("ui/initialize");
			expect(content?._meta?.ui?.csp).toEqual(visualizerWidgetCsp());
			expect(content?._meta?.ui?.csp?.resourceDomains).toEqual([...VISUALIZER_CDN_ORIGINS]);
		} finally {
			await client.disconnect();
		}
	});

	it("read_me loads requested modules and rejects unknown ones", async () => {
		const client = connect();
		await client.connect();
		try {
			const ok = (await client.callToolRaw(VISUALIZER_READ_ME_TOOL, { modules: ["diagram"] })) as {
				content: Array<{ text?: string }>;
				isError?: boolean;
			};
			expect(ok.isError).toBeFalsy();
			expect(ok.content[0]?.text).toContain("# Module: diagram");
			expect(ok.content[0]?.text).not.toContain("# Module: chart");

			const bad = (await client.callToolRaw(VISUALIZER_READ_ME_TOOL, {
				modules: ["everything"],
			})) as {
				isError?: boolean;
			};
			expect(bad.isError).toBe(true);
		} finally {
			await client.disconnect();
		}
	});

	it("show_widget acknowledges without returning the html", async () => {
		const client = connect();
		await client.connect();
		try {
			const html = '<svg viewBox="0 0 10 10"><rect width="4"/></svg>';
			const shown = (await client.callToolRaw(VISUALIZER_SHOW_WIDGET_TOOL, {
				title: "Box",
				html,
				height: 240,
			})) as {
				content: Array<{ text?: string }>;
				structuredContent?: Record<string, unknown>;
				isError?: boolean;
			};
			expect(shown.isError).toBeFalsy();
			expect(shown.content[0]?.text).toContain('"Box"');
			expect(JSON.stringify(shown)).not.toContain("<rect");
			expect(shown.structuredContent).toEqual({ title: "Box", height: 240 });

			const empty = (await client.callToolRaw(VISUALIZER_SHOW_WIDGET_TOOL, {
				title: "Box",
				html: "",
			})) as { isError?: boolean };
			expect(empty.isError).toBe(true);
		} finally {
			await client.disconnect();
		}
	});
});

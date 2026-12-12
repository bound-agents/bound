import { describe, expect, it } from "bun:test";
import {
	BUILTIN_DOCUMENTS_SERVER_NAME,
	BUILTIN_MCP_SERVER_NAMES,
	BUILTIN_VISUALIZER_SERVER_NAME,
	builtinMcpServerEntries,
	isBuiltinMcpServerName,
	isVisualizerCdnUrl,
	VISUALIZER_CDN_ORIGINS,
} from "../builtin-mcp";
import {
	isVisualizerSvgCountMessage,
	isVisualizerSvgExportResponse,
	VISUALIZER_SVG_COUNT,
	VISUALIZER_SVG_EXPORT_RESPONSE,
	VISUALIZER_WIDGET_HTML,
	VISUALIZER_WIDGET_RUNTIME,
	visualizerSvgFilename,
} from "../visualizer-widget";

describe("built-in MCP server names (#552)", () => {
	it("reserves bound-visualizer alongside bound-documents", () => {
		expect(BUILTIN_MCP_SERVER_NAMES).toEqual([
			BUILTIN_DOCUMENTS_SERVER_NAME,
			BUILTIN_VISUALIZER_SERVER_NAME,
		]);
		expect(isBuiltinMcpServerName("bound-visualizer")).toBe(true);
		expect(builtinMcpServerEntries()).toContainEqual({
			name: BUILTIN_VISUALIZER_SERVER_NAME,
			transport: "builtin",
		});
	});
});

describe("visualizer CDN allowlist", () => {
	it("holds exactly the four https CDN origins", () => {
		expect([...VISUALIZER_CDN_ORIGINS].sort()).toEqual([
			"https://cdn.jsdelivr.net",
			"https://cdnjs.cloudflare.com",
			"https://esm.sh",
			"https://unpkg.com",
		]);
	});

	it("admits library URLs on allowed origins only", () => {
		expect(
			isVisualizerCdnUrl("https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"),
		).toBe(true);
		expect(isVisualizerCdnUrl("https://esm.sh/mermaid@11")).toBe(true);
		expect(isVisualizerCdnUrl("http://esm.sh/mermaid@11")).toBe(false);
		expect(isVisualizerCdnUrl("https://esm.sh.evil.test/x.js")).toBe(false);
		expect(isVisualizerCdnUrl("https://evil.test/?u=https://unpkg.com")).toBe(false);
		expect(isVisualizerCdnUrl("not a url")).toBe(false);
	});
});

describe("visualizer widget shell", () => {
	it("embeds a syntactically valid runtime inside a lean shell", () => {
		expect(() => new Function("window", "document", VISUALIZER_WIDGET_RUNTIME)).not.toThrow();
		expect(VISUALIZER_WIDGET_HTML).toContain('id="bv-root"');
		expect(VISUALIZER_WIDGET_HTML).toContain("--line-T:");
		expect(VISUALIZER_WIDGET_HTML).toContain("ui/notifications/tool-input-partial");
		// No charting or diagramming library ships in the shell.
		expect(VISUALIZER_WIDGET_HTML).not.toMatch(/<script[^>]+src=/);
		expect(VISUALIZER_WIDGET_HTML.length).toBeLessThan(32 * 1024);
	});

	it("narrows export responses and count announcements", () => {
		expect(
			isVisualizerSvgExportResponse({
				type: VISUALIZER_SVG_EXPORT_RESPONSE,
				id: 1,
				svg: "<svg/>",
				title: "t",
			}),
		).toBe(true);
		expect(
			isVisualizerSvgExportResponse({
				type: VISUALIZER_SVG_EXPORT_RESPONSE,
				id: 1,
				svg: null,
				title: "",
			}),
		).toBe(true);
		expect(isVisualizerSvgExportResponse({ type: VISUALIZER_SVG_EXPORT_RESPONSE, id: "1" })).toBe(
			false,
		);
		expect(isVisualizerSvgExportResponse(null)).toBe(false);
		expect(isVisualizerSvgCountMessage({ type: VISUALIZER_SVG_COUNT, count: 2 })).toBe(true);
		expect(isVisualizerSvgCountMessage({ type: VISUALIZER_SVG_COUNT, count: -1 })).toBe(false);
		expect(isVisualizerSvgCountMessage({ type: VISUALIZER_SVG_COUNT, count: 1.5 })).toBe(false);
		expect(isVisualizerSvgCountMessage("x")).toBe(false);
	});

	it("slugs download filenames from the widget title", () => {
		expect(visualizerSvgFilename("Sync Protocol — Handshake")).toBe("sync-protocol-handshake.svg");
		expect(visualizerSvgFilename("   ")).toBe("widget.svg");
		expect(visualizerSvgFilename("日本語")).toBe("widget.svg");
		expect(visualizerSvgFilename("a".repeat(100))).toBe(`${"a".repeat(64)}.svg`);
	});
});

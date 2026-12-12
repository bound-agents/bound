import { describe, expect, it } from "bun:test";
import { VISUALIZER_CDN_ORIGINS } from "@bound/shared/builtin-mcp";
import {
	VISUALIZER_SVG_EXPORT_REQUEST,
	VISUALIZER_SVG_EXPORT_RESPONSE,
} from "@bound/shared/visualizer-widget";
import { buildAppFrameSrcdoc, buildCspString } from "../mcp-app-frame";
import {
	type ExportHostWindow,
	hasWidgetHtml,
	partialWidgetArgs,
	requestWidgetSvg,
	svgFileContents,
} from "../visualizer-stream";

describe("partialWidgetArgs (#552b)", () => {
	it("recovers a streaming omnibus show_widget call", () => {
		const args = partialWidgetArgs({
			name: "bound-visualizer",
			partialArgs:
				'{"subcommand":"show_widget","title":"Flow","height":300,"html":"<svg viewBox=\\"0 0',
		});
		expect(args).toEqual({ title: "Flow", height: 300, html: '<svg viewBox="0 0' });
		expect(hasWidgetHtml(args)).toBe(true);
	});

	it("waits for the subcommand before claiming an omnibus call", () => {
		expect(
			partialWidgetArgs({ name: "bound-visualizer", partialArgs: '{"subcommand":"show_wid' }),
		).toBeNull();
		expect(
			partialWidgetArgs({
				name: "bound-visualizer",
				partialArgs: '{"subcommand":"read_me","modules":[',
			}),
		).toBeNull();
	});

	it("recognises the namespaced browser-host tool name", () => {
		expect(
			partialWidgetArgs({
				name: "mcp__bound-visualizer__show_widget",
				partialArgs: '{"html":"<p>hi',
			}),
		).toEqual({ html: "<p>hi" });
	});

	it("ignores other tools and incomplete heights", () => {
		expect(partialWidgetArgs({ name: "bash", partialArgs: '{"html":"<p>"}' })).toBeNull();
		const args = partialWidgetArgs({
			name: "mcp__bound-visualizer__show_widget",
			partialArgs: '{"title":"T","height":30',
		});
		expect(args).toEqual({ title: "T" });
		expect(hasWidgetHtml(args)).toBe(false);
		expect(hasWidgetHtml(null)).toBe(false);
	});
});

describe("visualizer widget CSP (#552a)", () => {
	const csp = {
		resourceDomains: [...VISUALIZER_CDN_ORIGINS],
		connectDomains: [...VISUALIZER_CDN_ORIGINS],
	};

	it("admits exactly the four CDN origins for scripts and connections", () => {
		const policy = buildCspString(csp);
		const directive = (name: string) =>
			policy
				.split("; ")
				.find((d) => d.startsWith(`${name} `))
				?.split(" ")
				.slice(1) ?? [];
		const external = (name: string) => directive(name).filter((s) => s.startsWith("https://"));
		for (const name of ["script-src", "style-src", "img-src", "font-src", "connect-src"]) {
			expect(external(name).sort()).toEqual([...VISUALIZER_CDN_ORIGINS].sort());
		}
		expect(directive("frame-src")).toEqual(["'none'"]);
		expect(directive("object-src")).toEqual(["'none'"]);
		expect(policy).not.toContain("*");
	});

	it("injects the policy ahead of the widget shell", () => {
		const doc = buildAppFrameSrcdoc("<html><head><title>w</title></head><body></body></html>", csp);
		const meta = doc.indexOf('http-equiv="Content-Security-Policy"');
		expect(meta).toBeGreaterThan(-1);
		expect(meta).toBeLessThan(doc.indexOf("<title>"));
		expect(doc).toContain("https://esm.sh");
	});
});

describe("requestWidgetSvg", () => {
	function fakeHost() {
		const listeners = new Set<(event: MessageEvent) => void>();
		const host: ExportHostWindow = {
			addEventListener: (_t, l) => listeners.add(l),
			removeEventListener: (_t, l) => listeners.delete(l),
		};
		const emit = (source: unknown, data: unknown) => {
			for (const l of [...listeners]) l({ source, data } as unknown as MessageEvent);
		};
		return { host, emit, listeners };
	}

	it("round-trips an export request with the frame", async () => {
		const { host, emit, listeners } = fakeHost();
		const sent: Array<Record<string, unknown>> = [];
		const frame = {
			postMessage(message: unknown) {
				sent.push(message as Record<string, unknown>);
			},
		};
		const pending = requestWidgetSvg(frame, host, { index: 1 });
		expect(sent[0]?.type).toBe(VISUALIZER_SVG_EXPORT_REQUEST);
		expect(sent[0]?.index).toBe(1);
		const id = sent[0]?.id;
		// Wrong source, then wrong id: both ignored.
		emit({}, { type: VISUALIZER_SVG_EXPORT_RESPONSE, id, svg: "<svg/>", title: "x" });
		emit(frame, { type: VISUALIZER_SVG_EXPORT_RESPONSE, id: -1, svg: "<svg/>", title: "x" });
		emit(frame, { type: VISUALIZER_SVG_EXPORT_RESPONSE, id, svg: "<svg>ok</svg>", title: "Flow" });
		const reply = await pending;
		expect(reply.svg).toBe("<svg>ok</svg>");
		expect(reply.title).toBe("Flow");
		expect(listeners.size).toBe(0);
	});

	it("rejects when the frame never answers", async () => {
		const { host, listeners } = fakeHost();
		await expect(requestWidgetSvg({ postMessage() {} }, host, { timeoutMs: 5 })).rejects.toThrow(
			"did not answer",
		);
		expect(listeners.size).toBe(0);
	});

	it("prefixes downloads with an XML declaration once", () => {
		expect(svgFileContents("<svg/>")).toBe('<?xml version="1.0" encoding="UTF-8"?>\n<svg/>');
		expect(svgFileContents('<?xml version="1.0"?><svg/>')).toBe('<?xml version="1.0"?><svg/>');
	});
});

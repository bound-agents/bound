// Live rendering of a streaming `bound-visualizer` `show_widget` call (#552b).
//
// While the model writes a widget, its tool-call arguments arrive as partial
// JSON over `tool_use_args` stream chunks. This module recognises a visualizer
// call in the streaming tool-input list and recovers the arguments written so
// far, so the conversation can mount the widget frame before the call persists
// and feed it each prefix through `ui/notifications/tool-input-partial`. It
// also holds the host half of the widget's SVG export side channel.
import {
	BUILTIN_VISUALIZER_SERVER_NAME,
	VISUALIZER_SHOW_WIDGET_TOOL,
} from "@bound/shared/builtin-mcp";
import { parsePartialToolArgs, type StreamingToolInput } from "@bound/shared/streaming-tool-input";
import {
	isVisualizerSvgExportResponse,
	VISUALIZER_SVG_EXPORT_REQUEST,
	type VisualizerSvgExportRequest,
	type VisualizerSvgExportResponse,
} from "@bound/shared/visualizer-widget";

/** Arguments of a `show_widget` call recovered from a partial JSON prefix. */
export interface PartialWidgetArgs {
	title?: string;
	html?: string;
	height?: number;
}

const BROWSER_TOOL_SUFFIX = `__${BUILTIN_VISUALIZER_SERVER_NAME}__${VISUALIZER_SHOW_WIDGET_TOOL}`;

/**
 * Recover `show_widget` arguments from a streaming call, or null when the call
 * is not (or not yet recognisably) a visualizer widget. Two call shapes reach
 * the stream: the agent's omnibus `bound-visualizer` tool with
 * `subcommand: "show_widget"`, and a namespaced browser-host tool name
 * (`mcp__bound-visualizer__show_widget`).
 */
export function partialWidgetArgs(
	input: Pick<StreamingToolInput, "name" | "partialArgs">,
): PartialWidgetArgs | null {
	const omnibus = input.name === BUILTIN_VISUALIZER_SERVER_NAME;
	if (!omnibus && !input.name.endsWith(BROWSER_TOOL_SUFFIX)) return null;
	const fields = parsePartialToolArgs(input.partialArgs);
	const byKey = new Map(fields.map((f) => [f.key, f]));
	if (omnibus) {
		const subcommand = byKey.get("subcommand");
		if (!subcommand?.complete || subcommand.value !== VISUALIZER_SHOW_WIDGET_TOOL) return null;
	}
	const out: PartialWidgetArgs = {};
	const title = byKey.get("title");
	if (title) out.title = title.value;
	const html = byKey.get("html");
	if (html) out.html = html.value;
	const height = byKey.get("height");
	if (height?.complete) {
		const n = Number(height.value);
		if (Number.isFinite(n) && n > 0) out.height = n;
	}
	return out;
}

/** True once a streaming widget call has written any of its `html`. */
export function hasWidgetHtml(
	args: PartialWidgetArgs | null,
): args is PartialWidgetArgs & { html: string } {
	return typeof args?.html === "string" && args.html.length > 0;
}

/** Minimal frame-window surface the export round trip needs (an iframe's `contentWindow`). */
export interface ExportTargetWindow {
	postMessage(message: unknown, targetOrigin: string): void;
}

/** Minimal host-window surface for listening to the frame's reply. */
export interface ExportHostWindow {
	addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
	removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
}

let nextExportId = 1;

/**
 * Ask the widget frame for its serialized SVG. Resolves with the widget's
 * answer (its `svg` is null when the widget holds none) or rejects after
 * `timeoutMs`. Only a reply from `target` with the matching id counts.
 */
export function requestWidgetSvg(
	target: ExportTargetWindow,
	host: ExportHostWindow,
	options: { index?: number; timeoutMs?: number } = {},
): Promise<VisualizerSvgExportResponse> {
	const id = nextExportId++;
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			host.removeEventListener("message", onMessage);
			reject(new Error("The widget did not answer the SVG export request."));
		}, options.timeoutMs ?? 3000);
		function onMessage(event: MessageEvent): void {
			if (event.source !== (target as unknown)) return;
			if (!isVisualizerSvgExportResponse(event.data) || event.data.id !== id) return;
			clearTimeout(timer);
			host.removeEventListener("message", onMessage);
			resolve(event.data);
		}
		host.addEventListener("message", onMessage);
		const request: VisualizerSvgExportRequest = {
			type: VISUALIZER_SVG_EXPORT_REQUEST,
			id,
			...(options.index !== undefined && { index: options.index }),
		};
		target.postMessage(request, "*");
	});
}

/** Prepend an XML declaration so a downloaded file opens as a standalone SVG document. */
export function svgFileContents(svg: string): string {
	return svg.startsWith("<?xml") ? svg : `<?xml version="1.0" encoding="UTF-8"?>\n${svg}`;
}

<script lang="ts">
	// Live widget for a `bound-visualizer` `show_widget` call whose arguments are
	// still streaming (#552b). Mounts the widget frame as soon as the model starts
	// writing `html` and feeds it the latest argument prefix (throttled to the
	// widget's render interval) as `ui/notifications/tool-input-partial`. Once the
	// call persists, the conversation's ordinary MCP App panel takes over. Falls
	// back to the plain streaming preview when the browser has no visualizer
	// connection to read the widget resource through.
	import {
		BUILTIN_VISUALIZER_SERVER_NAME,
		VISUALIZER_SHOW_WIDGET_TOOL,
		VISUALIZER_WIDGET_RESOURCE_URI,
	} from "@bound/shared/builtin-mcp";
	import type { StreamingToolInput } from "@bound/shared/streaming-tool-input";
	import { VISUALIZER_RENDER_INTERVAL_MS } from "@bound/shared/visualizer-widget";
	import type { CallToolResult } from "@modelcontextprotocol/server";
	import { onDestroy, untrack } from "svelte";
	import type { UiResourceClient } from "../lib/mcp-app-bridge";
	import type { McpAppHost } from "../lib/mcp-app-host";
	import { type McpAppInstance, mcpAppHost } from "../lib/mcp-app-store";
	import { type PartialWidgetArgs, partialWidgetArgs } from "../lib/visualizer-stream";
	import McpAppPanel from "./McpAppPanel.svelte";
	import StreamingToolCall from "./StreamingToolCall.svelte";

	interface Props {
		input: StreamingToolInput;
		threadId: string;
		lineColor?: string;
	}

	const { input, threadId, lineColor }: Props = $props();

	let host = $state.raw<McpAppHost | null>(null);
	const unsubscribeHost = mcpAppHost.subscribe((h) => {
		host = h;
	});

	const callId = untrack(() => input.id);
	// A streaming call has no result; the persisted panel delivers it later.
	const pendingResult = new Promise<CallToolResult>(() => {});

	const instance = $derived.by((): McpAppInstance | null => {
		const reg = host?.resolveByServerTool(
			BUILTIN_VISUALIZER_SERVER_NAME,
			VISUALIZER_SHOW_WIDGET_TOOL,
		);
		if (!reg) return null;
		return {
			callId,
			threadId: untrack(() => threadId),
			boundName: reg.boundName,
			serverName: BUILTIN_VISUALIZER_SERVER_NAME,
			uiResourceUri: reg.uiResourceUri ?? VISUALIZER_WIDGET_RESOURCE_URI,
			input: {},
			client: reg.client as unknown as UiResourceClient,
			resultPromise: pendingResult,
			createdAt: Date.now(),
		};
	});

	let partial = $state.raw<PartialWidgetArgs | undefined>(undefined);
	let latest: PartialWidgetArgs | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const next = partialWidgetArgs(input);
		const done = input.done;
		if (!next) return;
		latest = next;
		if (partial === undefined || done) {
			if (timer) clearTimeout(timer);
			timer = null;
			partial = next;
			return;
		}
		if (timer) return;
		timer = setTimeout(() => {
			timer = null;
			if (latest) partial = latest;
		}, VISUALIZER_RENDER_INTERVAL_MS);
	});

	onDestroy(() => {
		unsubscribeHost();
		if (timer) clearTimeout(timer);
	});
</script>

{#if instance}
	<McpAppPanel {instance} streaming partialInput={partial as Record<string, unknown> | undefined} />
{:else}
	<StreamingToolCall {input} {lineColor} />
{/if}

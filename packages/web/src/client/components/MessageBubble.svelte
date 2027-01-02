<script lang="ts">
	import { isInlineMediaReplyMarker, parseInlineMedia } from "@bound/shared/inline-media";
	import { resolveAssistantLabel, resolveUserMessageSender } from "@bound/shared/message-sender";
	import { parseNotificationMessage } from "@bound/shared/notification-format";
	import { EyeOff, FileSearch } from "lucide-svelte";
	import type { FileMetadata } from "../lib/file-tree";
	import { renderMarkdown } from "../lib/markdown";
	import { enhanceMarkdown } from "../lib/md-enhance";
	import {
		groupMedia,
		type MediaItem,
		mediaItemFromBlock,
		mediaItemsFromMetadata,
	} from "../lib/media-gallery";
	import { isUnreadableBlockArray, UNREADABLE_CONTENT_PLACEHOLDER } from "../lib/message-grouping";
	import { getLineColor } from "../lib/metro-lines";
	import { isRedactedContent } from "../lib/redaction";
	import { formatOffloadSize, parseToolResultContent } from "../lib/tool-result-content";
	import CopyButton from "./CopyButton.svelte";
	import FilePreviewModal from "./FilePreviewModal.svelte";
	import MediaAudio from "./MediaAudio.svelte";
	import MediaGallery from "./MediaGallery.svelte";
	import ReasoningBlock from "./ReasoningBlock.svelte";

	interface Props {
		role: "user" | "assistant" | "tool_call" | "tool_result" | "alert" | "system" | "developer";
		content: string;
		toolName?: string | null;
		modelId?: string | null;
		/** Quiet routing annotation beside the model name (fallback / failover host). */
		modelNote?: string | null;
		modelNoteTitle?: string | null;
		exitCode?: number | null;
		threadColor?: number;
		/** The row's metadata bag; `user_name` / `sender_role` label user-role messages. */
		metadata?: string | Record<string, unknown> | null;
		/** The thread owner's `users.display_name`, for user rows stamped before `user_name`. */
		userDisplayName?: string | null;
		/** The main agent's configured name (#339): labels main-agent rows and main-thread assistant rows. */
		agentName?: string | null;
		/** In an aux thread, the aux identity's name — labels that thread's assistant rows. */
		auxAgentName?: string | null;
		/** Redacts this row (#1122). Omitted rows, and rows already redacted, show no control. */
		onRedact?: () => void;
	}

	const {
		role,
		content,
		toolName: _toolName = null,
		modelId = null,
		modelNote = null,
		modelNoteTitle = null,
		exitCode = null,
		threadColor = 0,
		metadata = null,
		userDisplayName = null,
		agentName = null,
		auxAgentName = null,
		onRedact = undefined,
	}: Props = $props();

	const canRedact = $derived(onRedact !== undefined && !isRedactedContent(content));

	const isError = $derived(role === "tool_result" && exitCode !== null && exitCode !== 0);

	// Standalone tool results: project a serialized ContentBlock[] into text,
	// media, and attachment labels instead of dumping the JSON array. Runs of
	// media collapse into one gallery (#475).
	const toolResult = $derived(role === "tool_result" ? parseToolResultContent(content) : null);
	const toolResultParts = $derived(toolResult ? groupMedia(toolResult.parts) : []);

	// #629: an offloaded result opens its full output in the file preview modal,
	// which fetches lazily on mount.
	let offloadFile = $state<FileMetadata | null>(null);

	function inspectOffload(): void {
		const offload = toolResult?.offload;
		if (!offload?.path) return;
		offloadFile = {
			path: offload.path,
			size_bytes: offload.chars ?? 1,
			is_binary: 0,
		} as unknown as FileMetadata;
	}

	// Developer rows carry injected context (#323). Notification rows parse into a
	// labelled card with the provenance tag stripped; the agent still reads the
	// full text, so the disclaimer stays in the stored content.
	const notification = $derived(role === "developer" ? parseNotificationMessage(content) : null);

	let notificationHtml = $state("");

	$effect(() => {
		const body = notification?.body ?? "";
		if (!body) {
			notificationHtml = "";
			return;
		}
		renderMarkdown(body)
			.catch(() => "")
			.then((html) => {
				notificationHtml = html;
			});
	});

	const lineColor = $derived(getLineColor(threadColor));

	const roleLabel = $derived.by(() => {
		switch (role) {
			case "user":
				return resolveUserMessageSender({ metadata, userDisplayName, agentName }).name ?? "You";
			case "assistant":
				return resolveAssistantLabel({ auxAgentName, agentName }) ?? "Agent";
			case "alert":
				return "System";
			case "system":
				return "";
			case "tool_result":
				return isError ? "Error" : "Result";
			case "tool_call":
				return "Tool";
			default:
				return role;
		}
	});

	// Parse content: if the DB row is a JSON-serialized ContentBlock[],
	// split into typed display blocks (text, media, or fallback text).
	interface TextBlock {
		kind: "text";
		text: string;
	}
	interface ThinkingBlock {
		kind: "thinking";
		text: string;
		redacted?: boolean;
	}
	type DisplayBlock = TextBlock | MediaItem | ThinkingBlock;

	const displayBlocks = $derived.by((): DisplayBlock[] => {
		if (role !== "user" && role !== "assistant") return [{ kind: "text", text: content }];
		// A media-only reply stores a `[showed: …]` marker for replay (#458);
		// the gallery below already shows those items, so the marker is dropped.
		const shownItems = role === "assistant" ? parseInlineMedia(metadata) : [];
		const isMarker = (text: string) => isInlineMediaReplyMarker(text, shownItems);
		if (isMarker(content)) return [];
		if (!content.startsWith("[")) return [{ kind: "text", text: content }];
		try {
			const parsed = JSON.parse(content);
			if (!Array.isArray(parsed) || parsed.length === 0) return [{ kind: "text", text: content }];
			return parsed
				.map((b: Record<string, unknown>): DisplayBlock | null => {
					if (b.type === "thinking") {
						const text = typeof b.thinking === "string" ? b.thinking : "";
						const redacted = b.redacted_data != null || b.reasoning_encrypted_content != null;
						if (!text && !redacted) return null;
						return { kind: "thinking", text, redacted };
					}
					if (b.type === "text" && typeof b.text === "string" && b.text) {
						if (isMarker(b.text)) return null;
						return { kind: "text", text: b.text };
					}
					const media = mediaItemFromBlock(b);
					if (media) return media;
					return null;
				})
				.filter((b): b is DisplayBlock => b !== null);
		} catch {
			// A `[{"type":...` prefix that fails to parse is a cut-off block array
			// (#340); rendering it raw dumps kilobytes of JSON into the bubble.
			if (isUnreadableBlockArray(content)) {
				return [{ kind: "text", text: UNREADABLE_CONTENT_PLACEHOLDER }];
			}
		}
		return [{ kind: "text", text: content }];
	});

	// Media runs render as one gallery; text blocks keep their displayBlocks
	// index so the markdown map below still lines up.
	const renderBlocks = $derived(
		groupMedia(displayBlocks.map((block, index) => ({ ...block, index }))),
	);

	// Media the agent showed with this reply via the `show` tool (#458). It
	// rides on the row's metadata, not content, and renders after the text.
	const shownMedia = $derived(
		role === "assistant" ? groupMedia(mediaItemsFromMetadata(metadata)) : [],
	);

	// Rendered HTML keyed by displayBlocks index (text blocks only).
	let renderedMap = $state<Record<number, string>>({});

	// #631: the header copy button copies the message's raw markdown text.
	const copyableText = $derived(
		displayBlocks
			.filter((b): b is TextBlock => b.kind === "text")
			.map((b) => b.text)
			.join("\n\n"),
	);

	$effect(() => {
		if (role !== "assistant" && role !== "user") {
			renderedMap = {};
			return;
		}
		const entries: Array<{ idx: number; src: string }> = [];
		for (let i = 0; i < displayBlocks.length; i++) {
			const b = displayBlocks[i];
			if (b.kind === "text") entries.push({ idx: i, src: b.text });
		}
		Promise.all(
			entries.map(({ src }) => (src ? renderMarkdown(src).catch(() => "") : Promise.resolve(""))),
		).then((results) => {
			const map: Record<number, string> = {};
			for (let j = 0; j < entries.length; j++) {
				map[entries[j].idx] = results[j];
			}
			renderedMap = map;
		});
	});
</script>

{#if role === "tool_result"}
	<div class="message tool-result" class:tool-error={isError} style="--line-color: {lineColor}">
		<div class="role-row">
			<span class="role role-result" class:role-error={isError}>
				{roleLabel}
			</span>
		</div>
		{#if toolResult?.offload}
			{@const offload = toolResult.offload}
			<div class="tool-offload mono" data-offload-available={offload.available}>
				<span>{offload.tool || "tool"} output offloaded · {formatOffloadSize(offload.chars)}</span>
				{#if offload.path}<span class="tool-offload-path">{offload.path}</span>{/if}
				{#if offload.available && offload.path}
					<button type="button" class="tool-offload-inspect" onclick={inspectOffload}>
						<FileSearch size={11} /> Inspect output
					</button>
				{:else}
					<span class="tool-offload-gone">output pruned</span>
				{/if}
			</div>
		{:else}
			{#each toolResultParts as part, partIdx (partIdx)}
				{#if part.kind === "text"}
					<pre class="tool-output" class:tool-output-error={isError}>{part.text}</pre>
				{:else if part.kind === "gallery"}
					<div class="content-image"><MediaGallery items={part.items} /></div>
				{:else if part.kind === "audio"}
					<MediaAudio item={part} />
				{:else}
					<div class="tool-attachment mono">{part.label}</div>
				{/if}
			{/each}
		{/if}
		{#if toolResult?.duration}
			<div class="tool-duration">{toolResult.duration}</div>
		{/if}
	</div>
	{#if offloadFile}
		<FilePreviewModal
			file={offloadFile}
			unavailableText="The offloaded output is no longer available — the file was pruned or lives on another host."
			onClose={() => (offloadFile = null)}
		/>
	{/if}
{:else if role === "alert"}
	<div class="message alert" style="--line-color: {lineColor}">
		<div class="role-row">
			<span class="role role-alert">Error</span>
		</div>
		<div class="alert-body">{content}</div>
	</div>
{:else if notification}
	<div class="message notification" data-notification-variant={notification.variant}>
		<div class="role-row">
			<span class="role role-notification">{notification.title}</span>
			{#if notification.subtitle}
				<span class="notification-subtitle mono">{notification.subtitle}</span>
			{/if}
		</div>
		{#if notification.body}
			{#if notificationHtml}
				<div class="content notification-body md-content" use:enhanceMarkdown={notificationHtml}>
					{@html notificationHtml}
				</div>
			{:else}
				<div class="content notification-body">{notification.body}</div>
			{/if}
		{/if}
	</div>
{:else if role === "system" || role === "developer"}
	<div class="message system">
		<div class="system-text">{content}</div>
	</div>
{:else}
	<div class="message {role}" style="--line-color: {lineColor}">
		<div class="role-row">
			<span class="role">{roleLabel}</span>
			{#if role === "assistant" && modelId}
				<span class="model mono">{modelId}</span>
				{#if modelNote}
					<span class="model-note" title={modelNoteTitle ?? undefined}>{modelNote}</span>
				{/if}
			{/if}
			{#if copyableText || canRedact}
				<span class="row-actions">
					{#if copyableText}
						<CopyButton text={copyableText} label="Copy message" />
					{/if}
					{#if canRedact}
						<button
							type="button"
							class="redact-btn"
							title="Redact message"
							aria-label="Redact message"
							onclick={() => onRedact?.()}
						>
							<EyeOff size={12} />
						</button>
					{/if}
				</span>
			{/if}
		</div>
		{#each renderBlocks as block, i (i)}
			{#if block.kind === "thinking"}
				<ReasoningBlock text={block.text} redacted={block.redacted} {lineColor} />
			{:else if block.kind === "gallery"}
				<div class="content-image"><MediaGallery items={block.items} /></div>
			{:else if block.kind === "audio"}
				<MediaAudio item={block} />
			{:else if renderedMap[block.index]}
				<div class="content md-content" use:enhanceMarkdown={renderedMap[block.index]}>
					{@html renderedMap[block.index]}
				</div>
			{:else}
				<div class="content">{block.text}</div>
			{/if}
		{/each}
		{#each shownMedia as part, i (i)}
			{#if part.kind === "gallery"}
				<div class="content-image shown-media"><MediaGallery items={part.items} /></div>
			{:else}
				<MediaAudio item={part} />
			{/if}
		{/each}
	</div>
{/if}

<style>
	.message {
		position: relative;
		padding: 4px 0 16px;
		line-height: 1.55;
		margin: 0;
	}

	.role-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 10px;
		margin-bottom: 6px;
	}

	.role {
		font-size: 11px;
		font-weight: 600;
		letter-spacing: 0.1em;
		text-transform: uppercase;
		color: var(--ink-2);
	}

	.message.user .role {
		color: var(--ink);
	}

	.role-alert {
		color: var(--accent);
	}

	.role-result {
		color: var(--ok);
	}

	.role-error {
		color: var(--err);
	}

	.model {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-4);
		letter-spacing: 0.04em;
	}

	.content {
		font-size: 14.5px;
		line-height: 1.65;
		color: var(--ink);
		font-family: var(--font-display);
		font-weight: 400;
		word-wrap: break-word;
	}

	.content-image {
		margin: 6px 0;
	}

	.system {
		padding: 10px 16px;
		background: var(--paper-2);
		border-left: 3px solid var(--rule-soft);
		font-style: italic;
		color: var(--ink-3);
		font-size: 13px;
	}

	.alert {
		padding: 12px 14px;
		background: var(--accent-wash);
		border: 1px solid var(--accent);
		border-left: 3px solid var(--accent);
	}

	.notification {
		padding: 10px 14px 12px;
		background: var(--notify-wash);
		border: 1px solid var(--rule-faint);
		border-left: 3px solid var(--notify);
	}

	.role-notification {
		color: var(--notify);
		font-weight: 700;
	}

	.notification-subtitle {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-3);
		letter-spacing: 0.04em;
		padding: 1px 6px;
		border: 1px solid var(--rule-soft);
		border-radius: 3px;
	}

	.notification-body {
		font-size: 13.5px;
		line-height: 1.55;
	}

	.alert-body {
		font-size: 13.5px;
		color: var(--ink);
		line-height: 1.55;
	}

	.tool-result {
		padding: 8px 12px;
		background: var(--paper-2);
		border: 1px solid var(--rule-faint);
		border-left: 3px solid var(--line-color);
	}

	.tool-error {
		border-left-color: var(--err);
		background: rgba(178, 34, 34, 0.06);
	}

	.tool-output {
		margin: 6px 0 0;
		padding: 8px 10px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		font-family: var(--font-mono);
		font-size: 11.5px;
		color: var(--ink-2);
		white-space: pre-wrap;
		word-break: break-all;
		overflow-x: auto;
		line-height: 1.5;
	}

	.tool-output-error {
		color: var(--err);
		border-color: var(--err);
	}

	.tool-attachment,
	.tool-duration {
		margin-top: 4px;
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10.5px;
		color: var(--ink-4);
	}

	:global(.md-content > *:first-child) {
		margin-top: 0;
	}

	:global(.md-content h1) {
		font-size: 1.3rem;
		font-weight: 700;
		color: var(--ink);
		margin: 0.75em 0 0.4em;
		line-height: 1.25;
		letter-spacing: -0.015em;
	}

	:global(.md-content h2) {
		font-size: 1.1rem;
		font-weight: 600;
		color: var(--ink);
		margin: 0.65em 0 0.35em;
		line-height: 1.3;
		letter-spacing: -0.01em;
	}

	:global(.md-content h3) {
		font-size: 1rem;
		font-weight: 600;
		color: var(--ink);
		margin: 0.6em 0 0.3em;
	}

	:global(.md-content p) {
		margin: 0.5em 0;
		line-height: 1.65;
	}

	:global(.md-content ul),
	:global(.md-content ol) {
		margin: 0.4em 0;
		padding-left: 1.5em;
	}

	:global(.md-content li) {
		margin: 0.2em 0;
		line-height: 1.55;
	}

	:global(.md-content strong) {
		font-weight: 600;
	}

	:global(.md-content em) {
		font-style: italic;
		font-family: var(--font-serif);
	}

	:global(.md-content code:not(pre > code)) {
		font-family: var(--font-mono);
		font-size: 0.88em;
		background: var(--paper-3);
		color: var(--ink);
		padding: 1px 5px;
		border: 1px solid var(--rule-faint);
	}

	:global(.md-content pre.shiki),
	:global(.md-content pre:not(.shiki)) {
		margin: 0.6em 0;
		padding: 12px 14px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--accent);
		overflow-x: auto;
		line-height: 1.55;
		font-size: 12px;
		font-family: var(--font-mono);
	}

	:global(.md-content pre code) {
		background: none;
		border: none;
		padding: 0;
		font-size: inherit;
	}

	:global(.md-content blockquote) {
		margin: 0.5em 0;
		padding: 6px 14px;
		border-left: 3px solid var(--ink-4);
		color: var(--ink-2);
		font-family: var(--font-serif);
		font-style: italic;
	}

	:global(.md-content hr) {
		border: none;
		border-top: 1px solid var(--rule-soft);
		margin: 0.8em 0;
	}

	:global(.md-content a) {
		color: var(--accent);
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	:global(.md-content a:hover) {
		color: var(--ink);
	}

	:global(.md-content .table-wrap) {
		overflow-x: auto;
		margin: 0.6em 0;
		border: 1px solid var(--rule-soft);
	}

	:global(.md-content table) {
		border-collapse: collapse;
		min-width: 100%;
		font-size: 13px;
	}

	:global(.md-content th) {
		background: var(--paper-3);
		color: var(--ink);
		font-weight: 600;
		padding: 6px 10px;
		text-align: left;
		border-bottom: 1px solid var(--ink);
		letter-spacing: 0.04em;
	}

	:global(.md-content td) {
		padding: 6px 10px;
		border-bottom: 1px solid var(--rule-faint);
		color: var(--ink-2);
	}
	.model-note {
		font-size: var(--text-xs, 11px);
		font-family: var(--font-mono);
		color: var(--ink-3);
		opacity: 0.8;
	}

	.row-actions {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		margin-left: auto;
		opacity: 0;
		transition: opacity 0.12s ease;
	}

	.redact-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		padding: 2px 4px;
		border: none;
		background: none;
		color: var(--ink-3);
		cursor: pointer;
		border-radius: 3px;
	}

	.redact-btn:hover,
	.redact-btn:focus-visible {
		color: var(--err);
	}

	.message:hover .row-actions,
	.row-actions:focus-within {
		opacity: 1;
	}

	@media (hover: none) {
		.row-actions {
			opacity: 1;
		}
	}

	.tool-offload {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		margin-top: 6px;
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
	}

	.tool-offload-path {
		color: var(--ink-4);
		overflow-wrap: anywhere;
	}

	.tool-offload-inspect {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 2px 8px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		font: inherit;
		color: var(--ink-2);
		cursor: pointer;
	}

	.tool-offload-gone {
		font-style: italic;
		color: var(--ink-4);
	}

	/* #631: copy control injected into rendered fences (lib/md-enhance.ts). */
	:global(.md-content pre.md-code-block) {
		position: relative;
	}

	:global(.md-content .md-code-copy) {
		position: absolute;
		top: 6px;
		right: 6px;
		padding: 1px 7px;
		background: var(--paper);
		border: 1px solid var(--rule-soft);
		border-radius: 3px;
		font: 10.5px/1.4 var(--font-body);
		color: var(--ink-3);
		cursor: pointer;
		opacity: 0;
		transition: opacity 0.12s ease;
	}

	:global(.md-content pre.md-code-block:hover .md-code-copy),
	:global(.md-content .md-code-copy:focus-visible),
	:global(.md-content .md-code-copy[data-copied]) {
		opacity: 1;
	}

	:global(.md-content .md-code-copy[data-copied]) {
		color: var(--ok);
	}

	/* #632: Mermaid diagrams (lib/mermaid.ts), paper-and-ink. */
	:global(.md-content pre.mermaid.mermaid-rendered) {
		position: relative;
		padding: 10px 12px;
		background: var(--paper);
		border-left-color: var(--ink);
		white-space: normal;
	}

	:global(.md-content .mermaid-diagram) {
		display: flex;
		justify-content: center;
		overflow-x: auto;
	}

	:global(.md-content .mermaid-diagram svg) {
		max-width: 100%;
		height: auto;
	}

	:global(.md-content .mermaid-toolbar) {
		display: flex;
		justify-content: flex-end;
		gap: 4px;
		margin-bottom: 4px;
	}

	:global(.md-content .mermaid-action) {
		padding: 1px 7px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		border-radius: 3px;
		font: 10.5px/1.4 var(--font-body);
		color: var(--ink-3);
		cursor: pointer;
	}

	:global(.md-content .mermaid-action:hover) {
		color: var(--ink);
		border-color: var(--ink-3);
	}

	:global(.md-content .mermaid-source) {
		display: block;
		white-space: pre-wrap;
		font: 12px/1.55 var(--font-mono);
		color: var(--ink-2);
	}

	:global(.md-content .mermaid-source[hidden]),
	:global(.md-content .mermaid-diagram[hidden]) {
		display: none;
	}

	:global(.md-content pre.mermaid.mermaid-error) {
		border-left-color: var(--err);
	}

	:global(.md-content .mermaid-error-note) {
		display: block;
		margin-bottom: 6px;
		font: 10.5px/1.4 var(--font-body);
		color: var(--err);
	}
</style>

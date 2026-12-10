<script lang="ts">
	import { resolveAssistantLabel } from "@bound/shared/message-sender";
	import { Check, ChevronDown, ChevronUp, Cog, Wrench, X } from "lucide-svelte";
	import { untrack } from "svelte";
	import { renderMarkdown } from "../lib/markdown";
	import { groupMedia, type VisualMediaItem } from "../lib/media-gallery";
	import { mermaid } from "../lib/mermaid";
	import { extractScheduledTaskRefs } from "../lib/scheduled-task-cards";
	import { parseToolCallContent } from "../lib/tool-call-content";
	import { previewToolInput } from "../lib/tool-input-format";
	import { parseToolResultContent, type ToolResultDisplay } from "../lib/tool-result-content";
	import MediaGallery from "./MediaGallery.svelte";
	import ReasoningBlock from "./ReasoningBlock.svelte";
	import TaskCard from "./TaskCard.svelte";
	import ToolInputView from "./ToolInputView.svelte";

	// Renders a run of consecutive tool_call messages as a single Agent turn.
	// Each message's `content` is a JSON-stringified ContentBlock[] (see
	// packages/llm/src/types.ts): typically [thinking?, text?, ...tool_use].
	// The persisted block order is the source of truth — we never scoop text
	// from adjacent assistant messages.
	//
	// Grouping rules (see MessageList for the message-level grouping):
	//   - The first message's reasoning + inline text render OUTSIDE the
	//     collapsible (they frame the run and are always visible).
	//   - A single "N tool calls" collapsible aggregates ALL tool_uses.
	//   - When expanded, the body interleaves per-source-message content:
	//     for the 2nd-and-later tool_call messages, their reasoning and
	//     inline text render inside the collapsible, right before their
	//     tool_use rows, so the thought that preceded each tool stays
	//     attached to the tool.

	interface ToolResultMsg {
		content: string;
		exit_code?: number | null;
		tool_name?: string | null;
		metadata?: string | Record<string, unknown> | null;
	}

	interface ToolMessage {
		id?: string;
		content: string;
		model_id?: string | null;
		created_at?: string;
	}

	interface Props {
		messages: ToolMessage[];
		resultsByToolUseId?: Record<string, ToolResultMsg>;
		lineColor?: string;
		/** Model id → user-facing display name (spec §2.1); the header shows this, never the raw id. */
		modelDisplay?: (modelId: string | null) => string;
		/** The main agent's configured name (#339); labels the turn header in a main thread. */
		agentName?: string | null;
		/** In an aux thread, the aux identity's name; takes precedence over `agentName`. */
		auxAgentName?: string | null;
	}

	const {
		messages,
		resultsByToolUseId = {},
		lineColor = "var(--rule-soft)",
		modelDisplay = (modelId: string | null) => modelId ?? "",
		agentName = null,
		auxAgentName = null,
	}: Props = $props();

	const roleLabel = $derived(resolveAssistantLabel({ auxAgentName, agentName }) ?? "Agent");

	const parsedMessages = $derived(messages.map((m) => parseToolCallContent(m.content)));
	const firstParsed = $derived(parsedMessages[0]);
	// Use the first non-null model_id in the group rather than messages[0].
	// When a turn starts with a system-injected synthetic tool_call (typically
	// retrieve_task), messages[0].model_id is null because the row was forged
	// by the scheduler, not produced by the agent. The model_id we want to
	// display in the AGENT header lives on the first real assistant-produced
	// tool_call message that follows.
	const headModelId = $derived.by(() => {
		const id = messages.find((m) => m.model_id)?.model_id ?? null;
		return id ? modelDisplay(id) : null;
	});

	const allToolUses = $derived(parsedMessages.flatMap((p) => p.toolUses));
	const totalCount = $derived(allToolUses.length);
	const scheduledTaskRefs = $derived(extractScheduledTaskRefs(allToolUses, resultsByToolUseId));

	// Parse each result once: the expanded body renders it, and the collapsed
	// row header peeks at its images (#459) so an image read is visible without
	// opening the row.
	const parsedResults = $derived.by(() => {
		const out: Record<string, ToolResultDisplay> = {};
		for (const tu of allToolUses) {
			const result = resultsByToolUseId[tu.id];
			if (result) out[tu.id] = parseToolResultContent(result.content, tu.name);
		}
		return out;
	});

	const PEEK_MAX = 3;

	function peekImages(display: ToolResultDisplay | undefined): VisualMediaItem[] {
		if (!display) return [];
		return display.parts
			.filter((p): p is VisualMediaItem => p.kind === "image" || p.kind === "video")
			.slice(0, PEEK_MAX);
	}

	const summaryNames = $derived.by(() => {
		const names = allToolUses.map((t) => t.name);
		const uniq: string[] = [];
		for (const n of names) {
			if (!uniq.includes(n)) uniq.push(n);
			if (uniq.length > 3) break;
		}
		return uniq;
	});

	// Render the first message's inline text via markdown up front. Each
	// subsequent message's inline text renders with a lazily-loaded render
	// cached by message index inside `innerRendered`.
	let renderedFirstText = $state("");

	$effect(() => {
		const txt = firstParsed?.inlineText ?? "";
		if (!txt) {
			renderedFirstText = "";
			return;
		}
		renderMarkdown(txt)
			.then((html) => {
				renderedFirstText = html;
			})
			.catch((err: unknown) => {
				console.error("[markdown] renderMarkdown failed:", err);
				renderedFirstText = "";
			});
	});

	let innerRendered = $state<Record<number, string>>({});

	$effect(() => {
		// Only render inline text for 2nd-and-later messages; index 0 is
		// handled by renderedFirstText above. Read innerRendered via
		// untrack() so writing the freshly-rendered HTML back into it
		// doesn't retrigger this effect — that used to produce an
		// infinite update loop that tripped Svelte's scheduler and broke
		// unrelated click handlers elsewhere on the page.
		for (let i = 1; i < parsedMessages.length; i++) {
			const txt = parsedMessages[i].inlineText;
			if (!txt) continue;
			const alreadyRendered = untrack(() => innerRendered[i]);
			if (alreadyRendered) continue;
			const idx = i;
			renderMarkdown(txt)
				.then((html) => {
					innerRendered = { ...innerRendered, [idx]: html };
				})
				.catch((err: unknown) => {
					console.error("[markdown] renderMarkdown failed:", err);
				});
		}
	});

	let expanded = $state(false);
	let expandedTools = $state(new Set<string>());

	function toggleGroup(): void {
		expanded = !expanded;
	}

	function toggleTool(id: string): void {
		const next = new Set(expandedTools);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		expandedTools = next;
	}
</script>

<div class="tool-call-card" style="--line-color: {lineColor}">
	<div class="role-row">
		<span class="role">{roleLabel}</span>
		{#if headModelId}
			<span class="model mono">{headModelId}</span>
		{/if}
	</div>

	{#if firstParsed && (firstParsed.thinkingText || firstParsed.redactedThinking)}
		<ReasoningBlock
			text={firstParsed.thinkingText}
			redacted={firstParsed.redactedThinking && !firstParsed.thinkingText}
			{lineColor}
		/>
	{/if}

	{#if firstParsed?.inlineText}
		{#if renderedFirstText}
			<div class="inline-text md-content" use:mermaid={renderedFirstText}>
				{@html renderedFirstText}
			</div>
		{:else}
			<div class="inline-text">{firstParsed.inlineText}</div>
		{/if}
	{/if}

	{#if firstParsed?.raw}
		<pre class="raw-fallback">{firstParsed.raw}</pre>
	{/if}

	{#if scheduledTaskRefs.length > 0}
		<div class="scheduled-tasks">
			{#each scheduledTaskRefs as ref (ref.toolUseId)}
				<TaskCard taskId={ref.taskId} {lineColor} />
			{/each}
		</div>
	{/if}

	{#if totalCount > 0}
		<div class="tg">
			<button type="button" class="tg-header" onclick={toggleGroup} aria-expanded={expanded}>
				<span class="tg-chevron">
					{#if expanded}<ChevronUp size={12} />{:else}<ChevronDown size={12} />{/if}
				</span>
				<span class="tg-count">{totalCount} tool call{totalCount === 1 ? "" : "s"}</span>
				<span class="tg-summary">
					{summaryNames.slice(0, 3).join(" · ")}{#if summaryNames.length === 3 && totalCount > 3}
						· +{totalCount - 3}{/if}
				</span>
			</button>

			{#if expanded}
				<div class="tg-body">
					{#each parsedMessages as p, idx}
						{#if idx > 0 && (p.thinkingText || p.redactedThinking)}
							<ReasoningBlock
								text={p.thinkingText}
								redacted={p.redactedThinking && !p.thinkingText}
								{lineColor}
							/>
						{/if}
						{#if idx > 0 && p.inlineText}
							{@const inner = innerRendered[idx]}
							{#if inner}
								<div class="inline-text md-content inner-inline" use:mermaid={inner}>
									{@html inner}
								</div>
							{:else}
								<div class="inline-text inner-inline">{p.inlineText}</div>
							{/if}
						{/if}
						{#each p.toolUses as tu (tu.id)}
							{@const result = resultsByToolUseId[tu.id]}
							{@const display = parsedResults[tu.id]}
							{@const peek = peekImages(display)}
							{@const isErr = result && result.exit_code != null && result.exit_code !== 0}
							{@const exitCode = result?.exit_code ?? display?.shell?.exitCode ?? null}
							{@const shell = display?.shell}
							{@const guard = display?.guard}
							{@const hasBody = display
								? guard
									? true
									: shell
										? Boolean(
												shell.notes || shell.guards.length > 0 || shell.stdout || shell.stderr,
											)
										: display.parts.length > 0
								: false}
							{@const isOpen = expandedTools.has(tu.id)}
							<div class="tool-row" class:tool-row-expanded={isOpen}>
								<button type="button" class="tool-row-header" onclick={() => toggleTool(tu.id)}>
									<!-- #534: completion state leads the row, like the TUI's one-line tools. -->
									{#if result}
										<span class="tr-icon tr-done" class:tr-error={isErr}>
											{#if isErr}<X size={12} />{:else}<Check size={12} />{/if}
										</span>
									{:else}
										<span class="tr-icon"><Wrench size={12} /></span>
									{/if}
									<span class="tr-name">{tu.name}</span>
									{#if guard}
										<span class="tr-guard-badge" data-guard-action={guard.action}
											>{guard.guard} · {guard.action}</span
										>
									{/if}
									{#if !isOpen}
										<span class="tr-preview">{previewToolInput(tu.name, tu.input)}</span>
										{#if peek.length > 0}
											<span class="tr-peek" aria-label="Result media preview">
												{#each peek as item, peekIdx (peekIdx)}
													{#if item.kind === "video"}
														<!-- svelte-ignore a11y_media_has_caption -->
														<video src={item.src} preload="metadata" muted></video>
													{:else}
														<img src={item.src} alt={item.alt} loading="lazy" />
													{/if}
												{/each}
											</span>
										{/if}
									{/if}
									{#if result && ((isErr && exitCode != null) || display?.duration)}
										<span class="tr-meta">
											{#if isErr && exitCode != null}<span class="tr-exit">exit {exitCode}</span
												>{/if}
											{#if display?.duration}<span class="tr-duration">{display.duration}</span
												>{/if}
										</span>
									{/if}
									<span class="tr-toggle">
										{#if isOpen}<ChevronUp size={11} />{:else}<ChevronDown size={11} />{/if}
									</span>
								</button>

								{#if isOpen}
									<ToolInputView name={tu.name} input={tu.input} />
									{#if result && display}
										{#if hasBody}
											<div class="tr-divider"></div>
											<div class="tr-result">
												{#if guard}
													<!-- #581: guard verdicts render as a uniform banner, never a raw error. -->
													<div
														class="tr-guard"
														data-guard={guard.guard}
														data-guard-action={guard.action}
													>
														<div class="tr-guard-head">
															<span class="tr-guard-label">guard</span>
															<span class="tr-guard-id">{guard.guard} · {guard.action}</span>
														</div>
														<div class="tr-guard-summary">{guard.summary}</div>
														{#each guard.detail ?? [] as line, lineIdx (lineIdx)}
															<div class="tr-guard-detail">{line}</div>
														{/each}
													</div>
												{:else if shell}
													{#each shell.guards as g, gIdx (gIdx)}
														<div
															class="tr-guard tr-guard-inline"
															data-guard={g.guard}
															data-guard-action={g.action}
														>
															<span class="tr-guard-id">{g.guard} · {g.action}</span>
															<span class="tr-guard-summary">{g.summary}</span>
														</div>
													{/each}
													<!-- #534: stream labels only when stderr has content. -->
													{#if shell.notes}
														<pre class="tr-output tr-output-notes">{shell.notes}</pre>
													{/if}
													{#if shell.stdout}
														<pre
															class="tr-output"
															class:tr-output-error={isErr && !shell.stderr}>{shell.stdout}</pre>
													{/if}
													{#if shell.stderr}
														<div class="tr-stream-label">stderr</div>
														<pre
															class="tr-output tr-output-stderr"
															class:tr-output-error={isErr}>{shell.stderr}</pre>
													{/if}
												{:else}
													{#each groupMedia(display.parts) as part, partIdx (partIdx)}
														{#if part.kind === "text"}
															<pre class="tr-output" class:tr-output-error={isErr}>{part.text}</pre>
														{:else if part.kind === "gallery"}
															<div class="tr-image">
																<MediaGallery items={part.items} />
															</div>
														{:else}
															<div class="tr-attachment">{part.label}</div>
														{/if}
													{/each}
												{/if}
											</div>
										{/if}
									{:else}
										<div class="tr-pending">
											<Cog size={11} /> <span>Awaiting result…</span>
										</div>
									{/if}
								{/if}
							</div>
						{/each}
					{/each}
				</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.tool-call-card {
		position: relative;
		padding: 4px 0 16px;
		line-height: 1.55;
	}

	.role-row {
		display: flex;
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

	.model {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-4);
		letter-spacing: 0.04em;
	}

	.inline-text {
		font-size: 14.5px;
		line-height: 1.65;
		color: var(--ink);
		font-family: var(--font-display);
		font-weight: 400;
		word-wrap: break-word;
		margin-bottom: 10px;
	}

	.inner-inline {
		margin-bottom: 6px;
	}

	.raw-fallback {
		margin: 6px 0;
		padding: 8px 10px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
		white-space: pre-wrap;
		word-break: break-all;
	}

	.tg {
		margin: 0;
	}

	.tg-header {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		padding: 8px 12px;
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--line-color);
		cursor: pointer;
		text-align: left;
		font: inherit;
		color: inherit;
	}

	.tg-header:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}

	.tg-chevron {
		color: var(--ink-3);
		display: flex;
		align-items: center;
	}

	.tg-count {
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 600;
		color: var(--ink);
		flex-shrink: 0;
	}

	.tg-summary {
		font-family: var(--font-mono);
		font-size: 11.5px;
		color: var(--ink-4);
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.tg-body {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-top: 6px;
	}

	.tool-row {
		background: var(--paper-2);
		border: 1px solid var(--rule-faint);
		border-left: 3px solid var(--line-color);
		overflow: hidden;
	}

	.tool-row-expanded {
		border-color: var(--rule-soft);
	}

	.tool-row-header {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		padding: 7px 11px;
		background: transparent;
		border: none;
		cursor: pointer;
		text-align: left;
		font: inherit;
		color: inherit;
	}

	.tool-row-header:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}

	.tr-icon {
		color: var(--accent);
		display: flex;
		align-items: center;
		opacity: 0.85;
	}

	.tr-name {
		font-family: var(--font-mono);
		font-weight: 600;
		font-size: 11.5px;
		color: var(--accent);
		flex-shrink: 0;
	}

	.tr-preview {
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.tr-done {
		color: var(--ok);
		opacity: 1;
	}

	.tr-error {
		color: var(--err);
	}

	.tr-toggle {
		color: var(--ink-4);
		display: flex;
		align-items: center;
	}

	.tr-peek {
		display: flex;
		gap: 3px;
		flex-shrink: 0;
	}

	.tr-peek img,
	.tr-peek video {
		width: 28px;
		height: 28px;
		object-fit: cover;
		border: 1px solid var(--rule-faint);
		border-radius: 3px;
	}

	.tr-divider {
		height: 1px;
		background: var(--rule-faint);
	}

	.tr-output {
		margin: 0;
		padding: 8px 11px;
		background: var(--paper);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ok);
		white-space: pre-wrap;
		word-break: break-all;
		overflow-x: auto;
		line-height: 1.5;
	}

	.tr-output-error {
		background: rgba(178, 34, 34, 0.06);
		color: var(--err);
	}

	.tr-image {
		padding: 8px 11px;
		background: var(--paper);
	}

	.tr-attachment {
		padding: 4px 11px;
		background: var(--paper);
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10.5px;
		color: var(--ink-4);
	}

	.tr-meta {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-left: auto;
		flex-shrink: 0;
		font-family: var(--font-body);
		font-variant-numeric: tabular-nums;
		font-size: 10.5px;
		color: var(--ink-4);
	}

	.tr-exit {
		color: var(--err);
	}

	.tr-stream-label {
		padding: 4px 11px 0;
		background: var(--paper);
		border-top: 1px solid var(--rule-faint);
		font-family: var(--font-body);
		font-size: 10.5px;
		letter-spacing: 0.04em;
		color: var(--ink-4);
	}

	.tr-output-stderr {
		color: var(--ink-2);
	}

	.tr-output-notes {
		color: var(--ink-4);
	}

	/* #581: one visual language for every tool guard verdict. */
	.tr-guard {
		padding: 8px 11px;
		background: var(--paper);
		border-left: 3px solid var(--warn, #c98a00);
		font-family: var(--font-mono);
		font-size: 11px;
		line-height: 1.5;
		color: var(--ink-2);
	}

	.tr-guard[data-guard-action="blocked"] {
		border-left-color: var(--err);
	}

	.tr-guard-inline {
		display: flex;
		gap: 8px;
		padding: 4px 11px;
	}

	.tr-guard-head {
		display: flex;
		gap: 8px;
		align-items: baseline;
		margin-bottom: 2px;
	}

	.tr-guard-label {
		font-family: var(--font-body);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.1em;
		text-transform: uppercase;
		color: var(--ink-4);
	}

	.tr-guard-id,
	.tr-guard-badge {
		font-weight: 600;
		color: var(--warn, #c98a00);
		flex-shrink: 0;
	}

	.tr-guard[data-guard-action="blocked"] .tr-guard-id,
	.tr-guard-badge[data-guard-action="blocked"] {
		color: var(--err);
	}

	.tr-guard-badge {
		font-family: var(--font-mono);
		font-size: 10.5px;
	}

	.tr-guard-summary {
		color: var(--ink);
		white-space: pre-wrap;
	}

	.tr-guard-detail {
		color: var(--ink-3);
		white-space: pre-wrap;
	}

	.tr-pending {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 8px 11px;
		border-top: 1px solid var(--rule-faint);
		background: var(--paper);
		font-family: var(--font-display);
		font-size: 11.5px;
		color: var(--ink-3);
		font-style: italic;
	}
</style>

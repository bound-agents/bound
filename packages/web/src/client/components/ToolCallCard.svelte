<script lang="ts">
	import { resolveAssistantLabel } from "@bound/shared/message-sender";
	import {
		Check,
		ChevronDown,
		ChevronUp,
		Cog,
		FileSearch,
		LoaderCircle,
		Wrench,
		X,
	} from "lucide-svelte";
	import { untrack } from "svelte";
	import type { FileMetadata } from "../lib/file-tree";
	import { EMPTY_LIVE_TOOLS, formatElapsed, type LiveToolState } from "../lib/live-tool-activity";
	import { renderMarkdown } from "../lib/markdown";
	import { enhanceMarkdown } from "../lib/md-enhance";
	import { groupMedia, type VisualMediaItem } from "../lib/media-gallery";
	import { remoteImageUrl } from "../lib/remote-image";
	import { extractScheduledTaskRefs } from "../lib/scheduled-task-cards";
	import { parseToolCallContent } from "../lib/tool-call-content";
	import { previewToolInput } from "../lib/tool-input-format";
	import {
		formatOffloadSize,
		parseToolResultContent,
		type ToolResultDisplay,
		type ToolResultOffload,
	} from "../lib/tool-result-content";
	import {
		isReadTool,
		parseProcessTable,
		parseReadResult,
		queryResultTable,
		type ReadSection,
		type ResultTable as ResultTableData,
		summarizeEditInput,
		unifiedDiffStats,
	} from "../lib/tool-result-renderers";
	import CodeLines from "./CodeLines.svelte";
	import CopyButton from "./CopyButton.svelte";
	import FilePreviewModal from "./FilePreviewModal.svelte";
	import MediaGallery from "./MediaGallery.svelte";
	import ReasoningBlock from "./ReasoningBlock.svelte";
	import ResultTable from "./ResultTable.svelte";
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
	//   - Calls still running (#628) surface as live cards under the group
	//     header while it is collapsed, and as a running row when expanded;
	//     the same row settles in place when the result lands.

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
		/** In-flight tool calls by tool_use id (#628): start time and latest MCP progress. */
		liveTools?: LiveToolState;
		/** Tool rows a transcript search opened (#631); they render expanded. */
		forceOpenToolIds?: ReadonlySet<string>;
		/** The tool row holding the active search hit, highlighted. */
		activeToolUseId?: string | null;
	}
	const {
		messages,
		resultsByToolUseId = {},
		lineColor = "var(--rule-soft)",
		modelDisplay = (modelId: string | null) => modelId ?? "",
		agentName = null,
		auxAgentName = null,
		liveTools = EMPTY_LIVE_TOOLS,
		forceOpenToolIds = new Set<string>(),
		activeToolUseId = null,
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

	// #628: calls that have started running and have no result yet.
	const runningUses = $derived(
		allToolUses.filter((tu) => !resultsByToolUseId[tu.id] && liveTools.has(tu.id)),
	);

	// One clock for every running card; it only ticks while something runs.
	let now = $state(Date.now());
	$effect(() => {
		if (runningUses.length === 0) return;
		now = Date.now();
		const timer = setInterval(() => {
			now = Date.now();
		}, 1000);
		return () => clearInterval(timer);
	});

	const PEEK_MAX = 3;

	function peekImages(display: ToolResultDisplay | undefined): VisualMediaItem[] {
		if (!display) return [];
		return display.parts
			.filter((p): p is VisualMediaItem => p.kind === "image" || p.kind === "video")
			.slice(0, PEEK_MAX);
	}

	function textOf(display: ToolResultDisplay | undefined): string {
		if (!display) return "";
		return display.parts
			.filter((p): p is { kind: "text"; text: string } => p.kind === "text")
			.map((p) => p.text)
			.join("\n");
	}

	/** What a tool result's copy button copies: the streams for shells, else the text body. */
	function copyTextFor(display: ToolResultDisplay): string {
		if (display.shell) {
			return [display.shell.stdout, display.shell.stderr].filter(Boolean).join("\n");
		}
		return textOf(display);
	}

	// #630: structured projections. Only text-only, non-error bodies qualify.
	function targetPath(input: unknown): string | null {
		if (!input || typeof input !== "object") return null;
		const rec = input as Record<string, unknown>;
		if (typeof rec.file_path === "string") return rec.file_path;
		if (typeof rec.path === "string") return rec.path;
		return null;
	}

	function readSectionsFor(
		name: string,
		input: unknown,
		display: ToolResultDisplay,
		isErr: boolean,
	): ReadSection[] | null {
		if (isErr || !isReadTool(name) || display.guard || display.offload) return null;
		if (!display.parts.every((p) => p.kind === "text")) return null;
		return parseReadResult(textOf(display), targetPath(input));
	}

	function tableFor(
		name: string,
		result: ToolResultMsg,
		display: ToolResultDisplay,
		isErr: boolean,
	): ResultTableData | null {
		if (isErr || display.guard || display.offload) return null;
		if (name === "query") return queryResultTable(result.content, result.metadata);
		if (
			(name === "boundless_processes" || name.endsWith("_processes")) &&
			display.parts.every((p) => p.kind === "text")
		) {
			return parseProcessTable(textOf(display));
		}
		return null;
	}

	/** `+N −M` for edit calls: from the input hunks, or a unified diff in the result. */
	function editStat(
		name: string,
		input: unknown,
		display: ToolResultDisplay | undefined,
	): { added: number; removed: number } | null {
		const fromInput = summarizeEditInput(name, input);
		if (fromInput) return { added: fromInput.added, removed: fromInput.removed };
		return display ? unifiedDiffStats(textOf(display)) : null;
	}

	// #629: open an offloaded result's full output in the file preview modal.
	// The modal fetches lazily on mount, so nothing loads until the click.
	let offloadPreview = $state<{
		file: FileMetadata;
		missing: string;
		query?: { metadata: ToolResultMsg["metadata"] };
	} | null>(null);

	function inspectOffload(
		offload: ToolResultOffload,
		query?: { metadata: ToolResultMsg["metadata"] },
	): void {
		if (!offload.path) return;
		offloadPreview = {
			query,
			file: {
				path: offload.path,
				size_bytes: offload.chars ?? 1,
				is_binary: 0,
			} as unknown as FileMetadata,
			missing:
				"The offloaded output is no longer available — the file was pruned or lives on another host.",
		};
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

	// A search hit inside this group opens it without touching the user's toggles.
	const forcedOpen = $derived(allToolUses.some((tu) => forceOpenToolIds.has(tu.id)));
	const groupOpen = $derived(expanded || forcedOpen);

	function toggleGroup(): void {
		expanded = !groupOpen;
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
			<div class="inline-text md-content" use:enhanceMarkdown={renderedFirstText}>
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

	{#snippet liveTail(tu: { id: string; name: string })}
		{@const live = liveTools.get(tu.id)}
		{#if live?.progress}
			<div class="live-progress">{live.progress}</div>
		{/if}
		{#if live?.tail}
			<pre class="live-tail">{live.tail}</pre>
		{/if}
	{/snippet}

	{#if totalCount > 0}
		<div class="tg">
			<button type="button" class="tg-header" onclick={toggleGroup} aria-expanded={groupOpen}>
				<span class="tg-chevron">
					{#if groupOpen}<ChevronUp size={12} />{:else}<ChevronDown size={12} />{/if}
				</span>
				<span class="tg-count">{totalCount} tool call{totalCount === 1 ? "" : "s"}</span>
				<span class="tg-summary">
					{summaryNames.slice(0, 3).join(" · ")}{#if summaryNames.length === 3 && totalCount > 3}
						· +{totalCount - 3}{/if}
				</span>
				{#if runningUses.length > 0}
					<span class="tg-running">{runningUses.length} running</span>
				{/if}
			</button>

			{#if !groupOpen && runningUses.length > 0}
				<!-- #628: in-flight calls stay visible while the group is collapsed. -->
				<div class="live-tools">
					{#each runningUses as tu (tu.id)}
						{@const live = liveTools.get(tu.id)}
						<div class="live-tool" data-live-tool-id={tu.id}>
							<div class="live-tool-head">
								<span class="tr-icon live-spin"><LoaderCircle size={12} /></span>
								<span class="tr-name">{tu.name}</span>
								<span class="tr-preview">{previewToolInput(tu.name, tu.input)}</span>
								<span class="tr-meta">
									<span class="live-elapsed">{live ? formatElapsed(now - live.startedAt) : ""}</span
									>
								</span>
							</div>
							{@render liveTail(tu)}
						</div>
					{/each}
				</div>
			{/if}

			{#if groupOpen}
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
								<div class="inline-text md-content inner-inline" use:enhanceMarkdown={inner}>
									{@html inner}
								</div>
							{:else}
								<div class="inline-text inner-inline">{p.inlineText}</div>
							{/if}
						{/if}
						{#each p.toolUses as tu (tu.id)}
							{@const result = resultsByToolUseId[tu.id]}
							{@const display = parsedResults[tu.id]}
							{@const live = result ? undefined : liveTools.get(tu.id)}
							{@const peek = peekImages(display)}
							{@const isErr = Boolean(result && result.exit_code != null && result.exit_code !== 0)}
							{@const exitCode = result?.exit_code ?? display?.shell?.exitCode ?? null}
							{@const shell = display?.shell}
							{@const guard = display?.guard}
							{@const offload = display?.offload}
							{@const stat = editStat(tu.name, tu.input, display)}
							{@const hasBody = display
								? guard || offload
									? true
									: shell
										? Boolean(
												shell.notes || shell.guards.length > 0 || shell.stdout || shell.stderr,
											)
										: display.parts.length > 0
								: false}
							{@const isOpen = expandedTools.has(tu.id) || forceOpenToolIds.has(tu.id)}
							<div
								class="tool-row"
								class:tool-row-expanded={isOpen}
								class:tool-row-running={Boolean(live)}
								class:search-active={activeToolUseId === tu.id}
								data-tool-use-id={tu.id}
							>
								<button type="button" class="tool-row-header" onclick={() => toggleTool(tu.id)}>
									<!-- #534: completion state leads the row, like the TUI's one-line tools. -->
									{#if result}
										<span class="tr-icon tr-done" class:tr-error={isErr}>
											{#if isErr}<X size={12} />{:else}<Check size={12} />{/if}
										</span>
									{:else if live}
										<span class="tr-icon live-spin"><LoaderCircle size={12} /></span>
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
														{@const remote = remoteImageUrl(item.src, document)}
														{#if remote}
															<span>Image from {remote.hostname}</span>
														{:else}
															<img src={item.src} alt={item.alt} loading="lazy" />
														{/if}
													{/if}
												{/each}
											</span>
										{/if}
									{/if}
									{#if stat || live || (result && ((isErr && exitCode != null) || display?.duration || offload))}
										<span class="tr-meta">
											{#if stat}<span class="tr-stat"
													><span class="tr-stat-add">+{stat.added}</span>
													<span class="tr-stat-del">-{stat.removed}</span></span
												>{/if}
											{#if offload}<span class="tr-offload-badge">offloaded</span>{/if}
											{#if live}<span class="live-elapsed"
													>{formatElapsed(now - live.startedAt)}</span
												>{/if}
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

								{#if live && !isOpen}
									{@render liveTail(tu)}
								{/if}

								{#if isOpen}
									<ToolInputView name={tu.name} input={tu.input} />
									{#if result && display}
										{#if hasBody}
											{@const readSections = readSectionsFor(tu.name, tu.input, display, isErr)}
											{@const table = readSections
												? null
												: tableFor(tu.name, result, display, isErr)}
											<div class="tr-divider"></div>
											<div class="tr-result">
												{#if !guard && !offload}
													<div class="tr-result-actions">
														<CopyButton
															text={() => copyTextFor(display)}
															label="Copy tool output"
														/>
													</div>
												{/if}
												{#if offload}
													<!-- #629: the pointer's agent coaching never reaches the operator. -->
													<div class="tr-offload" data-offload-available={offload.available}>
														<span class="tr-offload-size">{formatOffloadSize(offload.chars)}</span>
														{#if offload.path}<span class="tr-offload-path">{offload.path}</span
															>{/if}
														{#if offload.available && offload.path}
															<button
																type="button"
																class="tr-offload-inspect"
																onclick={() =>
																	inspectOffload(
																		offload,
																		tu.name === "query" && !isErr
																			? { metadata: result.metadata }
																			: undefined,
																	)}
															>
																<FileSearch size={11} /> Inspect output
															</button>
														{:else}
															<span class="tr-offload-gone">output pruned</span>
														{/if}
													</div>
												{:else if guard}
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
												{:else if readSections}
													<!-- #630: reads highlight by the target file's language. -->
													{#each readSections as section, sIdx (sIdx)}
														<div class="tr-read">
															{#if section.path && readSections.length > 1}
																<div class="tr-read-path">{section.path}</div>
															{/if}
															{#if section.lines.length > 0}
																<CodeLines
																	lines={section.lines}
																	startLine={section.startLine}
																	lang={section.lang}
																/>
															{/if}
															{#each section.notes as note, nIdx (nIdx)}
																<div class="tr-read-note">{note}</div>
															{/each}
														</div>
													{/each}
												{:else if table}
													<ResultTable {table} />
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
									{:else if live}
										<div class="tr-pending tr-running">
											<LoaderCircle size={11} />
											<span>Running · {formatElapsed(now - live.startedAt)}</span>
										</div>
										{@render liveTail(tu)}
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

{#if offloadPreview}
	<FilePreviewModal
		file={offloadPreview.file}
		unavailableText={offloadPreview.missing}
		query={offloadPreview.query}
		onClose={() => (offloadPreview = null)}
	/>
{/if}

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
	/* #628: in-flight tool cards. */
	.tg-running {
		flex-shrink: 0;
		font-family: var(--font-body);
		font-size: 10.5px;
		color: var(--accent);
	}

	.live-tools {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-top: 4px;
	}

	.live-tool {
		background: var(--paper-2);
		border: 1px solid var(--rule-faint);
		border-left: 3px solid var(--line-color);
	}

	.live-tool-head {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 7px 11px;
	}

	.live-spin {
		animation: live-spin 1.1s linear infinite;
	}

	@keyframes live-spin {
		to {
			transform: rotate(360deg);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.live-spin {
			animation: none;
		}
	}

	.live-elapsed {
		color: var(--accent);
	}

	.live-tail {
		margin: 0.25rem 0;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		max-height: 14em;
		overflow: auto;
		font-size: 0.8em;
	}
	.live-progress {
		padding: 2px 11px 6px;
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-3);
	}

	.tr-running {
		font-style: normal;
		color: var(--accent);
	}

	.search-active {
		outline: 2px solid var(--accent);
		outline-offset: -1px;
	}

	/* #631: copy control on expanded results. */
	.tr-result {
		position: relative;
	}

	.tr-result-actions {
		position: absolute;
		top: 4px;
		right: 6px;
		z-index: 1;
	}

	/* #629: offloaded result summary. */
	.tr-offload {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding: 7px 11px;
		background: var(--paper);
		font-family: var(--font-mono);
		font-size: 11px;
		color: var(--ink-3);
	}

	.tr-offload-size {
		font-variant-numeric: tabular-nums;
		color: var(--ink-2);
	}

	.tr-offload-path {
		overflow-wrap: anywhere;
		color: var(--ink-4);
	}

	.tr-offload-inspect {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		margin-left: auto;
		padding: 2px 8px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		font: inherit;
		color: var(--ink-2);
		cursor: pointer;
	}

	.tr-offload-inspect:hover {
		border-color: var(--ink-3);
	}

	.tr-offload-gone,
	.tr-offload-badge {
		font-style: italic;
		color: var(--ink-4);
	}

	/* #630: edit stats and read sections. */
	.tr-stat {
		display: inline-flex;
		gap: 4px;
		font-weight: 600;
	}

	.tr-stat-add {
		color: var(--ok);
	}

	.tr-stat-del {
		color: var(--err);
	}

	.tr-read {
		padding: 6px 11px 8px;
		background: var(--paper);
	}

	.tr-read-path,
	.tr-read-note {
		font-family: var(--font-mono);
		font-size: 10.5px;
		color: var(--ink-4);
		padding: 2px 0;
	}
</style>

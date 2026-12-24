<script lang="ts">
	import { Download, X } from "lucide-svelte";
	import { onDestroy, onMount } from "svelte";
	import { client } from "../lib/bound";
	import { extensionToLanguage, getFileCategory } from "../lib/file-categories";
	import type { FileMetadata } from "../lib/file-tree";
	import { enhanceMarkdown } from "../lib/md-enhance";
	import { queryResultTable } from "../lib/tool-result-renderers";
	import ResultTable from "./ResultTable.svelte";

	// Re-parent to the app root so the modal escapes Page's stacking context
	// (z-index 2, below the top bar) while staying inside Svelte's event root.
	function portal(node: HTMLElement) {
		const root = document.getElementById("app");
		if (root) root.appendChild(node);
		return { destroy: () => node.remove() };
	}

	interface Props {
		file: FileMetadata;
		onClose: () => void;
		/**
		 * Shown instead of the raw fetch error when the file cannot be loaded —
		 * e.g. an offloaded tool result whose file was pruned (#629).
		 */
		unavailableText?: string | null;
		/** The originating query's sidecar, when previewing offloaded query output. */
		query?: { metadata: string | Record<string, unknown> | null | undefined };
	}

	const { file, onClose, unavailableText = null, query }: Props = $props();

	let content = $state<string | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let renderedHtml = $state<string | null>(null);
	let blobUrl = $state<string | null>(null);
	const queryTable = $derived(
		query && content !== null ? queryResultTable(content, query.metadata) : null,
	);

	let modalRef: HTMLDivElement | undefined;
	let previouslyFocused: HTMLElement | null = null;

	const category = $derived(getFileCategory(file.path.split("/").pop() || "", file.is_binary));

	onMount(async () => {
		// Trap focus first so Escape closes the preview while content loads.
		setupFocusTrap();
		await fetchContent();
	});

	onDestroy(() => {
		if (blobUrl) URL.revokeObjectURL(blobUrl);
		previouslyFocused?.focus();
	});

	async function fetchContent(): Promise<void> {
		try {
			loading = true;
			error = null;
			const data = await client.getFile(file.path);

			if (data.content === null || data.size_bytes === 0) {
				content = "";
				loading = false;
				return;
			}

			content = data.content;
			if (query) return;

			// Render based on category
			if (category === "code") {
				const ext = `.${(file.path.split(".").pop() || "").toLowerCase()}`;
				const lang = extensionToLanguage(ext) || "plaintext";
				const { highlightCode } = await import("../lib/markdown");
				if (content) {
					renderedHtml = await highlightCode(content, lang);
				}
			} else if (category === "markdown") {
				const { renderMarkdown } = await import("../lib/markdown");
				if (content) {
					renderedHtml = await renderMarkdown(content);
				}
			} else if (category === "image") {
				const ext = file.path.split(".").pop()?.toLowerCase() || "";
				const mimeMap: Record<string, string> = {
					png: "image/png",
					jpg: "image/jpeg",
					jpeg: "image/jpeg",
					gif: "image/gif",
					svg: "image/svg+xml",
					webp: "image/webp",
				};
				const mime = mimeMap[ext] || "application/octet-stream";

				// SVG files from the agent VFS have is_binary=0 and raw XML text
				// content (not base64). Other image types have is_binary=1 and
				// base64-encoded content. Handle both cases.
				if (file.is_binary === 0) {
					// Raw text content (e.g., SVG XML)
					if (content) {
						const blob = new Blob([content], { type: mime });
						blobUrl = URL.createObjectURL(blob);
					}
				} else if (content) {
					// Base64-encoded binary content
					const binary = atob(content);
					const bytes = new Uint8Array(binary.length);
					for (let i = 0; i < binary.length; i++) {
						bytes[i] = binary.charCodeAt(i);
					}
					const blob = new Blob([bytes], { type: mime });
					blobUrl = URL.createObjectURL(blob);
				}
			}
			// "text" and "binary" categories use raw content directly in template
		} catch (err) {
			error = err instanceof Error ? err.message : "Failed to load file";
		} finally {
			loading = false;
		}
	}

	async function retry(): Promise<void> {
		await fetchContent();
	}

	function setupFocusTrap(): void {
		previouslyFocused = document.activeElement as HTMLElement;
		// Focus the modal container
		modalRef?.focus();
	}

	function handleKeydown(e: KeyboardEvent): void {
		if (e.key === "Escape") {
			e.preventDefault();
			onClose();
			return;
		}
		if (e.key === "Tab" && modalRef) {
			const focusable = modalRef.querySelectorAll<HTMLElement>(
				'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
			);
			if (focusable.length === 0) return;
			const first = focusable[0];
			const last = focusable[focusable.length - 1];
			if (e.shiftKey && document.activeElement === first) {
				e.preventDefault();
				last.focus();
			} else if (!e.shiftKey && document.activeElement === last) {
				e.preventDefault();
				first.focus();
			}
		}
	}

	function download(): void {
		window.location.href = `/api/files/download?path=${encodeURIComponent(file.path)}`;
	}
</script>

<div class="modal-backdrop" use:portal>
	<button class="backdrop-close" onclick={onClose} aria-label="Close file preview" tabindex={-1}
	></button>
	<div
		class="modal-panel"
		role="dialog"
		aria-modal="true"
		aria-label="File preview: {file.path.split('/').pop()}"
		bind:this={modalRef}
		tabindex={-1}
		onkeydown={handleKeydown}
	>
		<header class="modal-header">
			<h2 class="modal-title">{file.path.split("/").pop()}</h2>
			<div class="modal-actions">
				<button class="action-btn" onclick={download} title="Download file">
					<Download size={16} />
					<span>Download</span>
				</button>
				<button class="close-btn" onclick={onClose} title="Close" aria-label="Close preview">
					<X size={18} />
				</button>
			</div>
		</header>

		<div class="modal-body">
			{#if loading}
				<div class="modal-loading">
					<div class="loading-bar"></div>
					<p>Loading preview...</p>
				</div>
			{:else if error}
				<div class="modal-error">
					<p class="error-text">{unavailableText ?? error}</p>
					{#if !unavailableText}
						<button class="retry-btn" onclick={retry}>Retry</button>
					{/if}
				</div>
			{:else if content === "" || file.size_bytes === 0}
				<div class="modal-empty">
					<p>This file is empty</p>
				</div>
			{:else if queryTable}
				<ResultTable table={queryTable} />
			{:else if query}
				<pre class="preview-text">{content}</pre>
			{:else if category === "code" && renderedHtml}
				<div class="preview-code">{@html renderedHtml}</div>
			{:else if category === "markdown" && renderedHtml}
				<div class="preview-markdown" use:enhanceMarkdown={renderedHtml}>{@html renderedHtml}</div>
			{:else if category === "image" && blobUrl}
				<div class="preview-image">
					<img src={blobUrl} alt={file.path.split("/").pop()} />
				</div>
			{:else if category === "text"}
				<pre class="preview-text">{content}</pre>
			{:else}
				<div class="preview-binary">
					<p>Preview not available for this file type</p>
					<button class="download-btn-large" onclick={download}>
						<Download size={18} />
						<span>Download file</span>
					</button>
				</div>
			{/if}
		</div>
	</div>
</div>

<style>
	.modal-backdrop {
		position: fixed;
		inset: 0;
		z-index: 100;
		background: rgba(26, 24, 20, 0.55);
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 32px;
	}

	.backdrop-close {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		background: none;
		border: none;
		cursor: default;
		padding: 0;
	}

	.modal-panel {
		position: relative;
		z-index: 1;
		background: var(--paper);
		border: 1px solid var(--ink);
		border-radius: 0;
		width: min(960px, 100%);
		height: min(780px, 90vh);
		display: flex;
		flex-direction: column;
		overflow: hidden;
		box-shadow: 0 30px 60px rgba(0, 0, 0, 0.25);
		padding: 0;
	}

	.modal-panel:focus {
		outline: none;
	}

	.modal-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 14px 18px;
		border-bottom: 1px solid var(--ink);
		background: var(--paper-3);
		flex-shrink: 0;
	}

	.modal-title {
		margin: 0;
		font-family: var(--font-display);
		font-size: 14px;
		font-weight: 600;
		color: var(--ink);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.modal-actions {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-shrink: 0;
	}

	.action-btn {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 5px 12px;
		background: transparent;
		border: 1px solid var(--ink);
		color: var(--ink);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.15s ease;
		border-radius: 0;
	}

	.action-btn:hover {
		background: var(--paper-2);
	}

	.action-btn:focus {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	.close-btn {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 30px;
		height: 30px;
		background: transparent;
		border: 1px solid var(--rule-soft);
		color: var(--ink-2);
		cursor: pointer;
		transition: all 0.15s ease;
		border-radius: 0;
	}

	.close-btn:hover {
		background: var(--paper-2);
		color: var(--accent);
		border-color: var(--accent);
	}

	.close-btn:focus {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	.modal-body {
		flex: 1;
		overflow-y: auto;
		min-height: 0;
	}

	/* Loading state */
	.modal-loading {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 16px;
		padding: 48px 24px;
	}

	.modal-loading .loading-bar {
		width: 120px;
		height: 3px;
		background: var(--paper-3);
		position: relative;
		overflow: hidden;
	}

	.modal-loading .loading-bar::after {
		content: "";
		position: absolute;
		top: 0;
		left: -40%;
		width: 40%;
		height: 100%;
		background: var(--accent);
		animation: loadingSlide 1.2s ease-in-out infinite;
	}

	@keyframes loadingSlide {
		0% {
			left: -40%;
		}
		100% {
			left: 100%;
		}
	}

	.modal-loading p {
		color: var(--ink-3);
		font-size: 13px;
		margin: 0;
		font-style: italic;
	}

	.modal-error {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 16px;
		padding: 48px 24px;
	}

	.error-text {
		color: var(--err);
		font-size: 13.5px;
		margin: 0;
	}

	.retry-btn {
		padding: 6px 16px;
		background: transparent;
		border: 1px solid var(--ink);
		color: var(--ink);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 600;
		cursor: pointer;
		border-radius: 0;
	}

	.retry-btn:hover {
		background: var(--paper-2);
	}

	.modal-empty {
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 48px 24px;
	}

	.modal-empty p {
		color: var(--ink-4);
		font-size: 13px;
		margin: 0;
		font-style: italic;
	}

	.preview-code {
		padding: 0;
		overflow-x: auto;
		background: var(--paper-2);
	}

	.preview-code :global(pre) {
		margin: 0;
		padding: 20px 26px;
		font-family: var(--font-mono);
		font-size: 12.5px;
		line-height: 1.65;
		background: transparent;
	}

	.preview-markdown {
		padding: 24px 32px;
		font-family: var(--font-display);
		font-size: 14.5px;
		color: var(--ink);
		line-height: 1.65;
		max-width: 720px;
		margin: 0 auto;
	}

	.preview-markdown :global(h1) {
		font-size: 28px;
		font-weight: 700;
		letter-spacing: -0.015em;
		margin: 12px 0 12px;
		border-bottom: 1px solid var(--rule-soft);
		padding-bottom: 8px;
		color: var(--ink);
	}

	.preview-markdown :global(h2) {
		font-size: 20px;
		font-weight: 600;
		letter-spacing: -0.01em;
		margin: 28px 0 10px;
		color: var(--ink);
	}

	.preview-markdown :global(h3) {
		font-size: 16px;
		font-weight: 600;
		margin: 22px 0 8px;
		color: var(--ink);
	}

	.preview-markdown :global(code) {
		font-family: var(--font-mono);
		background: var(--paper-3);
		padding: 1px 5px;
		font-size: 12.5px;
		border: 1px solid var(--rule-faint);
	}

	.preview-markdown :global(pre) {
		background: var(--paper-2);
		border: 1px solid var(--rule-soft);
		border-left: 3px solid var(--accent);
		padding: 12px 14px;
		margin: 0 0 14px;
		overflow-x: auto;
	}

	.preview-markdown :global(pre code) {
		background: transparent;
		border: none;
		padding: 0;
	}

	.preview-markdown :global(blockquote) {
		margin: 0 0 14px;
		padding: 6px 14px;
		border-left: 3px solid var(--ink-4);
		color: var(--ink-2);
		font-family: var(--font-serif);
		font-style: italic;
	}

	.preview-markdown :global(a) {
		color: var(--accent);
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.preview-markdown :global(table) {
		width: 100%;
		border-collapse: collapse;
		margin: 0 0 14px;
		font-size: 13px;
	}

	.preview-markdown :global(th),
	.preview-markdown :global(td) {
		padding: 6px 10px;
		border-bottom: 1px solid var(--rule-faint);
		text-align: left;
	}

	.preview-markdown :global(th) {
		background: var(--paper-3);
		font-weight: 600;
	}

	.preview-image {
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 24px;
		background: repeating-conic-gradient(var(--paper-2) 0% 25%, var(--paper) 0% 50%) 50% / 20px 20px;
	}

	.preview-image img {
		max-width: 100%;
		max-height: calc(100vh - 200px);
		object-fit: contain;
		background: var(--paper);
		padding: 16px;
		border: 1px solid var(--rule-soft);
		box-shadow: 0 2px 0 var(--rule-soft);
	}

	.preview-text {
		margin: 0;
		padding: 20px 26px;
		font-family: var(--font-mono);
		font-size: 12.5px;
		color: var(--ink-2);
		line-height: 1.65;
		white-space: pre-wrap;
		word-break: break-word;
	}

	.preview-binary {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 20px;
		padding: 48px 24px;
		color: var(--ink-3);
	}

	.preview-binary p {
		font-size: 13px;
		margin: 0;
		font-style: italic;
	}

	.download-btn-large {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 20px;
		background: transparent;
		border: 1px solid var(--ink);
		color: var(--ink);
		font-family: var(--font-display);
		font-size: 12px;
		font-weight: 600;
		cursor: pointer;
		border-radius: 0;
	}

	.download-btn-large:hover {
		background: var(--paper-2);
	}

	@media (prefers-reduced-motion: reduce) {
		.modal-loading .loading-bar::after {
			animation: none;
		}
	}
</style>

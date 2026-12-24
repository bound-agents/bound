<script lang="ts">
	import { ChevronLeft, ChevronRight, Play, X } from "lucide-svelte";
	import { GALLERY_MAX_VISIBLE, galleryLayout, type VisualMediaItem } from "../lib/media-gallery";
	import { remoteImageUrl } from "../lib/remote-image";

	// Thumbnail grid for one or more media attachments (#475). Each tile opens a
	// lightbox with the full-size item; arrow keys and the side buttons page
	// through the whole set, including items hidden behind the `+N` tile.

	interface Props {
		items: VisualMediaItem[];
		maxVisible?: number;
	}

	const { items, maxVisible = GALLERY_MAX_VISIBLE }: Props = $props();

	const layout = $derived(galleryLayout(items.length, maxVisible));
	const visibleItems = $derived(items.slice(0, layout.visible));

	let openIndex = $state<number | null>(null);
	let loaded = $state<Set<string>>(new Set());
	const current = $derived(openIndex === null ? null : (items[openIndex] ?? null));

	function remote(item: VisualMediaItem): URL | null {
		return item.kind === "image" ? remoteImageUrl(item.src, document) : null;
	}

	function load(url: URL): void {
		loaded = new Set([...loaded, url.href]);
	}

	function open(index: number): void {
		openIndex = index;
	}

	function close(): void {
		openIndex = null;
	}

	function step(delta: number): void {
		if (openIndex === null || items.length === 0) return;
		openIndex = (openIndex + delta + items.length) % items.length;
	}

	function onKeydown(event: KeyboardEvent): void {
		if (openIndex === null) return;
		if (event.key === "Escape") {
			event.preventDefault();
			close();
		} else if (event.key === "ArrowRight") {
			event.preventDefault();
			step(1);
		} else if (event.key === "ArrowLeft") {
			event.preventDefault();
			step(-1);
		}
	}

	function onBackdropClick(event: MouseEvent): void {
		if (event.target === event.currentTarget) close();
	}

	function caption(item: VisualMediaItem): string | null {
		return item.alt && item.alt !== item.kind ? item.alt : null;
	}
</script>

<svelte:window onkeydown={onKeydown} />

<div
	class="media-gallery"
	class:media-gallery-single={layout.visible === 1}
	style="--gallery-columns: {layout.columns}"
>
	{#each visibleItems as item, idx (idx)}
		{@const isOverflowTile = layout.overflow > 0 && idx === layout.visible - 1}
		{@const url = remote(item)}
		{#if url && !loaded.has(url.href)}
			<button type="button" class="media-tile remote-tile" onclick={() => load(url)}>
				Load image from {url.hostname}
			</button>
		{:else}
			<button
				type="button"
				class="media-tile"
				aria-label={isOverflowTile
					? `Open ${caption(item) ?? item.kind} and ${layout.overflow} more`
					: `Open ${caption(item) ?? item.kind}`}
				onclick={() => open(idx)}
			>
				{#if item.kind === "video"}
					<!-- svelte-ignore a11y_media_has_caption -->
					<video src={item.src} preload="metadata" muted></video>
					<span class="media-play" aria-hidden="true"><Play size={18} /></span>
				{:else}
					<img
						src={url?.href ?? item.src}
						alt={item.alt}
						loading="lazy"
						referrerpolicy="no-referrer"
					/>
				{/if}
				{#if isOverflowTile}
					<span class="media-overflow">+{layout.overflow}</span>
				{/if}
			</button>
		{/if}
	{/each}
</div>
{#if layout.visible === 1 && items[0] && caption(items[0])}
	<span class="media-caption">{caption(items[0])}</span>
{/if}

{#if current && openIndex !== null}
	{@const url = remote(current)}
	<div
		class="media-lightbox"
		role="dialog"
		aria-modal="true"
		aria-label="Media viewer"
		tabindex="-1"
		onclick={onBackdropClick}
		onkeydown={() => {}}
	>
		<button type="button" class="lb-close" aria-label="Close" onclick={close}>
			<X size={18} />
		</button>
		{#if items.length > 1}
			<button type="button" class="lb-nav lb-prev" aria-label="Previous" onclick={() => step(-1)}>
				<ChevronLeft size={22} />
			</button>
		{/if}
		<figure class="lb-figure">
			{#if url && !loaded.has(url.href)}
				<button type="button" class="media-tile remote-tile" onclick={() => load(url)}>
					Load image from {url.hostname}
				</button>
			{:else if current.kind === "video"}
				<!-- svelte-ignore a11y_media_has_caption -->
				<video class="lb-media" src={current.src} controls autoplay></video>
			{:else}
				<img
					class="lb-media"
					src={url?.href ?? current.src}
					alt={current.alt}
					referrerpolicy="no-referrer"
				/>
			{/if}
			<figcaption class="lb-caption">
				{#if caption(current)}<span>{caption(current)}</span>{/if}
				{#if items.length > 1}
					<span class="lb-counter mono">{openIndex + 1} / {items.length}</span>
				{/if}
			</figcaption>
		</figure>
		{#if items.length > 1}
			<button type="button" class="lb-nav lb-next" aria-label="Next" onclick={() => step(1)}>
				<ChevronRight size={22} />
			</button>
		{/if}
	</div>
{/if}

<style>
	.media-gallery {
		display: grid;
		grid-template-columns: repeat(var(--gallery-columns), minmax(0, 1fr));
		gap: 4px;
		max-width: 420px;
		margin: 6px 0;
	}

	.media-gallery-single {
		display: block;
		max-width: min(420px, 100%);
	}

	.media-tile {
		position: relative;
		display: block;
		padding: 0;
		border: 1px solid var(--rule-faint);
		border-radius: 4px;
		background: var(--paper-2);
		overflow: hidden;
		cursor: zoom-in;
		aspect-ratio: 1 / 1;
	}

	.remote-tile {
		aspect-ratio: auto;
		cursor: pointer;
		padding: 0.5rem;
		overflow-wrap: anywhere;
	}

	.media-gallery-single .media-tile {
		aspect-ratio: auto;
		max-height: 320px;
	}

	.media-tile:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 1px;
	}

	.media-tile img,
	.media-tile video {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.media-gallery-single .media-tile img,
	.media-gallery-single .media-tile video {
		height: auto;
		max-height: 320px;
		object-fit: contain;
	}

	.media-play {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		color: #fff;
		background: rgba(0, 0, 0, 0.25);
	}

	.media-overflow {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
		background: rgba(0, 0, 0, 0.55);
		color: #fff;
		font-family: var(--font-display);
		font-size: 20px;
		font-weight: 600;
	}

	.media-caption {
		display: block;
		font-size: 12px;
		color: var(--ink-3);
		font-family: var(--font-mono);
		margin-bottom: 6px;
	}

	.media-lightbox {
		position: fixed;
		inset: 0;
		z-index: 1000;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 12px;
		padding: 32px;
		background: rgba(10, 10, 14, 0.88);
	}

	.lb-figure {
		margin: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		max-width: 100%;
		max-height: 100%;
		min-width: 0;
	}

	.lb-media {
		max-width: min(92vw, 100%);
		max-height: 82vh;
		object-fit: contain;
		border-radius: 4px;
	}

	.lb-caption {
		display: flex;
		gap: 12px;
		color: #e8e8ee;
		font-family: var(--font-mono);
		font-size: 12px;
	}

	.lb-counter {
		opacity: 0.75;
	}

	.lb-close,
	.lb-nav {
		display: flex;
		align-items: center;
		justify-content: center;
		border: none;
		border-radius: 50%;
		background: rgba(255, 255, 255, 0.12);
		color: #fff;
		cursor: pointer;
	}

	.lb-close {
		position: absolute;
		top: 16px;
		right: 16px;
		width: 34px;
		height: 34px;
	}

	.lb-nav {
		flex-shrink: 0;
		width: 40px;
		height: 40px;
	}

	.lb-close:hover,
	.lb-nav:hover {
		background: rgba(255, 255, 255, 0.22);
	}

	.lb-close:focus-visible,
	.lb-nav:focus-visible {
		outline: 2px solid var(--accent);
	}
</style>

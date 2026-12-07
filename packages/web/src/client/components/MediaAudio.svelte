<script lang="ts">
	import type { AudioMediaItem } from "../lib/media-gallery";

	// One audio clip as a native player row (#458). Audio never joins a
	// thumbnail gallery: there is nothing to show in a tile.

	interface Props {
		item: AudioMediaItem;
	}

	const { item }: Props = $props();
</script>

<figure class="media-audio">
	<!-- svelte-ignore a11y_media_has_caption -->
	<audio controls preload="metadata" src={item.src} aria-label={item.alt}></audio>
	<figcaption class="media-audio-caption">
		<a href={item.src} target="_blank" rel="noopener noreferrer">{item.alt}</a>
	</figcaption>
</figure>

<style>
	.media-audio {
		margin: 6px 0;
		max-width: 420px;
	}

	.media-audio audio {
		display: block;
		width: 100%;
	}

	.media-audio-caption {
		margin-top: 2px;
		font-size: 12px;
		font-family: var(--font-mono);
		color: var(--ink-3);
	}

	.media-audio-caption a {
		color: inherit;
	}
</style>

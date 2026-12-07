import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// MediaGallery (#475): a thumbnail grid that opens a lightbox. These tests
// drive the compiled component under jsdom: tile count and overflow badge,
// opening the viewer, paging with buttons and arrow keys, and closing it.

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

const items = [1, 2, 3, 4, 5, 6].map((n) => ({
	kind: "image" as const,
	src: `/img/${n}.png`,
	alt: n === 2 ? "second" : "image",
}));

async function mountGallery(props: Record<string, unknown>) {
	const MediaGallery = (await import("../../components/MediaGallery.svelte")).default;
	const handle = await dom.mount(MediaGallery, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

function viewerSrc(target: HTMLElement): string | null | undefined {
	return target.querySelector(".media-lightbox .lb-media")?.getAttribute("src");
}

async function key(name: string) {
	window.dispatchEvent(new window.KeyboardEvent("keydown", { key: name }));
	await dom.settle();
}

describe("MediaGallery", () => {
	it("shows four tiles and an overflow badge for six items", async () => {
		const { target } = await mountGallery({ items });
		expect(target.querySelectorAll(".media-tile").length).toBe(4);
		expect(target.querySelector(".media-overflow")?.textContent).toBe("+2");
		expect(target.querySelector(".media-lightbox")).toBeNull();
	});

	it("opens the clicked item and pages through every item, wrapping", async () => {
		const { target } = await mountGallery({ items });
		const tiles = target.querySelectorAll(".media-tile");
		await dom.fire(tiles[1] as HTMLButtonElement, "click");
		expect(viewerSrc(target)).toBe("/img/2.png");
		expect(target.querySelector(".lb-caption")?.textContent).toContain("second");
		expect(target.querySelector(".lb-counter")?.textContent).toBe("2 / 6");
		await dom.fire(target.querySelector(".lb-next") as HTMLButtonElement, "click");
		expect(viewerSrc(target)).toBe("/img/3.png");
		await key("ArrowLeft");
		await key("ArrowLeft");
		await key("ArrowLeft");
		expect(viewerSrc(target)).toBe("/img/6.png");
		await key("ArrowRight");
		expect(viewerSrc(target)).toBe("/img/1.png");
	});

	it("closes on Escape and on the close button", async () => {
		const { target } = await mountGallery({ items });
		await dom.fire(target.querySelector(".media-tile") as HTMLButtonElement, "click");
		await key("Escape");
		expect(target.querySelector(".media-lightbox")).toBeNull();
		await dom.fire(target.querySelector(".media-tile") as HTMLButtonElement, "click");
		await dom.fire(target.querySelector(".lb-close") as HTMLButtonElement, "click");
		expect(target.querySelector(".media-lightbox")).toBeNull();
	});

	it("renders a single item without navigation and with its caption", async () => {
		const { target } = await mountGallery({ items: [items[1]] });
		expect(target.querySelector(".media-gallery-single")).not.toBeNull();
		expect(target.querySelector(".media-caption")?.textContent).toBe("second");
		await dom.fire(target.querySelector(".media-tile") as HTMLButtonElement, "click");
		expect(target.querySelector(".lb-nav")).toBeNull();
		expect(target.querySelector(".lb-counter")).toBeNull();
	});
});

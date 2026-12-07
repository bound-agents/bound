import { describe, expect, it } from "bun:test";
import { galleryLayout, groupMedia, mediaItemFromBlock } from "../media-gallery";

describe("mediaItemFromBlock", () => {
	it("maps a base64 image to a data URI", () => {
		expect(
			mediaItemFromBlock({
				type: "image",
				source: { type: "base64", media_type: "image/jpeg", data: "AAAA" },
			}),
		).toEqual({ kind: "image", src: "data:image/jpeg;base64,AAAA", alt: "image" });
	});

	it("maps a file_ref image to the download URL and keeps its description", () => {
		expect(
			mediaItemFromBlock({
				type: "image",
				source: { type: "file_ref", file_id: "a b" },
				description: "chart",
			}),
		).toEqual({ kind: "image", src: "/api/files/download?id=a%20b", alt: "chart" });
	});

	it("treats a video/* media type as video, including on document blocks", () => {
		expect(
			mediaItemFromBlock({
				type: "document",
				source: { type: "file_ref", media_type: "video/mp4", file_id: "v1" },
				title: "clip.mp4",
			}),
		).toEqual({ kind: "video", src: "/api/files/download?id=v1", alt: "clip.mp4" });
	});

	it("returns null for non-media documents and unrenderable sources", () => {
		expect(
			mediaItemFromBlock({ type: "document", source: { type: "base64", media_type: "text/csv" } }),
		).toBeNull();
		expect(mediaItemFromBlock({ type: "image", source: { type: "url", url: "x" } })).toBeNull();
		expect(mediaItemFromBlock({ type: "image" })).toBeNull();
	});
});

describe("galleryLayout", () => {
	it.each([
		[0, { visible: 0, overflow: 0, columns: 1 }],
		[1, { visible: 1, overflow: 0, columns: 1 }],
		[2, { visible: 2, overflow: 0, columns: 2 }],
		[3, { visible: 3, overflow: 0, columns: 3 }],
		[4, { visible: 4, overflow: 0, columns: 2 }],
		[7, { visible: 4, overflow: 3, columns: 2 }],
	])("lays out %i items", (count, expected) => {
		expect(galleryLayout(count)).toEqual(expected);
	});
});

describe("groupMedia", () => {
	const img = (n: number) => ({ kind: "image" as const, src: `s${n}`, alt: "image" });

	it("collapses consecutive media into one gallery and keeps text in order", () => {
		const parts = [img(1), img(2), { kind: "text" as const, text: "mid" }, img(3)];
		expect(groupMedia(parts)).toEqual([
			{ kind: "gallery", items: [img(1), img(2)] },
			{ kind: "text", text: "mid" },
			{ kind: "gallery", items: [img(3)] },
		]);
	});

	it("strips extra fields from media items and passes other parts through", () => {
		const parts = [
			{ ...img(1), index: 0 },
			{ kind: "text" as const, text: "t", index: 1 },
		];
		expect(groupMedia(parts)).toEqual([
			{ kind: "gallery", items: [img(1)] },
			{ kind: "text", text: "t", index: 1 },
		]);
	});
});

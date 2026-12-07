import { afterEach, describe, expect, it } from "bun:test";
import React from "react";
import { MessageBlock } from "../tui/components/MessageBlock";
import { clearImagePreviews, getImageGraphics, getImagePreview } from "../tui/util/image-preview";
import {
	cacheImagePreview,
	clearInlineMediaLoads,
	getInlineMediaLoad,
	inlineMediaForMessage,
	inlineMediaSignature,
	inlineMediaUrl,
	loadInlineMediaImage,
	pendingInlineMediaImageIds,
} from "../tui/util/inline-media";
import { encodePng } from "../tui/util/png";
import { renderElementLines } from "../tui/util/transcript-lines";
import { messageFixture as msg } from "./tui-message-fixtures";

function png(width = 4, height = 4): Uint8Array {
	const pixels = new Uint8Array(width * height * 4);
	for (let i = 0; i < pixels.length; i += 4) {
		pixels[i] = 200;
		pixels[i + 3] = 255;
	}
	return encodePng({ width, height, pixels });
}

function assistantWith(media: unknown[], content = "Here you go."): ReturnType<typeof msg> {
	return msg({
		id: "a1",
		role: "assistant",
		content,
		metadata: JSON.stringify({ inline_media: media }),
	});
}

const IMAGE = { kind: "image", media_type: "image/png", name: "chart.png", file_id: "f-img" };
const AUDIO = { kind: "audio", media_type: "audio/mpeg", name: "clip.mp3", file_id: "f-aud" };
const VIDEO = {
	kind: "video",
	media_type: "video/mp4",
	name: "demo.mp4",
	caption: "walkthrough",
	url: "https://cdn.example/demo.mp4",
};

afterEach(() => {
	clearImagePreviews();
	clearInlineMediaLoads();
});

describe("cacheImagePreview", () => {
	it("caches half-blocks, and graphics only when a protocol is given", () => {
		const bytes = png();
		const plain = cacheImagePreview(bytes, { columns: 80, protocol: null });
		expect(plain).toMatchObject({ width: 4, height: 4, decoded: true });
		expect(getImagePreview(plain.hash)?.length).toBeGreaterThan(0);
		expect(getImageGraphics(plain.hash)).toBeUndefined();

		const kitty = cacheImagePreview(bytes, { columns: 80, protocol: "kitty" });
		expect(kitty.hash).toBe(plain.hash);
		const graphics = getImageGraphics(kitty.hash);
		expect(graphics?.protocol).toBe("kitty");
		expect(Buffer.from(graphics?.pngBase64 ?? "", "base64")).toEqual(Buffer.from(bytes));
	});

	it("reports undecodable bytes without caching preview lines", () => {
		const out = cacheImagePreview(new Uint8Array([1, 2, 3]), { columns: 80, protocol: "kitty" });
		expect(out.decoded).toBe(false);
		expect(getImagePreview(out.hash)).toEqual([]);
		expect(getImageGraphics(out.hash)).toBeUndefined();
	});
});

describe("shown media bookkeeping (#458)", () => {
	it("reads media only off assistant rows", () => {
		const meta = JSON.stringify({ inline_media: [IMAGE] });
		expect(inlineMediaForMessage({ role: "assistant", metadata: meta })).toHaveLength(1);
		expect(inlineMediaForMessage({ role: "user", metadata: meta })).toEqual([]);
	});

	it("lists unloaded image ids once, skipping URLs, audio, and loaded ids", async () => {
		const messages = [
			assistantWith([IMAGE, AUDIO, VIDEO]),
			assistantWith([IMAGE, { ...IMAGE, file_id: "f-img2" }]),
		];
		expect(pendingInlineMediaImageIds(messages)).toEqual(["f-img", "f-img2"]);
		await loadInlineMediaImage("f-img", async () => png(), { columns: 80, protocol: null });
		expect(pendingInlineMediaImageIds(messages)).toEqual(["f-img2"]);
	});

	it("records ready, unrenderable, and failed loads without throwing", async () => {
		const opts = { columns: 80, protocol: null };
		const ready = await loadInlineMediaImage("ok", async () => png(), opts);
		expect(ready.status).toBe("ready");
		expect(getInlineMediaLoad("ok")).toEqual(ready);
		expect(
			(await loadInlineMediaImage("jpg", async () => new Uint8Array([0xff, 0xd8]), opts)).status,
		).toBe("unrenderable");
		const failed = await loadInlineMediaImage(
			"err",
			async () => {
				throw new Error("HTTP 404");
			},
			opts,
		);
		expect(failed.status).toBe("failed");
	});

	it("marks the load as loading while the fetch is in flight", async () => {
		let release: (bytes: Uint8Array) => void = () => {};
		const pending = loadInlineMediaImage(
			"slow",
			() => new Promise<Uint8Array>((resolve) => (release = resolve)),
			{ columns: 80, protocol: null },
		);
		expect(getInlineMediaLoad("slow")).toEqual({ status: "loading" });
		release(png());
		await pending;
		expect(getInlineMediaLoad("slow")?.status).toBe("ready");
	});

	it("builds absolute links from the server base URL", () => {
		expect(inlineMediaUrl(IMAGE as never, "http://localhost:3001/")).toBe(
			"http://localhost:3001/api/files/download?id=f-img",
		);
		expect(inlineMediaUrl(IMAGE as never, undefined)).toBeNull();
		expect(inlineMediaUrl(VIDEO as never, undefined)).toBe("https://cdn.example/demo.mp4");
	});

	it("changes the render signature when a load finishes", async () => {
		const message = assistantWith([IMAGE]);
		const before = inlineMediaSignature(message);
		await loadInlineMediaImage("f-img", async () => png(), { columns: 80, protocol: null });
		expect(inlineMediaSignature(message)).not.toBe(before);
		expect(inlineMediaSignature(msg({ id: "u", role: "user", content: "hi" }))).toBe("");
	});
});

describe("MessageBlock shown media (#458)", () => {
	const render = (message: ReturnType<typeof msg>, extra: Record<string, unknown> = {}) =>
		renderElementLines(
			React.createElement(MessageBlock, { message, terminalColumns: 60, ...extra }),
			60,
		).join("\n");

	it("renders labels linked to their URLs after the reply text", () => {
		const out = render(assistantWith([AUDIO, VIDEO]), { mediaBaseUrl: "http://bound.test" });
		const textAt = out.indexOf("Here you go.");
		const audioAt = out.indexOf("[audio: clip.mp3]");
		const videoAt = out.indexOf("[video: demo.mp4 · walkthrough]");
		expect(textAt).toBeGreaterThanOrEqual(0);
		expect(audioAt).toBeGreaterThan(textAt);
		expect(videoAt).toBeGreaterThan(audioAt);
		expect(out).toContain("\u001B]8;;http://bound.test/api/files/download?id=f-aud\u0007");
		expect(out).toContain("\u001B]8;;https://cdn.example/demo.mp4\u0007");
	});

	it("shows a loading cue, then the image preview once loaded", async () => {
		const message = assistantWith([IMAGE]);
		expect(render(message)).toContain("[image: chart.png]");
		await loadInlineMediaImage("f-img", async () => png(), { columns: 60, protocol: null }).then(
			() => {},
		);
		const loaded = render(message);
		expect(loaded).toContain("▀");
		expect(loaded).toContain("[image: chart.png]");
		expect(loaded).not.toContain("loading");
	});

	it("draws a graphics marker for a loaded image in the viewport", async () => {
		await loadInlineMediaImage("f-img", async () => png(), { columns: 60, protocol: "kitty" });
		const out = render(assistantWith([IMAGE]), { inlineImageMarkers: true });
		expect(out).toContain("bound-image:");
	});

	it("renders a media-only reply without the non-text placeholder", () => {
		const out = render(assistantWith([AUDIO], ""));
		expect(out).toContain("[audio: clip.mp3]");
		expect(out).not.toContain("[Non-text content]");
	});

	it("ignores inline media metadata on user rows", () => {
		const out = render(
			msg({
				id: "u1",
				role: "user",
				content: "hi",
				metadata: JSON.stringify({ inline_media: [AUDIO] }),
			}),
		);
		expect(out).not.toContain("clip.mp3");
	});
});

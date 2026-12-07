import { describe, expect, it } from "bun:test";
import {
	fileDownloadPath,
	INLINE_MEDIA_METADATA_KEY,
	inlineMediaHref,
	inlineMediaKind,
	inlineMediaLabel,
	inlineMediaReplyMarker,
	isHttpUrl,
	isInlineMediaReplyMarker,
	isInlineSafeMediaType,
	MAX_INLINE_MEDIA_CAPTION_LENGTH,
	MAX_INLINE_MEDIA_ITEMS,
	mediaTypeFromPath,
	parseInlineMedia,
} from "../inline-media";

describe("mediaTypeFromPath", () => {
	it("maps image, video, and audio extensions case-insensitively", () => {
		expect(mediaTypeFromPath("/home/user/chart.PNG")).toBe("image/png");
		expect(mediaTypeFromPath("a/b/photo.jpeg")).toBe("image/jpeg");
		expect(mediaTypeFromPath("clip.webm")).toBe("video/webm");
		expect(mediaTypeFromPath("movie.mov")).toBe("video/quicktime");
		expect(mediaTypeFromPath("song.mp3")).toBe("audio/mpeg");
		expect(mediaTypeFromPath("voice.m4a")).toBe("audio/mp4");
		expect(mediaTypeFromPath("drawing.svg")).toBe("image/svg+xml");
	});

	it("ignores query strings and fragments", () => {
		expect(mediaTypeFromPath("/media/cat.gif?size=large#top")).toBe("image/gif");
	});

	it("returns null for non-media or extensionless paths", () => {
		expect(mediaTypeFromPath("notes.txt")).toBeNull();
		expect(mediaTypeFromPath("/home/user/README")).toBeNull();
		expect(mediaTypeFromPath("/home/user/.png")).toBeNull();
		expect(mediaTypeFromPath("dir.png/file")).toBeNull();
	});
});

describe("inlineMediaKind", () => {
	it("classifies by top-level type and tolerates parameters", () => {
		expect(inlineMediaKind("image/png")).toBe("image");
		expect(inlineMediaKind("VIDEO/MP4")).toBe("video");
		expect(inlineMediaKind("audio/ogg; codecs=opus")).toBe("audio");
	});

	it("rejects other types and malformed values", () => {
		expect(inlineMediaKind("application/pdf")).toBeNull();
		expect(inlineMediaKind("text/html")).toBeNull();
		expect(inlineMediaKind("image/")).toBeNull();
		expect(inlineMediaKind("image/png<script>")).toBeNull();
	});
});

describe("isInlineSafeMediaType", () => {
	it("allows raster images, audio, and video", () => {
		expect(isInlineSafeMediaType("image/png")).toBe(true);
		expect(isInlineSafeMediaType("video/mp4")).toBe(true);
		expect(isInlineSafeMediaType("audio/mpeg")).toBe(true);
	});

	it("refuses SVG and every non-media type", () => {
		expect(isInlineSafeMediaType("image/svg+xml")).toBe(false);
		expect(isInlineSafeMediaType("text/html")).toBe(false);
		expect(isInlineSafeMediaType("application/octet-stream")).toBe(false);
	});
});

describe("isHttpUrl", () => {
	it("accepts http and https only", () => {
		expect(isHttpUrl("https://example.com/a.png")).toBe(true);
		expect(isHttpUrl("http://example.com/a.png")).toBe(true);
		expect(isHttpUrl("javascript:alert(1)")).toBe(false);
		expect(isHttpUrl("file:///etc/passwd")).toBe(false);
		expect(isHttpUrl("/relative/path.png")).toBe(false);
	});
});

describe("hrefs and labels", () => {
	it("builds the files download path for a file item and passes URLs through", () => {
		expect(fileDownloadPath("a b")).toBe("/api/files/download?id=a%20b");
		expect(
			inlineMediaHref({ kind: "image", media_type: "image/png", name: "x.png", file_id: "f1" }),
		).toBe("/api/files/download?id=f1");
		expect(
			inlineMediaHref({
				kind: "video",
				media_type: "video/mp4",
				name: "v.mp4",
				url: "https://cdn.example/v.mp4",
			}),
		).toBe("https://cdn.example/v.mp4");
	});

	it("labels with kind, name, and optional caption", () => {
		expect(inlineMediaLabel({ kind: "audio", media_type: "audio/mpeg", name: "a.mp3" })).toBe(
			"[audio: a.mp3]",
		);
		expect(
			inlineMediaLabel({ kind: "image", media_type: "image/png", name: "c.png", caption: "Q3" }),
		).toBe("[image: c.png · Q3]");
	});
});

describe("parseInlineMedia", () => {
	const good = { kind: "image", media_type: "image/png", name: "c.png", file_id: "f1" };

	it("reads the list from a JSON string or an object", () => {
		expect(parseInlineMedia(JSON.stringify({ [INLINE_MEDIA_METADATA_KEY]: [good] }))).toEqual([
			good,
		]);
		expect(parseInlineMedia({ [INLINE_MEDIA_METADATA_KEY]: [good] })).toEqual([good]);
	});

	it("returns [] for missing, malformed, or non-object metadata", () => {
		expect(parseInlineMedia(null)).toEqual([]);
		expect(parseInlineMedia(undefined)).toEqual([]);
		expect(parseInlineMedia("{not json")).toEqual([]);
		expect(parseInlineMedia("[1,2]")).toEqual([]);
		expect(parseInlineMedia({ other: true })).toEqual([]);
		expect(parseInlineMedia({ [INLINE_MEDIA_METADATA_KEY]: "nope" })).toEqual([]);
	});

	it("drops entries with a mismatched kind, a bad type, or no single source", () => {
		const items = parseInlineMedia({
			[INLINE_MEDIA_METADATA_KEY]: [
				{ ...good, kind: "video" },
				{ ...good, media_type: "text/html", kind: "image" },
				{ kind: "image", media_type: "image/png", name: "n.png" },
				{ ...good, url: "https://example.com/x.png" },
				{ kind: "image", media_type: "image/png", name: "u.png", url: "javascript:alert(1)" },
				{ ...good, name: "" },
				"string",
				good,
			],
		});
		expect(items).toEqual([good]);
	});

	it("keeps remote URL items and truncates long captions", () => {
		const items = parseInlineMedia({
			[INLINE_MEDIA_METADATA_KEY]: [
				{
					kind: "audio",
					media_type: "audio/mpeg",
					name: "a.mp3",
					url: "https://example.com/a.mp3",
					caption: "x".repeat(MAX_INLINE_MEDIA_CAPTION_LENGTH + 50),
				},
			],
		});
		expect(items).toHaveLength(1);
		expect(items[0]?.url).toBe("https://example.com/a.mp3");
		expect(items[0]?.caption).toHaveLength(MAX_INLINE_MEDIA_CAPTION_LENGTH);
	});

	it("caps the list at MAX_INLINE_MEDIA_ITEMS", () => {
		const list = Array.from({ length: MAX_INLINE_MEDIA_ITEMS + 5 }, (_, i) => ({
			...good,
			file_id: `f${i}`,
		}));
		expect(parseInlineMedia({ [INLINE_MEDIA_METADATA_KEY]: list })).toHaveLength(
			MAX_INLINE_MEDIA_ITEMS,
		);
	});
});

describe("inlineMediaReplyMarker", () => {
	const chart = { kind: "image" as const, media_type: "image/png", name: "chart.png" };
	const clip = { kind: "audio" as const, media_type: "audio/mpeg", name: "clip.mp3" };

	it("names the shown items, falling back when none have names", () => {
		expect(inlineMediaReplyMarker([chart, clip])).toBe("[showed: chart.png, clip.mp3]");
		expect(inlineMediaReplyMarker([{ ...chart, name: " " }])).toBe("[showed inline media]");
	});

	it("recognizes the marker only alongside its media", () => {
		expect(isInlineMediaReplyMarker("[showed: chart.png, clip.mp3]", [chart, clip])).toBe(true);
		expect(isInlineMediaReplyMarker("", [chart])).toBe(true);
		expect(isInlineMediaReplyMarker("[showed: chart.png]", [])).toBe(false);
		expect(isInlineMediaReplyMarker("Here is the chart.", [chart])).toBe(false);
	});
});

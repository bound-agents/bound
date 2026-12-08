import { describe, expect, it } from "bun:test";
import {
	isSupportedVideoMediaType,
	MAX_VIDEO_ATTACHMENT_BYTES,
	normalizeMediaType,
	sniffVideoMediaType,
	validateAttachment,
	videoMediaTypeFromName,
} from "../attachment-media";

function bytes(...parts: Array<string | number[]>): Uint8Array {
	const out: number[] = [];
	for (const part of parts) {
		if (typeof part === "string") for (const ch of part) out.push(ch.charCodeAt(0));
		else out.push(...part);
	}
	while (out.length < 64) out.push(0);
	return new Uint8Array(out);
}

describe("sniffVideoMediaType", () => {
	it("detects MP4 by its ftyp box", () => {
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x20], "ftypisom"))).toBe("video/mp4");
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x18], "ftypmp42"))).toBe("video/mp4");
	});

	it("detects QuickTime by the qt brand or a leading moov atom", () => {
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x14], "ftypqt  "))).toBe("video/quicktime");
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x08], "moov"))).toBe("video/quicktime");
	});

	it("rejects HEIF/AVIF images and M4A audio that share the ftyp box", () => {
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x18], "ftypheic"))).toBeNull();
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x1c], "ftypavif"))).toBeNull();
		expect(sniffVideoMediaType(bytes([0, 0, 0, 0x20], "ftypM4A "))).toBeNull();
	});

	it("detects WebM only when the EBML doctype is webm", () => {
		const ebml = [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84];
		expect(sniffVideoMediaType(bytes(ebml, "webm"))).toBe("video/webm");
		expect(sniffVideoMediaType(bytes(ebml, "matroska"))).toBeNull();
	});

	it("detects Ogg only with a Theora video header", () => {
		expect(sniffVideoMediaType(bytes("OggS", new Array(24).fill(0), [0x80], "theora"))).toBe(
			"video/ogg",
		);
		expect(sniffVideoMediaType(bytes("OggS", new Array(24).fill(0), [0x01], "vorbis"))).toBeNull();
	});

	it("returns null for images, text, and short buffers", () => {
		expect(sniffVideoMediaType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
		expect(sniffVideoMediaType(bytes("hello world, plain text"))).toBeNull();
		expect(sniffVideoMediaType(new Uint8Array([0, 0, 0, 0x20]))).toBeNull();
	});
});

describe("video media type helpers", () => {
	it("normalizes parameters and case", () => {
		expect(normalizeMediaType('Video/MP4; codecs="avc1"')).toBe("video/mp4");
		expect(normalizeMediaType(undefined)).toBe("");
	});

	it("accepts the supported video set only", () => {
		for (const t of ["video/mp4", "video/webm", "video/quicktime", "video/ogg"]) {
			expect(isSupportedVideoMediaType(t)).toBe(true);
		}
		expect(isSupportedVideoMediaType("video/x-matroska")).toBe(false);
		expect(isSupportedVideoMediaType("image/png")).toBe(false);
	});

	it("maps video extensions to media types", () => {
		expect(videoMediaTypeFromName("clip.MOV")).toBe("video/quicktime");
		expect(videoMediaTypeFromName("dir/clip.m4v")).toBe("video/mp4");
		expect(videoMediaTypeFromName("notes.txt")).toBeNull();
	});
});

describe("validateAttachment", () => {
	it("accepts supported videos by declared type or extension", () => {
		expect(validateAttachment({ name: "a.mp4", type: "video/mp4", size: 10 })).toEqual({
			ok: true,
			kind: "video",
			mediaType: "video/mp4",
		});
		expect(validateAttachment({ name: "a.webm", type: "", size: 10 })).toEqual({
			ok: true,
			kind: "video",
			mediaType: "video/webm",
		});
	});

	it("passes non-video files through untouched", () => {
		expect(validateAttachment({ name: "a.png", type: "image/png", size: 10 })).toEqual({
			ok: true,
			kind: "other",
		});
		expect(validateAttachment({ name: "notes.txt", type: "text/plain", size: 10 })).toEqual({
			ok: true,
			kind: "other",
		});
	});

	it("rejects unsupported video types", () => {
		const declared = validateAttachment({ name: "a.mkv", type: "video/x-matroska", size: 10 });
		expect(declared.ok).toBe(false);
		const byExt = validateAttachment({ name: "a.avi", type: "", size: 10 });
		expect(byExt.ok).toBe(false);
		if (!byExt.ok) expect(byExt.reason).toContain("unsupported video type");
	});

	it("treats .ts source files as ordinary attachments, not MPEG-TS video", () => {
		// Browsers label `.ts` as video/mp2t from the OS MIME table, so all three
		// declared types must pass a TypeScript source file through.
		for (const type of ["", "text/typescript", "video/mp2t"]) {
			expect(validateAttachment({ name: "foo.ts", type, size: 10 })).toEqual({
				ok: true,
				kind: "other",
			});
		}
	});

	it("rejects video/mp2t on a non-.ts filename", () => {
		const result = validateAttachment({ name: "clip.m2ts", type: "video/mp2t", size: 10 });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toContain("unsupported video type video/mp2t");
	});

	it("lets a concrete non-video type override a video-looking extension", () => {
		expect(
			validateAttachment({ name: "a.mkv", type: "application/octet-stream", size: 10 }),
		).toEqual({ ok: true, kind: "other" });
	});

	it("enforces the video size cap", () => {
		expect(
			validateAttachment({ name: "a.mp4", type: "video/mp4", size: MAX_VIDEO_ATTACHMENT_BYTES }).ok,
		).toBe(true);
		const over = validateAttachment({
			name: "a.mp4",
			type: "video/mp4",
			size: MAX_VIDEO_ATTACHMENT_BYTES + 1,
		});
		expect(over.ok).toBe(false);
		if (!over.ok) expect(over.reason).toContain("larger than 50MB");
	});
});

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { storeFile } from "../routes/files";
import { resolveFileAttachmentBlocks } from "../websocket";

const SITE = "test-site";

function ab(bytes: number[]): ArrayBuffer {
	const out = new Uint8Array(Math.max(bytes.length, 64));
	out.set(bytes);
	return out.buffer as ArrayBuffer;
}

function ascii(s: string): number[] {
	return Array.from(s, (c) => c.charCodeAt(0));
}

describe("resolveFileAttachmentBlocks — video attachments (#486)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});

	async function store(name: string, mimeType: string, data: ArrayBuffer): Promise<string> {
		return storeFile(db, SITE, { name, mimeType, data, createdBy: "u", hostOrigin: "h" });
	}

	it("turns a stored MP4 into a file_ref document block with a video media type", async () => {
		const id = await store("clip.mp4", "video/mp4", ab([0, 0, 0, 0x20, ...ascii("ftypisom")]));
		const [block] = resolveFileAttachmentBlocks(db, [id]);
		expect(block?.type).toBe("document");
		expect(block?.source).toEqual({ type: "file_ref", media_type: "video/mp4", file_id: id });
		expect(block?.title).toBe((block?.filename as string) ?? "");
		expect(String(block?.title)).toMatch(/^clip\.[0-9a-f]+\.mp4$/);
		expect(String(block?.text_representation)).toContain("clip.");
	});

	it("sniffs WebM and QuickTime containers", async () => {
		const webm = await store(
			"a.webm",
			"video/webm",
			ab([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, ...ascii("webm")]),
		);
		const mov = await store("b.mov", "video/quicktime", ab([0, 0, 0, 0x14, ...ascii("ftypqt  ")]));
		const blocks = resolveFileAttachmentBlocks(db, [webm, mov]);
		expect(blocks.map((b) => (b.source as { media_type: string }).media_type)).toEqual([
			"video/webm",
			"video/quicktime",
		]);
	});

	it("keeps images as image blocks and other binaries as attachment lines", async () => {
		const png = await store(
			"p.png",
			"image/png",
			ab([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		);
		const mkv = await store(
			"m.mkv",
			"application/octet-stream",
			ab([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...ascii("matroska")]),
		);
		const txt = await store(
			"t.txt",
			"text/plain",
			new TextEncoder().encode("ftypisom").buffer as ArrayBuffer,
		);
		const blocks = resolveFileAttachmentBlocks(db, [png, mkv, txt]);
		expect(blocks.map((b) => b.type)).toEqual(["image", "text", "text"]);
	});
});

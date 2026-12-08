import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	createFullscreenImageManager,
	type FullscreenImageLookup,
	itermFrameOverlay,
	kittyImageId,
	kittyPlace,
	lookupFullscreenImage,
	visibleImagePlacements,
} from "../tui/util/fullscreen-images";
import { clearImageCrops, cropPixelRows, croppedPngBase64 } from "../tui/util/image-crop";
import { clearImagePreviews, getImageGraphics, getImagePreview } from "../tui/util/image-preview";
import { probeImage, transcodeToPng } from "../tui/util/image-probe";
import {
	cacheShownImage,
	clearInlineMediaLoads,
	loadInlineMediaImage,
} from "../tui/util/inline-media";
import { decodePng, encodePng } from "../tui/util/png";
import type { TranscriptLine } from "../tui/util/viewport";

/** 40×20 RGBA gradient: rows get brighter top to bottom, so crops are distinguishable. */
function gradientPng(width = 40, height = 20): Uint8Array {
	const pixels = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			pixels[i] = Math.round((y / (height - 1)) * 255);
			pixels[i + 1] = 80;
			pixels[i + 2] = Math.round((x / (width - 1)) * 255);
			pixels[i + 3] = 255;
		}
	}
	return encodePng({ width, height, pixels });
}

/** 1×1 GIF89a (the classic transparent pixel). */
const GIF_1X1 = Uint8Array.from(
	Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
);

let JPEG: Uint8Array;
let WEBP_LOSSY: Uint8Array;
let WEBP_LOSSLESS: Uint8Array;

beforeAll(async () => {
	const png = gradientPng();
	JPEG = await new Bun.Image(png).jpeg().bytes();
	WEBP_LOSSY = await new Bun.Image(png).webp({ quality: 80 }).bytes();
	WEBP_LOSSLESS = await new Bun.Image(png).webp({ lossless: true }).bytes();
});

afterEach(() => {
	clearImagePreviews();
	clearInlineMediaLoads();
	clearImageCrops();
});

describe("probeImage (#490)", () => {
	it("reads PNG IHDR dimensions", () => {
		expect(probeImage(gradientPng(40, 20))).toEqual({ format: "png", width: 40, height: 20 });
	});

	it("reads JPEG SOF dimensions past APP and DQT segments", () => {
		expect(JPEG[3]).toBe(0xe0); // APP0 (JFIF) precedes the frame header
		expect(probeImage(JPEG)).toEqual({ format: "jpeg", width: 40, height: 20 });
	});

	it("reads a hand-built progressive SOF2 header", () => {
		const bytes = Uint8Array.from([
			0xff,
			0xd8,
			0xff,
			0xfe,
			0x00,
			0x04,
			0x41,
			0x42, // SOI, COM "AB"
			0xff,
			0xc4,
			0x00,
			0x02, // DHT (in the SOF range but not a frame)
			0xff,
			0xc2,
			0x00,
			0x11,
			0x08,
			0x01,
			0x2c,
			0x02,
			0x58,
			0x03, // SOF2 300×600... h=300 w=600
		]);
		expect(probeImage(bytes)).toEqual({ format: "jpeg", width: 600, height: 300 });
	});

	it("reads the GIF logical screen size", () => {
		expect(probeImage(GIF_1X1)).toEqual({ format: "gif", width: 1, height: 1 });
		const header = Uint8Array.from([...Buffer.from("GIF87a"), 0x40, 0x01, 0xf0, 0x00]);
		expect(probeImage(header)).toEqual({ format: "gif", width: 320, height: 240 });
	});

	it("reads WebP VP8, VP8L, and VP8X dimensions", () => {
		expect(probeImage(WEBP_LOSSY)).toEqual({ format: "webp", width: 40, height: 20 });
		expect(probeImage(WEBP_LOSSLESS)).toEqual({ format: "webp", width: 40, height: 20 });
		const vp8x = new Uint8Array(30);
		vp8x.set(Buffer.from("RIFF"), 0);
		vp8x.set(Buffer.from("WEBPVP8X"), 8);
		// canvas width-1 = 1279, height-1 = 719 (24-bit LE)
		vp8x.set([0xff, 0x04, 0x00, 0xcf, 0x02, 0x00], 24);
		expect(probeImage(vp8x)).toEqual({ format: "webp", width: 1280, height: 720 });
	});

	it("rejects unknown and truncated headers", () => {
		expect(probeImage(new Uint8Array([1, 2, 3]))).toBeNull();
		expect(probeImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
		expect(probeImage(Uint8Array.from(Buffer.from("GIF89a")))).toBeNull();
		expect(probeImage(Uint8Array.from(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")))).toBeNull();
	});
});

describe("non-PNG shown images (#490)", () => {
	it("transcodes JPEG, GIF, and WebP to a PNG our decoder reads", async () => {
		for (const bytes of [JPEG, WEBP_LOSSY, WEBP_LOSSLESS, GIF_1X1]) {
			const png = await transcodeToPng(bytes);
			expect(png).not.toBeNull();
			expect(decodePng(png as Uint8Array)).not.toBeNull();
		}
		expect(await transcodeToPng(new Uint8Array([1, 2, 3]))).toBeNull();
	});

	it("renders half-block art for JPEG, GIF, and WebP without a protocol", async () => {
		for (const bytes of [JPEG, WEBP_LOSSY, GIF_1X1]) {
			const cached = await cacheShownImage(bytes, { columns: 80, protocol: null });
			expect(cached.decoded).toBe(true);
			expect(getImagePreview(cached.hash)?.join("")).toContain("▀");
			expect(getImageGraphics(cached.hash)).toBeUndefined();
		}
	});

	it("uploads a transcoded PNG to kitty, since f=100 is PNG-only", async () => {
		const cached = await cacheShownImage(JPEG, { columns: 80, protocol: "kitty" });
		const graphics = getImageGraphics(cached.hash);
		expect(graphics?.protocol).toBe("kitty");
		const payload = Buffer.from(graphics?.pngBase64 ?? "", "base64");
		expect(probeImage(payload)?.format).toBe("png");
		expect(graphics?.pixelWidth).toBe(40);
		expect(graphics?.pixelHeight).toBe(20);
	});

	it("passes raw JPEG/WebP bytes to iTerm2, fitted by their dimensions", async () => {
		for (const [bytes, format] of [
			[JPEG, "jpeg"],
			[WEBP_LOSSY, "webp"],
		] as const) {
			const cached = await cacheShownImage(bytes, { columns: 80, protocol: "iterm2" });
			const graphics = getImageGraphics(cached.hash);
			expect(graphics?.protocol).toBe("iterm2");
			expect(Buffer.from(graphics?.pngBase64 ?? "", "base64")).toEqual(Buffer.from(bytes));
			expect(probeImage(Buffer.from(graphics?.pngBase64 ?? "", "base64"))?.format).toBe(format);
			expect(graphics?.byteLength).toBe(bytes.byteLength);
			// 40×20 px is 2:1; with 2:1 cells the box is 4 cols per row.
			expect(graphics?.cols).toBe(76);
			expect(graphics?.rows).toBe(19);
			expect(probeImage(graphics?.cropSource ?? new Uint8Array())?.format).toBe("png");
		}
	});

	it("records a JPEG as ready through loadInlineMediaImage", async () => {
		const load = await loadInlineMediaImage("f-jpg", async () => JPEG, {
			columns: 80,
			protocol: null,
		});
		expect(load.status).toBe("ready");
	});

	it("draws a probed-but-undecodable image raw on iTerm2 only", async () => {
		// A valid GIF header with a garbage body: probes, but does not decode.
		const broken = Uint8Array.from([...Buffer.from("GIF89a"), 0x10, 0x00, 0x08, 0x00, 1, 2, 3]);
		const iterm = await cacheShownImage(broken, { columns: 80, protocol: "iterm2" });
		expect(iterm).toMatchObject({ decoded: false, graphics: true, width: 16, height: 8 });
		expect(getImageGraphics(iterm.hash)?.cropSource).toBeUndefined();
		clearImagePreviews();
		const kitty = await cacheShownImage(broken, { columns: 80, protocol: "kitty" });
		expect(kitty).toMatchObject({ decoded: false, graphics: false });
		const load = await loadInlineMediaImage("f-bad", async () => broken, {
			columns: 80,
			protocol: null,
		});
		expect(load.status).toBe("unrenderable");
	});
});

const HASH = "0000beef";

function linesWithImage(at: number, total = 30): TranscriptLine[] {
	return Array.from({ length: total }, (_, i) => ({
		itemKey: `m${i}`,
		text: `line ${i}`,
		...(i === at ? { images: [{ hash: HASH, col: 0 }] } : {}),
	}));
}

describe("cropped placements (#509)", () => {
	it("maps visible cell rows onto pixel rows", () => {
		expect(cropPixelRows({ top: 0, fullRows: 10 }, 4, 200)).toEqual({ y: 0, height: 80 });
		expect(cropPixelRows({ top: 6, fullRows: 10 }, 4, 200)).toEqual({ y: 120, height: 80 });
		expect(cropPixelRows({ top: 3, fullRows: 10 }, 4, 200)).toEqual({ y: 60, height: 80 });
		// Never empty, never past the bottom.
		expect(cropPixelRows({ top: 9, fullRows: 10 }, 1, 5)).toEqual({ y: 4, height: 1 });
	});

	it("kitty places a source rectangle for top-, bottom-, and both-clipped images", () => {
		const id = kittyImageId(HASH);
		const pixels = { width: 40, height: 20 };
		const top = kittyPlace(
			id,
			{ hash: HASH, row: 0, col: 0, rows: 6, cols: 40, crop: { top: 4, fullRows: 10 } },
			1,
			pixels,
		);
		expect(top).toContain("x=0,y=8,w=40,h=12,c=40,r=6");
		const bottom = kittyPlace(
			id,
			{ hash: HASH, row: 7, col: 0, rows: 3, cols: 40, crop: { top: 0, fullRows: 10 } },
			1,
			pixels,
		);
		expect(bottom).toContain("\u001B[8;1H");
		expect(bottom).toContain("x=0,y=0,w=40,h=6,c=40,r=3");
		const both = kittyPlace(
			id,
			{ hash: HASH, row: 0, col: 0, rows: 4, cols: 40, crop: { top: 3, fullRows: 10 } },
			1,
			pixels,
		);
		expect(both).toContain("x=0,y=6,w=40,h=8,c=40,r=4");
		// Uncropped placements carry no rectangle.
		expect(
			kittyPlace(id, { hash: HASH, row: 0, col: 0, rows: 10, cols: 40 }, 1, pixels),
		).not.toContain("y=");
	});

	it("the kitty manager re-places as the crop changes and skips crops without pixel sizes", () => {
		const withPixels: FullscreenImageLookup = (hash) =>
			hash === HASH
				? {
						protocol: "kitty",
						pngBase64: "PNG",
						byteLength: 3,
						rows: 10,
						cols: 40,
						pixelWidth: 40,
						pixelHeight: 20,
					}
				: undefined;
		const manager = createFullscreenImageManager();
		const first = manager.sync(
			visibleImagePlacements(linesWithImage(2), 4, 8, withPixels),
			withPixels,
		);
		expect(first).toContain("a=t");
		expect(first).toContain("y=4,w=40,h=16");
		const scrolled = manager.sync(
			visibleImagePlacements(linesWithImage(2), 5, 8, withPixels),
			withPixels,
		);
		expect(scrolled).toContain("y=6,w=40,h=14");
		expect(scrolled).not.toContain("a=t");

		const noPixels: FullscreenImageLookup = (hash) =>
			hash === HASH
				? { protocol: "kitty", pngBase64: "PNG", byteLength: 3, rows: 10, cols: 40 }
				: undefined;
		const other = createFullscreenImageManager();
		expect(other.sync(visibleImagePlacements(linesWithImage(2), 4, 8, noPixels), noPixels)).toBe(
			"",
		);
	});

	it("iTerm2 draws the visible pixel rows as a cropped PNG", async () => {
		const cached = await cacheShownImage(JPEG, { columns: 80, protocol: "iterm2" });
		const source = lookupFullscreenImage(cached.hash);
		expect(source).toBeDefined();
		const rows = source?.rows ?? 0;
		const lines: TranscriptLine[] = Array.from({ length: 60 }, (_, i) => ({
			itemKey: `m${i}`,
			text: "",
			...(i === 10 ? { images: [{ hash: cached.hash, col: 0 }] } : {}),
		}));
		const cases = [
			{ name: "top", top: 15, height: 40 },
			{ name: "bottom", top: 0, height: 15 },
			{ name: "both", top: 12, height: 5 },
		];
		for (const c of cases) {
			const placements = visibleImagePlacements(lines, c.top, c.height, lookupFullscreenImage);
			expect(placements).toHaveLength(1);
			const p = placements[0];
			expect(p.crop).toBeDefined();
			expect(p.rows).toBeLessThan(rows);
			const out = itermFrameOverlay(placements, lookupFullscreenImage);
			const match = /height=(\d+);.*size=(\d+):([A-Za-z0-9+/=]+)/.exec(out);
			expect(match).not.toBeNull();
			expect(Number(match?.[1])).toBe(p.rows);
			const payload = Buffer.from(match?.[3] ?? "", "base64");
			expect(Number(match?.[2])).toBe(payload.byteLength);
			const decoded = decodePng(payload);
			const full = decodePng(source?.cropSource as Uint8Array);
			expect(decoded?.width).toBe(full?.width);
			expect(decoded?.height).toBe(
				cropPixelRows(p.crop ?? { top: 0, fullRows: rows }, p.rows, full?.height ?? 0).height,
			);
		}
	});

	it("iTerm2 skips a clipped image with no crop source, but draws it whole", () => {
		const raw: FullscreenImageLookup = (hash) =>
			hash === HASH
				? { protocol: "iterm2", pngBase64: "JPG", byteLength: 3, rows: 10, cols: 40 }
				: undefined;
		expect(itermFrameOverlay(visibleImagePlacements(linesWithImage(2), 4, 8, raw), raw)).toBe("");
		expect(itermFrameOverlay(visibleImagePlacements(linesWithImage(2), 0, 20, raw), raw)).toContain(
			"size=3:JPG",
		);
	});

	it("caches crop slices per visible pixel range", () => {
		const png = gradientPng();
		const a = croppedPngBase64(HASH, png, { top: 2, fullRows: 10 }, 4);
		const b = croppedPngBase64(HASH, png, { top: 2, fullRows: 10 }, 4);
		expect(a).not.toBeNull();
		expect(b).toBe(a as NonNullable<typeof a>);
		const slice = decodePng(Buffer.from(a?.base64 ?? "", "base64"));
		expect(slice).toMatchObject({ width: 40, height: 8 });
		// Row 0 of the slice is source row 4 of the gradient.
		expect(slice?.pixels[0]).toBe(Math.round((4 / 19) * 255));
		expect(
			croppedPngBase64("deadbeef", new Uint8Array([1]), { top: 0, fullRows: 2 }, 1),
		).toBeNull();
	});

	it("half-block art is plain text rows, so the viewport window crops it row by row", async () => {
		const cached = await cacheShownImage(JPEG, { columns: 80, protocol: null });
		const preview = getImagePreview(cached.hash) ?? [];
		expect(preview.length).toBeGreaterThan(2);
		// A window that clips the top and bottom shows exactly the middle rows.
		const window = preview.slice(1, preview.length - 1);
		expect(window).toEqual(preview.filter((_, i) => i > 0 && i < preview.length - 1));
		for (const line of preview) expect(line).not.toContain("\n");
		// No graphics placement competes with the text rows.
		expect(lookupFullscreenImage(cached.hash)).toBeUndefined();
	});
});

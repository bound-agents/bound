import { afterEach, describe, expect, it } from "bun:test";
import { Box, Text } from "ink";
import React from "react";
import { MessageBlock } from "../tui/components/MessageBlock";
import {
	createFullscreenImageManager,
	extractImageMarkers,
	type FullscreenImageLookup,
	imageMarker,
	itermFrameOverlay,
	kittyDeletePlacement,
	kittyFreeImage,
	kittyImageId,
	kittyPlace,
	kittyTransmit,
	lookupFullscreenImage,
	prepareViewportLines,
	visibleImagePlacements,
} from "../tui/util/fullscreen-images";
import {
	clearImagePreviews,
	storeImageGraphics,
	storeImagePreview,
} from "../tui/util/image-preview";
import { renderElementLines } from "../tui/util/transcript-lines";
import type { TranscriptLine } from "../tui/util/viewport";
import { messageFixture as msg } from "./tui-message-fixtures";

const HASH = "0000abcd";
const ID = kittyImageId(HASH);

const lookup: FullscreenImageLookup = (hash) =>
	hash === HASH
		? { protocol: "kitty", pngBase64: "PNGDATA", byteLength: 5, rows: 3, cols: 6 }
		: undefined;

/** 20 filler lines with a 3-row image starting on line `at`, column 2. */
function linesWithImage(at: number, total = 20): TranscriptLine[] {
	return Array.from({ length: total }, (_, i) => ({
		itemKey: `m${i}`,
		text: `line ${i}`,
		...(i === at ? { images: [{ hash: HASH, col: 2 }] } : {}),
	}));
}

afterEach(() => clearImagePreviews());

describe("image markers (#400)", () => {
	it("survive Ink's escape sanitizer and survive renderToString", () => {
		const lines = renderElementLines(
			React.createElement(
				Box,
				{ flexDirection: "column" },
				React.createElement(Text, null, `│ ${imageMarker(HASH)}`),
				React.createElement(Text, null, "x".repeat(10)),
			),
			10,
		);
		expect(lines).toHaveLength(2);
		const { text, images } = extractImageMarkers(lines[0]);
		expect(images).toEqual([{ hash: HASH, col: 2 }]);
		// The marker's one blank cell stays; only the link escapes go.
		expect(text).toBe("│  ");
		expect(text).not.toContain("bound-image");
	});

	it("record the column after styled text and strip stray graphics escapes", () => {
		const prepared = prepareViewportLines([
			{ itemKey: "a", text: `\u001B[32m▌\u001B[39m ${imageMarker(HASH)}` },
			{ itemKey: "a", text: "x\u001B_Gf=100;AAAA\u001B\\y" },
			{ itemKey: "a", text: "plain" },
		]);
		expect(prepared[0].images).toEqual([{ hash: HASH, col: 2 }]);
		expect(prepared[0].text).toBe("\u001B[32m▌\u001B[39m  ");
		expect(prepared[1]).toEqual({ itemKey: "a", text: "xy" });
		expect(prepared[2]).toEqual({ itemKey: "a", text: "plain" });
	});

	it("MessageBlock reserves kitty rows behind a marker instead of the escape", () => {
		storeImageGraphics(HASH, {
			rows: 3,
			cols: 6,
			protocol: "kitty",
			pngBase64: "PNGDATA",
			byteLength: 5,
		});
		const message = msg({
			role: "user",
			content: JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "f" },
					description: `pasted image 4×4 · pv:${HASH}`,
				},
			]),
		});
		const lines = prepareViewportLines(
			renderElementLines(
				React.createElement(MessageBlock, {
					message,
					terminalColumns: 40,
					inlineImageMarkers: true,
				}),
				40,
			).map((text) => ({ itemKey: "u", text })),
		);
		const imageLine = lines.findIndex((l) => l.images);
		expect(imageLine).toBeGreaterThanOrEqual(0);
		expect(lines.some((l) => l.text.includes("\u001B_G"))).toBe(false);
		expect(lines.slice(imageLine + 3).some((l) => l.text.includes("[pasted image 4×4]"))).toBe(
			true,
		);
	});

	it("MessageBlock reserves iTerm2 rows behind a marker too (#322)", () => {
		storeImageGraphics(HASH, {
			rows: 3,
			cols: 6,
			protocol: "iterm2",
			pngBase64: "PNGDATA",
			byteLength: 5,
		});
		storeImagePreview(HASH, ["HALFBLOCK"]);
		const message = msg({
			role: "user",
			content: JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "f" },
					description: `pasted image 4×4 · pv:${HASH}`,
				},
			]),
		});
		const lines = prepareViewportLines(
			renderElementLines(
				React.createElement(MessageBlock, {
					message,
					terminalColumns: 40,
					inlineImageMarkers: true,
				}),
				40,
			).map((text) => ({ itemKey: "u", text })),
		);
		const joined = lines.map((l) => l.text).join("\n");
		expect(joined).not.toContain("1337");
		expect(joined).not.toContain("HALFBLOCK");
		expect(joined).toContain("[pasted image 4×4]");
		expect(lines.some((l) => l.images?.[0]?.hash === HASH)).toBe(true);
		expect(lookupFullscreenImage(HASH)?.protocol).toBe("iterm2");
	});

	it("MessageBlock falls back to half-blocks + caption without a graphics payload", () => {
		storeImagePreview(HASH, ["HALFBLOCK"]);
		const message = msg({
			role: "user",
			content: JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "f" },
					description: `pasted image 4×4 · pv:${HASH}`,
				},
			]),
		});
		const joined = renderElementLines(
			React.createElement(MessageBlock, { message, terminalColumns: 40, inlineImageMarkers: true }),
			40,
		).join("\n");
		expect(joined).not.toContain("bound-image");
		expect(joined).toContain("HALFBLOCK");
		expect(joined).toContain("[pasted image 4×4]");
		expect(lookupFullscreenImage(HASH)).toBeUndefined();
	});
});

describe("visible placements (#400)", () => {
	it("places an image whose whole box is inside the window", () => {
		expect(visibleImagePlacements(linesWithImage(5), 3, 10, lookup)).toEqual([
			{ hash: HASH, row: 2, col: 2, rows: 3, cols: 6 },
		]);
	});

	it("skips images scrolled fully above or below the window", () => {
		// Lines 5..7 end before the window starts at 8.
		expect(visibleImagePlacements(linesWithImage(5), 8, 10, lookup)).toEqual([]);
		expect(visibleImagePlacements(linesWithImage(15), 0, 10, lookup)).toEqual([]);
		expect(visibleImagePlacements(linesWithImage(7), 0, 10, lookup)).toEqual([
			{ hash: HASH, row: 7, col: 2, rows: 3, cols: 6 },
		]);
	});

	it("crops an image clipped by the bottom edge to its visible rows (#509)", () => {
		// Starts on row 8 of a 10-row window: rows 8 and 9 show.
		expect(visibleImagePlacements(linesWithImage(8), 0, 10, lookup)).toEqual([
			{ hash: HASH, row: 8, col: 2, rows: 2, cols: 6, crop: { top: 0, fullRows: 3 } },
		]);
	});

	it("crops an image clipped by the top edge, even though its first line is above (#509)", () => {
		// Image on lines 5..7; the window starts at 6, so its top row is hidden.
		expect(visibleImagePlacements(linesWithImage(5), 6, 10, lookup)).toEqual([
			{ hash: HASH, row: 0, col: 2, rows: 2, cols: 6, crop: { top: 1, fullRows: 3 } },
		]);
	});

	it("crops an image clipped by both edges to the middle slice (#509)", () => {
		const tall: FullscreenImageLookup = (hash) =>
			hash === HASH
				? { protocol: "kitty", pngBase64: "PNGDATA", byteLength: 5, rows: 10, cols: 6 }
				: undefined;
		// Image on lines 2..11; window rows 5..8.
		expect(visibleImagePlacements(linesWithImage(2), 5, 4, tall)).toEqual([
			{ hash: HASH, row: 0, col: 2, rows: 4, cols: 6, crop: { top: 3, fullRows: 10 } },
		]);
	});

	it("skips hashes the lookup cannot serve", () => {
		const lines: TranscriptLine[] = [
			{ itemKey: "a", text: "", images: [{ hash: "deadbeef", col: 0 }] },
		];
		expect(visibleImagePlacements(lines, 0, 5, lookup)).toEqual([]);
	});
});

describe("kitty placement manager (#400)", () => {
	const wrap = (ops: string) => `\u001B7${ops}\u001B8`;

	it("uploads once, then places at the viewport row", () => {
		const manager = createFullscreenImageManager();
		const first = manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup);
		const placement = { hash: HASH, row: 2, col: 2, rows: 3, cols: 6 };
		expect(first).toBe(wrap(kittyTransmit(ID, "PNGDATA") + kittyPlace(ID, placement)));
		expect(kittyPlace(ID, placement)).toContain("\u001B[3;3H");
		expect(kittyPlace(ID, placement)).toContain(`a=p,i=${ID},p=1,c=6,r=3,C=1`);
		// Same window: nothing to do.
		expect(manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup)).toBe("");
	});

	it("moves the placement as the image's row moves, without re-uploading", () => {
		const manager = createFullscreenImageManager();
		manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup);
		const moved = manager.sync(visibleImagePlacements(linesWithImage(5), 1, 10, lookup), lookup);
		expect(moved).toBe(wrap(kittyPlace(ID, { hash: HASH, row: 4, col: 2, rows: 3, cols: 6 })));
		expect(moved).not.toContain("a=t");
	});

	it("moves the placement when only the origin row changes (#1013)", () => {
		const manager = createFullscreenImageManager();
		const placements = visibleImagePlacements(linesWithImage(5), 3, 10, lookup);
		manager.sync(placements, lookup);
		const moved = manager.sync(placements, lookup, 9);
		expect(moved).toBe(wrap(kittyPlace(ID, placements[0], 9)));
		expect(moved).toContain("\u001B[11;3H");
		expect(manager.sync(placements, lookup, 9)).toBe("");
	});

	it("evicts the placement when the image leaves, and re-places on return", () => {
		const manager = createFullscreenImageManager();
		manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup);
		const left = manager.sync(visibleImagePlacements(linesWithImage(5), 8, 10, lookup), lookup);
		expect(left).toBe(wrap(kittyDeletePlacement(ID)));
		expect(manager.placed.size).toBe(0);
		expect(manager.uploaded.has(HASH)).toBe(true);
		const back = manager.sync(visibleImagePlacements(linesWithImage(5), 5, 10, lookup), lookup);
		expect(back).toBe(wrap(kittyPlace(ID, { hash: HASH, row: 0, col: 2, rows: 3, cols: 6 })));
	});

	it("hides placements but keeps uploads; reset frees everything", () => {
		const manager = createFullscreenImageManager();
		manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup);
		expect(manager.hide()).toBe(wrap(kittyDeletePlacement(ID)));
		expect(manager.hide()).toBe("");
		expect(manager.uploaded.size).toBe(1);
		expect(manager.reset()).toBe(wrap(kittyFreeImage(ID)));
		expect(manager.uploaded.size).toBe(0);
		expect(manager.reset()).toBe("");
		// After a reset the next sync uploads again.
		expect(
			manager.sync(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup),
		).toContain("a=t");
	});

	it("chunks large transmits and keeps ids non-zero", () => {
		const big = "A".repeat(9000);
		const transmit = kittyTransmit(7, big);
		expect(transmit.split("\u001B_G")).toHaveLength(4);
		expect(transmit).toContain("a=t,f=100,i=7,q=2,m=1;");
		expect(transmit.endsWith(`\u001B_Gm=0;${"A".repeat(808)}\u001B\\`)).toBe(true);
		expect(kittyImageId("00000000")).toBe(1);
		expect(kittyImageId("ffffffff")).toBe(4294967295);
	});
});

describe("iTerm2 frame overlay (#322)", () => {
	const itermLookup: FullscreenImageLookup = (hash) =>
		hash === HASH
			? { protocol: "iterm2", pngBase64: "PNGDATA", byteLength: 5, rows: 3, cols: 6 }
			: undefined;

	it("draws every visible image at its viewport cell, cursor saved and restored", () => {
		const placements = visibleImagePlacements(linesWithImage(5), 3, 10, itermLookup);
		expect(itermFrameOverlay(placements, itermLookup)).toBe(
			"\u001B7\u001B[3;3H\u001B]1337;File=inline=1;width=6;height=3;preserveAspectRatio=0;doNotMoveCursor=1;size=5:PNGDATA\u0007\u001B8",
		);
	});

	it("offsets by the origin row and draws a repeated hash once", () => {
		const placements = [
			{ hash: HASH, row: 0, col: 0, rows: 3, cols: 6 },
			{ hash: HASH, row: 5, col: 0, rows: 3, cols: 6 },
		];
		const out = itermFrameOverlay(placements, itermLookup, 4);
		expect(out.split("1337;File=")).toHaveLength(2);
		expect(out).toContain("\u001B[4;1H");
	});

	it("is empty for kitty sources and off-window images", () => {
		expect(
			itermFrameOverlay(visibleImagePlacements(linesWithImage(5), 3, 10, lookup), lookup),
		).toBe("");
		expect(
			itermFrameOverlay(
				visibleImagePlacements(linesWithImage(15), 0, 10, itermLookup),
				itermLookup,
			),
		).toBe("");
	});

	it("never reaches the kitty manager", () => {
		const manager = createFullscreenImageManager();
		const placements = visibleImagePlacements(linesWithImage(5), 3, 10, itermLookup);
		expect(placements).toHaveLength(1);
		expect(manager.sync(placements, itermLookup)).toBe("");
		expect(manager.uploaded.size).toBe(0);
	});
});

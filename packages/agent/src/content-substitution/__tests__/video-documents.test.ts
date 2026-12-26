import Database from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { BackendCapabilities, LLMMessage } from "@bound/llm";
import { substituteUnsupportedBlocks } from "../substitute";

const VISION = { vision: true } as BackendCapabilities;

describe("substituteUnsupportedBlocks — video/audio documents (#486)", () => {
	const db = new Database(":memory:");
	applySchema(db);

	function run(blocks: unknown[]): unknown[] {
		const msg: LLMMessage = { role: "user", content: JSON.stringify(blocks) };
		return substituteUnsupportedBlocks({
			msg,
			targetCapabilities: VISION,
			db,
			caller: { threadId: null },
		}).content as unknown[];
	}

	it("degrades a video document to its text representation even on vision targets", () => {
		const out = run([
			{
				type: "document",
				source: { type: "file_ref", media_type: "video/mp4", file_id: "f1" },
				text_representation: "[Attached file: clip.mp4]",
				title: "clip.mp4",
			},
		]);
		expect(out).toEqual([{ type: "text", text: "[Attached file: clip.mp4]" }]);
	});

	it("falls back to a labeled placeholder without a text representation", () => {
		const out = run([
			{ type: "document", source: { type: "base64", media_type: "audio/mpeg", data: "AA==" } },
		]);
		expect(out).toEqual([{ type: "text", text: "[Audio attachment: audio/mpeg]" }]);
	});

	it("leaves non-media base64 documents untouched", () => {
		const doc = {
			type: "document",
			source: { type: "base64", media_type: "application/pdf", data: "AA==" },
			text_representation: "pdf",
		};
		expect(run([doc])).toEqual([doc]);
	});
});

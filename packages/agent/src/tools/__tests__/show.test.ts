import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { InMemoryFs } from "@bound/sandbox";
import { MAX_INLINE_MEDIA_ITEMS } from "@bound/shared";
import {
	clearStagedInlineMedia,
	peekStagedInlineMedia,
	stageInlineMedia,
	takeStagedInlineMedia,
} from "../../inline-media-staging";
import type { ToolContext } from "../../types";
import { createShowTool } from "../show";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("show tool", () => {
	let db: Database;
	let fs: InMemoryFs;
	let ctx: ToolContext;
	const threadId = "thread-show";

	beforeEach(async () => {
		db = new Database(":memory:");
		applySchema(db);
		fs = new InMemoryFs();
		await fs.writeFile("/home/user/chart.png", PNG);
		await fs.writeFile("/home/user/media/clip.mp3", new Uint8Array([1, 2, 3, 4]));
		await fs.writeFile("/home/user/notes.txt", "hello");
		await fs.writeFile("/home/user/blob", new Uint8Array([9, 9]));
		await fs.writeFile("/home/user/empty.png", new Uint8Array());
		ctx = {
			db,
			siteId: "site-a",
			eventBus: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} } as never,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
			threadId,
			fs,
		};
		clearStagedInlineMedia(threadId);
	});

	afterEach(() => {
		clearStagedInlineMedia(threadId);
		db.close();
	});

	const run = (input: Record<string, unknown>) =>
		createShowTool(ctx).execute(input) as Promise<string>;

	function fileRows(): Array<{ id: string; path: string; content: string; is_binary: number }> {
		return db
			.query("SELECT id, path, content, is_binary FROM files WHERE deleted = 0")
			.all() as never;
	}

	it("registers as a non-idempotent builtin named show", () => {
		const tool = createShowTool(ctx);
		expect(tool.kind).toBe("builtin");
		expect(tool.toolDefinition.function.name).toBe("show");
		expect(tool.idempotent).toBe(false);
	});

	it("snapshots sandbox files into the files table and stages them in order", async () => {
		const out = await run({
			items: [
				{ path: "chart.png", caption: "  Q3 revenue  " },
				{ path: "/home/user/media/clip.mp3" },
			],
		});
		expect(out).toStartWith("Showing 2 item(s)");
		expect(out).toContain("image chart.png (/home/user/chart.png)");
		expect(out).toContain("audio clip.mp3 (/home/user/media/clip.mp3)");

		const staged = peekStagedInlineMedia(threadId);
		expect(staged.map((i) => [i.kind, i.media_type, i.name, i.caption])).toEqual([
			["image", "image/png", "chart.png", "Q3 revenue"],
			["audio", "audio/mpeg", "clip.mp3", undefined],
		]);
		const rows = fileRows();
		expect(rows).toHaveLength(2);
		const chartRow = rows.find((r) => r.id === staged[0]?.file_id);
		expect(chartRow?.path).toBe(`shown-media/${staged[0]?.file_id}/chart.png`);
		expect(chartRow?.is_binary).toBe(1);
		expect(Buffer.from(chartRow?.content ?? "", "base64")).toEqual(Buffer.from(PNG));
	});

	it("stages URL items without touching the files table", async () => {
		const out = await run({ items: [{ url: "https://cdn.example.com/v/demo.webm?x=1" }] });
		expect(out).toContain("video demo.webm (https://cdn.example.com/v/demo.webm?x=1)");
		expect(peekStagedInlineMedia(threadId)).toEqual([
			{
				kind: "video",
				media_type: "video/webm",
				name: "demo.webm",
				url: "https://cdn.example.com/v/demo.webm?x=1",
			},
		]);
		expect(fileRows()).toHaveLength(0);
	});

	it("honours an explicit media_type for extensionless sources", async () => {
		await run({ items: [{ path: "blob", media_type: "image/png; charset=binary" }] });
		expect(peekStagedInlineMedia(threadId)[0]?.media_type).toBe("image/png");
	});

	it.each([
		[{ items: [{ path: "chart.png", url: "https://x.test/a.png" }] }, "exactly one of path or url"],
		[{ items: [{ caption: "nothing" }] }, "exactly one of path or url"],
		[{ items: [{ url: "javascript:alert(1)" }] }, "absolute http(s) URL"],
		[{ items: [{ path: "notes.txt" }] }, "cannot tell the media type"],
		[{ items: [{ path: "blob" }] }, "cannot tell the media type"],
		[{ items: [{ path: "chart.png", media_type: "text/html" }] }, "not an image, video, or audio"],
		[{ items: [{ path: "missing.png" }] }, "file not found: /home/user/missing.png"],
		[{ items: [{ path: "media", media_type: "image/png" }] }, "is a directory"],
		[{ items: [{ path: "empty.png" }] }, "is empty"],
	])("rejects %j", async (input, message) => {
		const out = await run(input);
		expect(out).toStartWith("Error:");
		expect(out).toContain(message);
		expect(peekStagedInlineMedia(threadId)).toEqual([]);
	});

	it("fails the whole call without orphan file rows when a later item is bad", async () => {
		const out = await run({ items: [{ path: "chart.png" }, { path: "missing.png" }] });
		expect(out).toContain("item 2");
		expect(fileRows()).toHaveLength(0);
		expect(peekStagedInlineMedia(threadId)).toEqual([]);
	});

	it("rejects an empty items list through schema validation", async () => {
		const out = await run({ items: [] });
		expect(out).toStartWith("Error");
	});

	it("needs a thread and a filesystem", async () => {
		ctx.threadId = undefined;
		expect(await run({ items: [{ path: "chart.png" }] })).toContain("needs a thread");
		ctx.threadId = threadId;
		ctx.fs = undefined;
		expect(await run({ items: [{ path: "chart.png" }] })).toContain("no sandbox filesystem");
		// URLs still work without a filesystem.
		expect(await run({ items: [{ url: "https://x.test/a.png" }] })).toStartWith("Showing 1");
	});

	it("refuses items past the per-reply cap", async () => {
		stageInlineMedia(
			threadId,
			Array.from({ length: MAX_INLINE_MEDIA_ITEMS - 1 }, (_, i) => ({
				kind: "image" as const,
				media_type: "image/png",
				name: `${i}.png`,
				url: `https://x.test/${i}.png`,
			})),
		);
		const out = await run({ items: [{ path: "chart.png" }, { path: "chart.png" }] });
		expect(out).toContain("1 slot(s) left");
		expect(peekStagedInlineMedia(threadId)).toHaveLength(MAX_INLINE_MEDIA_ITEMS - 1);
		expect(fileRows()).toHaveLength(0);
	});
});

describe("inline media staging", () => {
	const item = (n: number) => ({
		kind: "image" as const,
		media_type: "image/png",
		name: `${n}.png`,
		url: `https://x.test/${n}.png`,
	});

	afterEach(() => {
		clearStagedInlineMedia("t1");
		clearStagedInlineMedia("t2");
	});

	it("keeps threads separate and take empties the stage", () => {
		stageInlineMedia("t1", [item(1)]);
		stageInlineMedia("t2", [item(2)]);
		stageInlineMedia("t1", [item(3)]);
		expect(takeStagedInlineMedia("t1").map((i) => i.name)).toEqual(["1.png", "3.png"]);
		expect(takeStagedInlineMedia("t1")).toEqual([]);
		expect(peekStagedInlineMedia("t2").map((i) => i.name)).toEqual(["2.png"]);
	});

	it("accepts up to the cap and refuses the rest without evicting", () => {
		const first = Array.from({ length: MAX_INLINE_MEDIA_ITEMS - 2 }, (_, i) => item(i));
		expect(stageInlineMedia("t1", first)).toBe(MAX_INLINE_MEDIA_ITEMS - 2);
		expect(stageInlineMedia("t1", [item(100), item(101), item(102)])).toBe(2);
		const staged = peekStagedInlineMedia("t1");
		expect(staged).toHaveLength(MAX_INLINE_MEDIA_ITEMS);
		expect(staged[0]?.name).toBe("0.png");
		expect(staged.at(-1)?.name).toBe("101.png");
	});

	it("peek returns a copy", () => {
		stageInlineMedia("t1", [item(1)]);
		peekStagedInlineMedia("t1").push(item(2));
		expect(peekStagedInlineMedia("t1")).toHaveLength(1);
	});
});

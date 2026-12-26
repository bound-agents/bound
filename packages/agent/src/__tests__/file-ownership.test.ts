/**
 * #865: offloaded results and media record the calling thread's owner, and a
 * user-scoped `query` caller cannot read another user's copy.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, createDatabase, insertDurableWork } from "@bound/core";
import { InMemoryFs } from "@bound/sandbox";
import type { Task } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { liftMediaCommandOutput } from "../agent-loop-utils";
import { buildEventWakeupContent } from "../event-payload";
import { createQueryTool } from "../tools/query";
import { QueryWorkerPool } from "../tools/query-pool";
import { createShowTool } from "../tools/show";
import { createWebFetchTool } from "../tools/web-fetch";
import type { ToolContext } from "../types";

const NOW = "2026-01-01T00:00:00.000Z";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

let dir: string;
let db: Database;
let pool: QueryWorkerPool;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "file-ownership-"));
	db = createDatabase(join(dir, "test.db"));
	applySchema(db);
	applyMetricsSchema(db);
	for (const user of ["operator", "alice", "bob"]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', ?, ?, ?, 0)",
			[`t-${user}`, user, NOW, NOW, NOW],
		);
	}
	pool = new QueryWorkerPool({ size: 1, budgetMs: 30_000 });
});

afterAll(() => {
	pool.close();
	db.close();
	cleanupTmpDirSync(dir);
});

function ctxFor(user: string, extra: Partial<ToolContext> = {}): ToolContext {
	return {
		db,
		siteId: "site",
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		threadId: `t-${user}`,
		operatorUserId: "operator",
		...extra,
	} as unknown as ToolContext;
}

async function read(user: string, id: string): Promise<string> {
	const out = await createQueryTool(ctxFor(user), { pool }).execute?.({
		sql: `SELECT id FROM files WHERE id = '${id}'`,
	});
	return typeof out === "string" ? out : String((out as { content: unknown }).content);
}

function newestFile(prefix: string): { id: string; created_by: string | null } {
	return db
		.query("SELECT id, created_by FROM files WHERE path GLOB ? ORDER BY rowid DESC LIMIT 1")
		.get(`${prefix}*`) as { id: string; created_by: string | null };
}

async function expectOwnedByAlice(file: { id: string; created_by: string | null }): Promise<void> {
	expect(file.created_by).toBe("alice");
	expect(await read("alice", file.id)).toBe(`id\n${file.id}\n`);
	expect(await read("bob", file.id)).toBe("");
	expect(await read("operator", file.id)).toBe(`id\n${file.id}\n`);
}

describe("file ownership (#865)", () => {
	const webTransport = {
		resolveHost: async () => ["93.184.216.34"],
		fetchValidatedUrl: async (url: URL) =>
			url.pathname === "/i.png"
				? new Response(PNG, { headers: { "content-type": "image/png" } })
				: new Response("x".repeat(500), { headers: { "content-type": "text/plain" } }),
	};

	it("show snapshots belong to the calling user", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/home/user/chart.png", new Uint8Array(PNG));
		await createShowTool(ctxFor("alice", { fs })).execute?.({ items: [{ path: "chart.png" }] });
		await expectOwnedByAlice(newestFile("shown-media/"));
	});

	it.each([true, false])("a truncated web_fetch belongs to the caller (VFS: %p)", async (vfs) => {
		const fs = vfs ? new InMemoryFs() : undefined;
		const out = (await createWebFetchTool(ctxFor("alice", { fs, webTransport })).execute?.({
			url: "https://example.com/big.txt",
			max_chars: 10,
		})) as string;
		const path = out.match(/full_content="([^"]+)"/)?.[1] ?? "";
		if (fs) expect(await fs.readFile(path)).toHaveLength(500);
		const row = db.query("SELECT id, created_by FROM files WHERE path = ?").get(path) as {
			id: string;
			created_by: string | null;
		} | null;
		expect(row).not.toBeNull();
		if (row) await expectOwnedByAlice(row);
	});

	it("a fetched image belongs to the caller", async () => {
		await createWebFetchTool(ctxFor("alice", { webTransport })).execute?.({
			url: "https://example.com/i.png",
		});
		await expectOwnedByAlice(newestFile("mcp-resource/"));
	});

	it("media lifted from command output belongs to the given owner", async () => {
		const stdout = JSON.stringify([
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "QQ==" } },
		]);
		liftMediaCommandOutput(stdout, "", db, "site", "alice");
		await expectOwnedByAlice(newestFile("mcp-resource/"));
	});

	function foldOversizedEvent(id: string): string {
		insertDurableWork(db, {
			id,
			target_site_id: "site",
			kind: "connector_intake",
			payload: JSON.stringify([{ blob: "q".repeat(20_000) }]),
			idempotency_key: id,
			ref_id: "t-alice",
			source_site: "site",
			received_at: NOW,
		});
		const task = { id: "task", type: "event", trigger_spec: "x", payload: null } as Task;
		return buildEventWakeupContent(db, { ...task, thread_id: "t-alice" }, "site", {
			budgetTokens: 100,
		}).content;
	}

	function storedPayload(content: string) {
		const path = content.match(/FROM files WHERE path = '([^']+)'/)?.[1] ?? "";
		return db
			.query("SELECT id, path, content, deleted, created_by FROM files WHERE path = ?")
			.get(path) as {
			id: string;
			path: string;
			content: string;
			deleted: number;
			created_by: string | null;
		};
	}

	function seedPayload(id: string, owner: string | null, content: string, deleted = 0): void {
		db.run(
			"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)",
			[
				`row-${id}`,
				`/home/user/.wakeup-payloads/${id}.txt`,
				content,
				content.length,
				NOW,
				NOW,
				deleted,
				owner,
			],
		);
	}

	const PAYLOAD = JSON.stringify([{ blob: "q".repeat(20_000) }]);

	it("an oversized event body belongs to the delivery thread's owner", async () => {
		foldOversizedEvent("evt-1");
		await expectOwnedByAlice(newestFile("/home/user/.wakeup-payloads/evt-1"));
	});

	it.each([
		["stale, ownerless", "evt-stale", null, "old", 0],
		["current, ownerless", "evt-current", null, PAYLOAD, 0],
		["deleted, same owner", "evt-deleted", "alice", "old", 1],
	] as const)(
		"a re-folded event rewrites its %s row in place",
		async (_name, id, owner, content, deleted) => {
			seedPayload(id, owner, content, deleted);
			const row = storedPayload(foldOversizedEvent(id));
			expect(row).toMatchObject({ id: `row-${id}`, content: PAYLOAD, deleted: 0 });
			await expectOwnedByAlice(row);
		},
	);

	it("a re-folded event leaves another user's row alone and stores its own copy", async () => {
		seedPayload("evt-bob", "bob", "bob's text");
		const row = storedPayload(foldOversizedEvent("evt-bob"));
		expect(
			db.query("SELECT content, created_by FROM files WHERE id = 'row-evt-bob'").get(),
		).toEqual({ content: "bob's text", created_by: "bob" });
		expect(row.content).toBe(PAYLOAD);
		await expectOwnedByAlice(row);
	});
});

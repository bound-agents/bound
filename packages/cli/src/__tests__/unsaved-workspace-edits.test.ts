/**
 * #893: a file the workspace save cannot store must not take the rest of the
 * turn with it, and must stay eligible for a later save. Every case drives the
 * adapter `createAgentLoopFactory` builds, not a copy of it.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	findFileByPathActive,
	findMemoryValueByKey,
	insertRow,
	listMessagesByThread,
	updateRow,
} from "@bound/core";
import { type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import { createClusterFs, REFUSAL_CAPTURE_ROOT } from "@bound/sandbox";
import { type ChangeLogEntry, TypedEventEmitter } from "@bound/shared";
import { applyLWWReducer } from "@bound/sync";
import { unsavedEditsOf, willBeSaved } from "../../../sandbox/src/unsaved-edits";
import { createAgentLoopFactory } from "../commands/start/agent-factory";

const LIMIT = 1024 * 1024;
const SITE = "test-site";
const small = "/home/user/small.txt";
const large = "/home/user/large.txt";

interface Saved {
	changes: number;
	changedPaths?: string[];
	conflictPaths?: string[];
	unsaved?: Array<{ path: string; detail: string }>;
	heldDeletions?: { paths: string[]; waitsFor: string[] };
	savedLater?: string[];
	markUnsavedReported?: (paths: string[]) => void;
}
interface Adapter {
	rehydrateFs(): Promise<void>;
	capturePreSnapshot(): Promise<void>;
	persistFs(): Promise<Saved>;
	writeFile(path: string, content: string): Promise<void>;
}

const open: Database[] = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

/** `onChat` runs at each model call; chunks it returns replace the final answer. */
function setup(onChat: () => Promise<StreamChunk[] | void> = async () => {}) {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	applyMetricsSchema(db);
	const logs: Array<{ message: string; context: Record<string, unknown> }> = [];
	const log = (message: string, context: Record<string, unknown> = {}) =>
		logs.push({ message, context });
	const eventBus = new TypedEventEmitter();
	const events: string[] = [];
	eventBus.on("file:changed", ({ path, operation }) => {
		expect(db.inTransaction).toBe(false);
		events.push(`${operation}:${path}`);
	});
	const ctx = {
		db,
		siteId: SITE,
		hostName: "test",
		eventBus,
		optionalConfig: {},
		logger: { info() {}, debug() {}, warn: log, error: log },
	} as unknown as AppContext;
	const cluster = createClusterFs({ db, siteId: SITE, hostName: "test", syncEnabled: false });
	const backend = {
		async *chat() {
			const scripted = await onChat();
			if (scripted) {
				yield* scripted;
				return;
			}
			yield { type: "text", content: "done" };
			yield {
				type: "done",
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		}),
	} as unknown as LLMBackend;
	const factory = createAgentLoopFactory(
		ctx,
		new ModelRouter(
			new Map([
				["mock", backend],
				["mock-2", backend],
			]),
			"mock",
		),
		undefined,
		cluster,
	);
	const adapter = (threadId = "thread-a") =>
		(factory({ threadId, userId: "user" }) as unknown as { sandbox: Adapter }).sandbox;
	/** One agent run: hydrate, snapshot, edit, save. */
	const turn = async (edit: () => Promise<unknown> = async () => {}, threadId?: string) => {
		const sandbox = adapter(threadId);
		await sandbox.rehydrateFs();
		await sandbox.capturePreSnapshot();
		await edit();
		const saved = await sandbox.persistFs();
		saved.markUnsavedReported?.((saved.unsaved ?? []).map(({ path }) => path));
		return saved;
	};
	const stored = (path: string) => findFileByPathActive(db, path)?.content;
	/** Run thread-a's real loop with `edit`, and return the workspace notices it has so far. */
	const converse = async (hook: { run: () => Promise<unknown> }, edit = async () => {}) => {
		if (!db.query("SELECT 1 FROM threads WHERE id = 'thread-a'").get()) {
			const now = new Date().toISOString();
			insertRow(
				db,
				"threads",
				{
					id: "thread-a",
					user_id: "user",
					interface: "web",
					host_origin: SITE,
					created_at: now,
					last_message_at: now,
					modified_at: now,
				},
				SITE,
			);
		}
		// A run's background summary also calls the backend; only the run itself may edit.
		hook.run = async () => {
			hook.run = async () => {};
			await edit();
		};
		const { outcome } = await factory({ threadId: "thread-a", userId: "user" }).run();
		expect(outcome).toBe("completed");
		return listMessagesByThread(db, "thread-a")
			.filter((m) => m.role === "developer" && m.content.startsWith("[Workspace file changes]"))
			.map(({ content }) => content);
	};
	return { db, fs: cluster.fs, factory, adapter, turn, converse, stored, logs, events };
}

const big = (fill = "x") => fill.repeat(LIMIT + 1);

describe("workspace edits that cannot be saved (#893)", () => {
	test("saves the files that fit and reports the one that does not", async () => {
		const t = setup();
		const saved = await t.turn(async () => {
			await t.fs.writeFile(small, "kept");
			await t.fs.writeFile(large, big("SECRET"));
		});
		expect(t.stored(small)).toBe("kept");
		expect(t.stored(large)).toBeUndefined();
		expect(saved.changedPaths).toEqual([small]);
		expect(t.events).toEqual([`created:${small}`]);
		expect(saved.unsaved?.map((f) => f.path)).toEqual([large]);
		expect(saved.unsaved?.[0]?.detail).toContain(String(big("SECRET").length));
		expect(saved.unsaved?.[0]?.detail).toContain(String(LIMIT));
		expect(t.logs).toHaveLength(1);
		expect(t.logs[0]?.context).toMatchObject({
			path: large,
			sizeBytes: big("SECRET").length,
			limitBytes: LIMIT,
		});
		expect(JSON.stringify(t.logs)).not.toContain("SECRET");
	});

	test("a later run saves the edit once it fits, without repeating the warning meanwhile", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(large, big()));
		expect((await t.turn()).unsaved ?? []).toEqual([]);
		expect((await t.turn(() => t.fs.writeFile(large, big("y")))).unsaved ?? []).toEqual([]);
		expect(t.logs).toHaveLength(1);
		// Shrunk between runs, so the next run's own snapshot already contains it.
		await t.fs.writeFile(large, "fits");
		await t.turn();
		expect(t.stored(large)).toBe("fits");
		// A new failure after a successful save is a new warning.
		expect((await t.turn(() => t.fs.writeFile(large, big()))).unsaved).toHaveLength(1);
		expect(t.logs).toHaveLength(2);
		expect(t.stored(large)).toBe("fits");
	});

	test("an oversized edit keeps the last saved version, and deleting the file deletes it", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(large, "v1"));
		await t.turn(() => t.fs.writeFile(large, big()));
		expect(t.stored(large)).toBe("v1");
		expect((await t.fs.stat(large)).size).toBe(LIMIT + 1);
		const saved = await t.turn(() => t.fs.rm(large));
		expect(t.stored(large)).toBeUndefined();
		expect(saved.conflictPaths).toEqual([]);
		expect(t.events.at(-1)).toBe(`deleted:${large}`);
	});

	test("moving a stored file that cannot be saved at its new path keeps the stored copy", async () => {
		const t = setup();
		const upload = "/home/user/uploads/data.bin";
		const now = "2099-01-01T00:00:00.000Z";
		insertRow(
			t.db,
			"files",
			{
				id: "up",
				path: upload,
				content: big(),
				size_bytes: LIMIT + 1,
				created_at: now,
				modified_at: now,
			},
			SITE,
		);
		await t.adapter().rehydrateFs();
		t.db.run("UPDATE files SET modified_at = '2000-01-01T00:00:00.000Z'");
		const moved = await t.turn(() => t.fs.mv(upload, large));
		expect(t.stored(upload)?.length).toBe(LIMIT + 1);
		expect(moved.unsaved?.map((f) => f.path)).toEqual([large]);
		expect(moved.heldDeletions).toMatchObject({ paths: [upload], waitsFor: [large] });
		await t.turn();
		expect(t.stored(upload)?.length).toBe(LIMIT + 1);
		await t.turn(() => t.fs.writeFile(large, "trimmed"));
		expect(t.stored(large)).toBe("trimmed");
		await t.turn();
		expect(t.stored(upload)).toBeUndefined();
	});

	test("a concurrent edit is kept, reported while unsaved, and reported when replaced", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(large, "v1"));
		await t.turn(() => t.fs.writeFile(large, big()));
		await Bun.sleep(2);
		updateRow(t.db, "files", large, { content: "peer", size_bytes: 4 }, "other-site");
		// Hydrating the peer's row must not silently destroy the unsaved edit.
		const told = await t.turn();
		expect((await t.fs.stat(large)).size).toBe(LIMIT + 1);
		expect(t.stored(large)).toBe("peer");
		expect(told.unsaved?.[0]?.detail).toContain("another writer");
		const saved = await t.turn(() => t.fs.writeFile(large, "mine"));
		expect(saved.conflictPaths).toEqual([large]);
		expect(t.stored(large)).toBe("mine");
	});

	test("a peer's version arrives once the unsaved edit it was held back for is gone", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(large, big()));
		const now = new Date(Date.now() + 5).toISOString();
		insertRow(
			t.db,
			"files",
			{ id: large, path: large, content: "peer", size_bytes: 4, created_at: now, modified_at: now },
			"other-site",
		);
		await Bun.sleep(10);
		await t.turn();
		await t.turn(() => t.fs.rm(large));
		await t.turn();
		expect(t.stored(large)).toBe("peer");
		expect(await t.fs.readFile(large)).toBe("peer");
	});

	test("a peer's version waits for the run that edited the file, and only for that run (#929)", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(small, "v1"));
		const peer = (content: string) =>
			updateRow(t.db, "files", small, { content, size_bytes: content.length }, "other-site");
		const a = t.adapter("thread-a");
		await a.rehydrateFs();
		await a.capturePreSnapshot();
		await t.fs.writeFile(small, "edit");
		peer("peer");
		expect((await t.turn(undefined, "thread-b")).changes).toBe(0);
		expect(await t.fs.readFile(small)).toBe("edit");
		expect(t.stored(small)).toBe("peer");
		expect(t.logs).toEqual([]);
		expect((await a.persistFs()).conflictPaths).toEqual([small]);
		expect(t.stored(small)).toBe("edit");

		// Edited after the run ended, so nobody is going to save it.
		await t.fs.writeFile(small, "stray");
		peer("peer 2");
		await t.turn(undefined, "thread-b");
		expect(await t.fs.readFile(small)).toBe("peer 2");
		expect(t.logs).toHaveLength(1);
	});

	describe("a run that takes its pre-snapshot again, as a model change makes it (#929)", () => {
		const other = "/home/user/other.txt";
		const begin = async (t: ReturnType<typeof setup>, threadId?: string) => {
			const sandbox = t.adapter(threadId);
			const capture = async () => {
				await sandbox.rehydrateFs();
				await sandbox.capturePreSnapshot();
			};
			await capture();
			return { capture, save: () => sandbox.persistFs() };
		};
		const peerWrites = (t: ReturnType<typeof setup>, path: string, content: string) =>
			updateRow(t.db, "files", path, { content, size_bytes: content.length }, "other-site");

		test("keeps an edit made before it when a peer's version arrives", async () => {
			const t = setup();
			await t.turn(() => t.fs.writeFile(small, "v1"));
			const run = await begin(t);
			await t.fs.writeFile(small, "edit");
			await run.capture();
			peerWrites(t, small, "peer");
			await run.capture();
			expect(await t.fs.readFile(small)).toBe("edit");
			expect((await run.save()).conflictPaths).toEqual([small]);
			expect(t.stored(small)).toBe("edit");
			expect(t.logs).toEqual([]);
		});

		test("saves an edit and a deletion made before it", async () => {
			const t = setup();
			await t.turn(() => t.fs.writeFile(other, "v1"));
			const run = await begin(t);
			await t.fs.writeFile(small, "edit");
			await t.fs.rm(other);
			await run.capture();
			expect((await run.save()).changedPaths?.sort()).toEqual([other, small]);
			expect(t.stored(small)).toBe("edit");
			expect(t.stored(other)).toBeUndefined();
		});

		test("does not save a file loaded in between as the run's edit", async () => {
			const t = setup();
			await t.turn(async () => {
				await t.fs.writeFile(small, "v1");
				await t.fs.writeFile(other, "v1");
			});
			const run = await begin(t);
			peerWrites(t, small, "v2");
			peerWrites(t, other, "v2");
			await run.capture();
			expect(await t.fs.readFile(small)).toBe("v2");
			// The live copy is now neither the baseline nor the stored version.
			peerWrites(t, other, "v3");
			const saved = await run.save();
			expect([saved.changedPaths, saved.conflictPaths ?? []]).toEqual([[], []]);
			expect([t.stored(small), t.stored(other)]).toEqual(["v2", "v3"]);
		});

		test("an edit of the version it loaded is no conflict", async () => {
			const t = setup();
			await t.turn(() => t.fs.writeFile(small, "v1"));
			const run = await begin(t);
			peerWrites(t, small, "v2");
			await run.capture();
			// Back to the first baseline's bytes, which must still count as an edit.
			await t.fs.writeFile(small, "v1");
			expect(await run.save()).toMatchObject({ changedPaths: [small], conflictPaths: [] });
			expect(t.stored(small)).toBe("v1");
		});

		test("leaves an overlapping run's baseline alone, and the next run gets a fresh one", async () => {
			const t = setup();
			await t.turn(() => t.fs.writeFile(small, "v1"));
			const parent = await begin(t, "thread-a");
			await t.fs.writeFile(small, "edit");
			const nested = await begin(t, "thread-b");
			await nested.capture();
			expect((await nested.save()).changes).toBe(0);
			peerWrites(t, small, "peer");
			await parent.capture();
			expect(await t.fs.readFile(small)).toBe("edit");
			expect((await parent.save()).changedPaths).toEqual([small]);
			expect(willBeSaved(t.fs, small, "anything")).toBe(false);

			await t.fs.writeFile(small, "between runs");
			await parent.capture();
			expect((await parent.save()).changes).toBe(0);
		});

		test.each(["completed", "aborted", "error"] as const)(
			"the loop saves the edit when its model changes between turns (%s)",
			async (ending) => {
				const abort = new AbortController();
				let calls = 0;
				let live = "";
				const t = setup(async () => {
					calls++;
					if (calls === 2) live = await t.fs.readFile(small);
					if (calls === 2 && ending === "error") throw new Error("model trouble");
					if (calls === 2 && ending === "aborted") abort.abort();
					if (calls === 1) {
						await t.fs.writeFile(small, "edit");
						peerWrites(t, small, "peer");
						t.db.run("UPDATE threads SET model_hint = 'mock-2' WHERE id = 'thread-a'");
						return [
							{ type: "tool_use_start", id: "call-1", name: "bms_read" },
							{
								type: "tool_use_args",
								id: "call-1",
								partial_json: JSON.stringify({ path: small }),
							},
							{ type: "tool_use_end", id: "call-1" },
							{
								type: "done",
								usage: {
									input_tokens: 1,
									output_tokens: 1,
									cache_write_tokens: null,
									cache_read_tokens: null,
									estimated: false,
								},
							},
						] as StreamChunk[];
					}
				});
				await t.turn(() => t.fs.writeFile(small, "v1"));
				const now = new Date().toISOString();
				insertRow(
					t.db,
					"threads",
					{
						id: "thread-a",
						user_id: "user",
						interface: "web",
						host_origin: SITE,
						model_hint: "mock",
						created_at: now,
						last_message_at: now,
						modified_at: now,
					},
					SITE,
				);
				const loop = t.factory({
					threadId: "thread-a",
					userId: "user",
					modelId: "mock",
					abortSignal: abort.signal,
				});
				const result = await loop.run();
				if (ending === "error") expect(result.error).toContain("model trouble");
				else expect(result.error).toBeUndefined();
				expect(abort.signal.aborted).toBe(ending === "aborted");
				expect(live).toBe("edit");
				expect(t.stored(small)).toBe("edit");
				const models = t.db.query("SELECT model_id FROM turns ORDER BY created_at, rowid").values();
				expect(models.flat().slice(0, 2)).toEqual(["mock", "mock-2"]);
				expect(willBeSaved(t.fs, small, "anything")).toBe(false);
			},
		);
	});

	test("a failed transaction is reported and every edit in it is saved by the next run", async () => {
		const t = setup();
		t.db.run(
			"CREATE TRIGGER refuse BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
		);
		const failed = await t.turn(async () => {
			await t.fs.writeFile(small, "one");
			await t.fs.writeFile("/tmp/two.txt", "two");
		});
		expect(failed.changes).toBe(0);
		expect(failed.unsaved?.map((f) => f.path).sort()).toEqual([small, "/tmp/two.txt"].sort());
		expect(t.db.inTransaction).toBe(false);
		expect(t.events).toEqual([]);
		expect(t.logs[0]?.context).toMatchObject({ error: expect.stringContaining("disk trouble") });
		t.db.run("DROP TRIGGER refuse");
		await t.turn();
		expect(t.stored(small)).toBe("one");
		expect(t.stored("/tmp/two.txt")).toBe("two");
	});

	test("files past the per-save total are saved by later runs", async () => {
		const t = setup();
		const paths = Array.from({ length: 52 }, (_, i) => `/tmp/f${i}.bin`);
		const body = "z".repeat(LIMIT);
		const first = await t.turn(async () => {
			for (const path of paths) await t.fs.writeFile(path, body);
		});
		expect(first.changes).toBe(50);
		expect(first.unsaved).toHaveLength(2);
		await t.turn();
		expect(paths.every((path) => t.stored(path) !== undefined)).toBe(true);
	});

	test("another thread's retry does not claim or report the edit", async () => {
		const t = setup();
		await t.turn(() => t.fs.writeFile(large, big()), "thread-a");
		expect((await t.turn(undefined, "thread-b")).unsaved ?? []).toEqual([]);
		await t.fs.writeFile(large, "fits");
		const other = await t.turn(undefined, "thread-b");
		expect(t.stored(large)).toBe("fits");
		expect(other.changedPaths).toEqual([]);
		// The file stays recorded as thread-a's, which hears about it without touching anything.
		expect(findMemoryValueByKey(t.db, `_internal.file_thread.${large}`)?.value).toBe("thread-a");
		expect((await t.turn(undefined, "thread-a")).savedLater).toEqual([large]);
	});

	test("an offload stored by another user's run belongs to the user who made it", async () => {
		const t = setup();
		const now = new Date().toISOString();
		insertRow(
			t.db,
			"threads",
			{
				id: "thread-a",
				user_id: "alice",
				interface: "web",
				host_origin: SITE,
				created_at: now,
				last_message_at: now,
				modified_at: now,
			},
			SITE,
		);
		const path = "/home/user/.tool-results/call.txt";
		const sandbox = t.adapter("thread-a");
		await sandbox.capturePreSnapshot();
		await expect(sandbox.writeFile(path, big())).rejects.toThrow();
		await t.fs.writeFile(path, "fits");
		await t.turn(undefined, "thread-b");
		expect(findFileByPathActive(t.db, path)).toMatchObject({
			content: "fits",
			created_by: "alice",
		});
	});

	test.each(["new", "repeated"])(
		"a refused %s offload is undone, not recorded, and never retried",
		async (kind) => {
			const t = setup();
			const now = new Date().toISOString();
			insertRow(
				t.db,
				"threads",
				{
					id: "thread-a",
					user_id: "alice",
					interface: "web",
					host_origin: SITE,
					created_at: now,
					last_message_at: now,
					modified_at: now,
				},
				SITE,
			);
			const path = "/home/user/.tool-results/call.txt";
			const body = kind === "new" ? "mine" : big();
			const sandbox = t.adapter("thread-a");
			await sandbox.capturePreSnapshot();
			if (kind === "repeated") await expect(sandbox.writeFile(path, body)).rejects.toThrow();
			insertRow(
				t.db,
				"files",
				{
					id: path,
					path,
					content: "theirs",
					size_bytes: 6,
					created_at: now,
					modified_at: now,
					created_by: "bob",
				},
				"other-site",
			);
			const row = () => t.db.query("SELECT * FROM files WHERE path = ?").get(path);
			const stored = row();
			await expect(sandbox.writeFile(path, body)).rejects.toThrow();
			expect(unsavedEditsOf(t.fs).edits.size).toBe(0);
			if (kind === "new") expect(await t.fs.exists(path)).toBe(false);
			else expect(await t.fs.readFile(path)).toBe("theirs");
			await sandbox.persistFs();
			await t.turn(undefined, "thread-b");
			expect(row()).toEqual(stored);
		},
	);

	test("an aux agent's unsaved edit is also reported to the thread that dispatched it", async () => {
		const edit = { run: async () => {} };
		const t = setup(() => edit.run());
		edit.run = () => t.fs.writeFile(large, big());
		const result = await t.factory.createAuxLoopRunner({ platform: "web" })({
			threadId: "thread-aux",
			agentId: "agent",
			persona: "a focused aux",
			modelHint: "mock",
			allowlistedTools: null,
			instructions: "write the file",
			userId: "user",
			parentThreadId: "thread-a",
		});
		expect(result.error).toBeUndefined();
		// A background aux finishes before the parent's next run takes its snapshot.
		expect((await t.turn(undefined, "thread-b")).unsaved).toEqual([]);
		expect((await t.turn(undefined, "thread-a")).unsaved?.map((f) => f.path)).toEqual([large]);
		expect((await t.turn(undefined, "thread-a")).unsaved).toEqual([]);
		expect(t.logs.filter(({ context }) => context.path === large)).toHaveLength(1);
	});

	test("an offloaded result too large to store fails the offload and stays reported", async () => {
		const t = setup();
		const path = "/home/user/.tool-results/call.txt";
		const sandbox = t.adapter();
		await sandbox.capturePreSnapshot();
		await expect(sandbox.writeFile(path, big())).rejects.toThrow();
		expect((await sandbox.persistFs()).unsaved?.map((f) => f.path)).toEqual([path]);
	});

	test("the thread receives one developer notice naming path, size and limit", async () => {
		const hook = { run: async (): Promise<unknown> => {} };
		const t = setup(async () => void (await hook.run()));
		await t.converse(hook, async () => {
			await t.fs.writeFile(small, "kept");
			await t.fs.writeFile(large, big());
		});
		const notices = await t.converse(hook);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain(JSON.stringify(large));
		expect(notices[0]).toContain(String(LIMIT + 1));
		expect(notices[0]).toContain(String(LIMIT));
		expect(t.stored(small)).toBe("kept");
	});

	test("unsaved files past ten are listed by the next run's notice, then no more", async () => {
		const hook = { run: async (): Promise<unknown> => {} };
		const t = setup(async () => void (await hook.run()));
		const paths = Array.from({ length: 12 }, (_, i) => `/home/user/large-${i}.txt`);
		await t.converse(hook, async () => {
			for (const path of paths) await t.fs.writeFile(path, big());
		});
		await t.converse(hook);
		const notices = await t.converse(hook);
		expect(notices).toHaveLength(2);
		const named = notices.map((text) => paths.filter((p) => text.includes(JSON.stringify(p))));
		expect(named.map((list) => list.length)).toEqual([10, 2]);
		expect(new Set(named.flat()).size).toBe(12);
		expect(notices[0]).toContain("(+2 more, listed after the next run)");
		expect(notices[1]).not.toContain("listed after the next run");
	});

	test("held deletions take one line, and an abandoned one is reported", async () => {
		const hook = { run: async (): Promise<unknown> => {} };
		const t = setup(async () => void (await hook.run()));
		const old = Array.from({ length: 12 }, (_, i) => `/home/user/old-${i}.txt`);
		await t.turn(async () => {
			for (const path of old) await t.fs.writeFile(path, path);
		});
		await t.converse(hook, async () => {
			for (const path of old) await t.fs.rm(path);
			await t.fs.writeFile(large, big());
		});
		const held = await t.converse(hook);
		expect(held).toHaveLength(1);
		const lines = held[0]?.split("\n").filter((line) => line.includes("old-")) ?? [];
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("12 deletions postponed");
		expect(lines[0]).toContain(JSON.stringify(large));
		expect(lines[0]).toContain("other hosts still see");
		expect(lines[0]).toContain("restart");
		expect(t.logs.filter(({ message }) => message.includes("deletion"))).toHaveLength(1);

		await Bun.sleep(2);
		const changed = old[3] as string;
		updateRow(t.db, "files", changed, { content: "peer", size_bytes: 4 }, "other-site");
		const after = await t.converse(hook);
		expect(await t.fs.readFile(changed)).toBe("peer");
		expect(after).toHaveLength(2);
		expect(after[1]).toContain("Not deleted, because a newer version was saved");
		expect(after[1]).toContain(JSON.stringify(changed));
	});

	test("a capture removal is never postponed, and an idle next run retries a failed one", async () => {
		const t = setup();
		const capture = `${REFUSAL_CAPTURE_ROOT}/site/0000000000001-a.body`;
		const now = "2099-01-01T00:00:00.000Z";
		const put = (path: string) =>
			insertRow(
				t.db,
				"files",
				{ id: path, path, content: "private", size_bytes: 7, created_at: now, modified_at: now },
				"other-site",
			);
		put(capture);
		const saved = await t.turn(async () => {
			await t.fs.rm(capture);
			await t.fs.writeFile(large, big());
		});
		expect(t.stored(capture)).toBeUndefined();
		expect(saved.heldDeletions).toBeUndefined();
		expect(saved.conflictPaths).toEqual([]);
		await t.turn(() => t.fs.rm(large));

		const second = capture.replace("-a.", "-b.");
		put(second);
		t.db.run(
			"CREATE TRIGGER refuse BEFORE UPDATE ON files BEGIN SELECT RAISE(ABORT, 'disk trouble'); END",
		);
		await t.turn(() => t.fs.rm(second));
		expect(t.stored(second)).toBe("private");
		expect(unsavedEditsOf(t.fs).edits.size).toBe(0);
		t.db.run("DROP TRIGGER refuse");
		await t.turn(undefined, "thread-b");
		expect(t.stored(second)).toBeUndefined();
		expect(await t.fs.exists(second)).toBe(false);
	});

	test("a peer accepts the removal of a capture written by a host whose clock ran ahead", async () => {
		const t = setup();
		const peer = setup();
		const capture = `${REFUSAL_CAPTURE_ROOT}/site/0000000000001-a.body`;
		const ahead = "2099-01-01T00:00:00.000Z";
		insertRow(
			t.db,
			"files",
			{
				id: capture,
				path: capture,
				content: "private",
				size_bytes: 7,
				created_at: ahead,
				modified_at: ahead,
			},
			"other-site",
		);
		const replicate = () => {
			const entries = t.db
				.query("SELECT * FROM change_log WHERE table_name = 'files' ORDER BY hlc")
				.all() as ChangeLogEntry[];
			for (const entry of entries) applyLWWReducer(peer.db, entry);
		};
		replicate();
		expect(peer.stored(capture)).toBe("private");
		await t.turn(() => t.fs.rm(capture));
		expect(t.stored(capture)).toBeUndefined();
		replicate();
		expect(peer.stored(capture)).toBeUndefined();
	});
});

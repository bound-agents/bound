/**
 * #909: a redacted tool result must leave the live workspace and must not be
 * stored again by a run whose baseline predates it. Drives the adapter
 * `createAgentLoopFactory` builds.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { redactMessage } from "@bound/agent";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	insertRow,
	setChangelogEventBus,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { createClusterFs } from "@bound/sandbox";
import {
	buildOffloadMessage,
	type ChangeLogEntry,
	offloadToolResultPath,
	TypedEventEmitter,
} from "@bound/shared";
import { replayEvents } from "../../../sync/src/reducers";
import { createAgentLoopFactory } from "../commands/start/agent-factory";
import { subscribeRedactedFileRemoval } from "../commands/start/sandbox";

const SITE = "test-site";
const SECRET = "hunter2-swordfish";
const path = offloadToolResultPath("thread-a", "call-1");
const other = "/home/user/notes.txt";

interface Adapter {
	rehydrateFs(): Promise<void>;
	capturePreSnapshot(): Promise<void>;
	persistFs(): Promise<{ conflictPaths?: string[]; changedPaths?: string[] }>;
	writeFile(path: string, content: string): Promise<void>;
}

const open: Database[] = [];
afterEach(() => {
	setSystemTime();
	setChangelogEventBus(null);
	for (const db of open.splice(0)) db.close();
});

function setup() {
	const db = new Database(":memory:");
	open.push(db);
	applySchema(db);
	applyMetricsSchema(db);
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
		} as never,
		SITE,
	);
	const cluster = createClusterFs({ db, siteId: SITE, hostName: "test", syncEnabled: false });
	const ctx = {
		db,
		siteId: SITE,
		hostName: "test",
		eventBus: new TypedEventEmitter(),
		optionalConfig: {},
		logger: { info() {}, debug() {}, warn() {}, error() {} },
	} as unknown as AppContext;
	const backend = { capabilities: () => ({}) } as unknown as LLMBackend;
	const router = new ModelRouter(new Map([["mock", backend]]), "mock");
	const factory = createAgentLoopFactory(ctx, router, undefined, cluster);
	const adapter = (threadId: string) =>
		(factory({ threadId, userId: "user" }) as unknown as { sandbox: Adapter }).sandbox;
	const redact = () => {
		insertRow(
			db,
			"messages",
			{
				id: "r1",
				thread_id: "thread-a",
				role: "tool_result",
				content: buildOffloadMessage(path, 60_000, "read"),
				tool_name: "call-1",
				created_at: now,
				modified_at: now,
				host_origin: SITE,
				deleted: 0,
			} as never,
			SITE,
		);
		expect(redactMessage(db, "r1", SITE).ok).toBe(true);
	};
	const rows = () => db.query("SELECT content, deleted FROM files WHERE path = ?").all(path);
	return { db, ctx, fs: cluster.fs, adapter, redact, rows };
}

describe("a redacted tool result file", () => {
	test("is not stored again by an overlapping run, whose own edits are kept", async () => {
		const t = setup();
		const b = t.adapter("thread-b");
		await b.capturePreSnapshot();
		const a = t.adapter("thread-a");
		await a.capturePreSnapshot();
		await a.writeFile(path, SECRET);
		await t.fs.writeFile(other, "mine");
		t.redact();

		const saved = await b.persistFs();
		expect(t.rows()).toEqual([{ content: "[redacted]", deleted: 1 }]);
		expect(await t.fs.exists(path)).toBe(false);
		expect(saved.changedPaths).toEqual([other]);
		expect(saved.conflictPaths).toEqual([]);
	});

	test("leaves the live workspace when the next run starts", async () => {
		const t = setup();
		const a = t.adapter("thread-a");
		await a.capturePreSnapshot();
		await a.writeFile(path, SECRET);
		t.redact();
		await t.adapter("thread-b").rehydrateFs();
		expect(await t.fs.exists(path)).toBe(false);
	});

	test("cannot be reused by a later result with the same call id", async () => {
		const t = setup();
		const a = t.adapter("thread-a");
		await a.capturePreSnapshot();
		await a.writeFile(path, SECRET);
		t.redact();
		// The loop keeps the result inline when the offload fails.
		await expect(a.writeFile(path, "second result")).rejects.toThrow("did not reach");
		expect(t.rows()).toEqual([{ content: "[redacted]", deleted: 1 }]);
		expect(await t.fs.exists(path)).toBe(false);
	});

	test("is not followed through a linked directory to another thread's file", async () => {
		const t = setup();
		const a = t.adapter("thread-a");
		await a.capturePreSnapshot();
		await a.writeFile(path, SECRET);
		const theirs = offloadToolResultPath("thread-b", "call-1");
		await t.fs.mkdir("/home/user/.tool-results/thread-b", { recursive: true });
		await t.fs.writeFile(theirs, "theirs");
		await t.fs.rm("/home/user/.tool-results/thread-a", { recursive: true });
		await t.fs.symlink("/home/user/.tool-results/thread-b", "/home/user/.tool-results/thread-a");
		t.redact();
		await t.adapter("thread-c").rehydrateFs();
		expect(await t.fs.readFile(theirs)).toBe("theirs");
	});

	test("leaves the live workspace of every host that stores the redaction, at once", async () => {
		// Construction, persistence and replay can all happen in the same millisecond.
		setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
		const here = setup();
		const peer = setup();
		const a = here.adapter("thread-a");
		await a.capturePreSnapshot();
		await a.writeFile(path, SECRET);
		expect(here.rows()).toEqual([{ content: SECRET, deleted: 0 }]);
		const replicate = () => {
			const events = here.db
				.query("SELECT * FROM change_log WHERE table_name = 'files' ORDER BY hlc")
				.all() as ChangeLogEntry[];
			expect(events.length).toBeGreaterThan(0);
			return replayEvents(peer.db, events, { eventBus: peer.ctx.eventBus });
		};
		expect(replicate()).toEqual({ applied: 1, skipped: 0 });
		expect(peer.rows()).toEqual([{ content: SECRET, deleted: 0 }]);
		await peer.adapter("thread-b").rehydrateFs();
		expect(await peer.fs.readFile(path)).toBe(SECRET);

		setChangelogEventBus(here.ctx.eventBus);
		const watching = [here, peer].map((t) => subscribeRedactedFileRemoval(t.ctx, t.fs));
		here.redact();
		replicate();
		for (const each of watching) await each.idle();
		expect(await here.fs.exists(path)).toBe(false);
		expect(await peer.fs.exists(path)).toBe(false);
		for (const each of watching) each.stop();
	});
});

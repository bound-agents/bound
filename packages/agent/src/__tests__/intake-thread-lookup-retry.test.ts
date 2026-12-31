/**
 * #975, #1005: platform intake looks its thread up before it queues the message. If that
 * read fails, the message is answered once reads work again, with a backoff, and without
 * another message or a restart. A real `ThreadExecutor` runs on a manual clock.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, ThreadExecutor } from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { RelayProcessor } from "../relay-processor";

const SITE = "intake-site";
const THREAD = "platform-thread";
const MESSAGE = "platform-message";
const FIRST_DELAY = 250;
const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function settle() {
	for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
}

function manualTimers() {
	let now = 0;
	let nextId = 0;
	const timers = new Map<number, { due: number; callback: () => void }>();
	return {
		setTimeout(callback: () => void, delayMs: number) {
			timers.set(++nextId, { due: now + delayMs, callback });
			return nextId;
		},
		clearTimeout(handle: unknown) {
			timers.delete(handle as number);
		},
		pending: () => timers.size,
		async advance(ms: number) {
			now += ms;
			for (const [id, timer] of [...timers])
				if (timer.due <= now) {
					timers.delete(id);
					timer.callback();
				}
			await settle();
		},
	};
}

describe("platform intake whose thread lookup fails (#975, #1005)", () => {
	let db: Database;
	let executor: ThreadExecutor;
	let processor: RelayProcessor;
	let timers: ReturnType<typeof manualTimers>;
	let runs: number;
	let failing: boolean;

	const intake = async (): Promise<void> => {
		try {
			await (
				processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
			).runLocalThreadLoop({
				threadId: THREAD,
				messageId: MESSAGE,
				userId: "platform:discord",
				platform: "discord",
			});
		} catch {}
		await settle();
	};
	const states = () =>
		(
			db
				.query(
					"SELECT claim_state AS s FROM durable_work WHERE kind = 'dispatch_message' ORDER BY rowid",
				)
				.all() as Array<{ s: string }>
		).map((row) => row.s);

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		runs = 0;
		failing = true;
		const now = new Date().toISOString();
		const times = { created_at: now, modified_at: now, deleted: 0 };
		insertRow(
			db,
			"threads",
			{
				id: THREAD,
				user_id: "u",
				interface: "discord",
				host_origin: "h",
				last_message_at: now,
				...times,
			},
			SITE,
		);
		insertRow(
			db,
			"messages",
			{
				id: MESSAGE,
				thread_id: THREAD,
				role: "developer",
				content: "hi",
				host_origin: SITE,
				...times,
			},
			SITE,
		);
		const realQuery = db.query.bind(db) as (sql: string) => unknown;
		(db as unknown as { query: (sql: string) => unknown }).query = (sql: string) => {
			if (failing && sql.includes("SELECT id, agent_id FROM threads")) {
				throw new Error("disk I/O error");
			}
			return realQuery(sql);
		};
		const eventBus = new TypedEventEmitter();
		processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
			logger,
			eventBus,
			{ siteId: SITE, hostName: "h", config: { modelBackends: { backends: [] } } } as never,
			undefined,
			(() => ({
				run: async () => {
					runs++;
					return { outcome: "completed" };
				},
			})) as never,
		);
		timers = manualTimers();
		executor = new ThreadExecutor(db, logger, { eventBus, timers });
		processor.setThreadExecutor(executor);
	});

	afterEach(() => {
		executor.stop();
		db.close();
	});

	it("answers the message once reads work again, with a backoff", async () => {
		await intake();
		expect(runs).toBe(0);
		await timers.advance(FIRST_DELAY);
		expect(runs).toBe(0);
		failing = false;
		await timers.advance(FIRST_DELAY * 2 - 1);
		expect(runs).toBe(0);
		await timers.advance(1);
		expect(runs).toBe(1);
		expect(states()).toEqual(["consumed"]);
		await timers.advance(30_000);
		expect(runs).toBe(1);
		expect(timers.pending()).toBe(0);
	});

	it("drops the retry at shutdown", async () => {
		await intake();
		expect(timers.pending()).toBe(1);
		executor.stop();
		expect(timers.pending()).toBe(0);
		failing = false;
		await timers.advance(30_000);
		expect(runs).toBe(0);
	});

	it("does not answer a message redacted or deleted before the retry", async () => {
		await intake();
		db.run("UPDATE messages SET content = '[redacted]' WHERE id = ?", [MESSAGE]);
		failing = false;
		await timers.advance(FIRST_DELAY);
		expect(runs).toBe(0);
		expect(states()).toEqual([]);
		expect(timers.pending()).toBe(0);
	});
});

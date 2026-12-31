/**
 * #963: a thread whose queued work cannot be claimed or settled backs off instead
 * of retrying at once, and recovers by itself. Everything runs through the real
 * server wiring on a manual clock, so no test waits for a real delay.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	enqueueNotification,
	insertRow,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { initServer } from "../server.js";

const SITE = "this-site";
const OWNER = "owner-site";
const MAIN = "main-thread";
const OTHER = "other-thread";
const AUX = "aux-thread";
const FIRST_DELAY = 250;
const MAX_DELAY = 30_000;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

/** Let every callback that is already due run. No backoff can end meanwhile. */
async function settle() {
	for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0));
}

function manualTimers() {
	let now = 0;
	let nextId = 0;
	const timers = new Map<number, { due: number; callback: () => void }>();
	return {
		now: () => now,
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

const times = () => {
	const now = new Date().toISOString();
	return { created_at: now, modified_at: now, deleted: 0 };
};

function addMessage(db: Database, id: string, thread_id: string, extra = {}) {
	insertRow(
		db,
		"messages",
		{ id, thread_id, role: "user", content: id, host_origin: SITE, ...times(), ...extra },
		SITE,
	);
}

/** Two main threads and one background aux whose errand `auxOrigin` dispatched. */
function makeDb(auxOrigin = SITE): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	insertRow(
		db,
		"agents",
		{ id: "agent", name: "w", persona: "w", tools: null, model_hint: null, ...times() },
		SITE,
	);
	for (const id of [MAIN, OTHER, AUX])
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "operator",
				interface: id === AUX ? "aux" : "web",
				host_origin: SITE,
				color: 0,
				title: "t",
				last_message_at: new Date().toISOString(),
				agent_id: id === AUX ? "agent" : null,
				parent_thread_id: id === AUX ? OTHER : null,
				...times(),
			},
			SITE,
		);
	addMessage(db, "placeholder", OTHER, {
		role: "tool_result",
		content: "[running]",
		tool_name: "call-1",
		metadata: JSON.stringify({ background: true, aux_thread: AUX }),
	});
	addMessage(db, "seed", AUX, {
		host_origin: auxOrigin,
		metadata: JSON.stringify({ background_parent: { thread_id: OTHER, call_id: "call-1" } }),
	});
	return db;
}

async function start(
	db: Database,
	onMainRun?: (run: number) => { yielded?: boolean },
	backends: unknown[] = [],
) {
	const eventBus = new TypedEventEmitter();
	const timers = manualTimers();
	const errors: string[] = [];
	const mainRuns: string[] = [];
	let auxRuns = 0;
	const factory = (config: { threadId: string }) => ({
		run: async () => {
			mainRuns.push(config.threadId);
			return { messagesCreated: 0, toolCallsMade: 0, ...onMainRun?.(mainRuns.length) };
		},
	});
	factory.createAuxLoopRunner = () => async () => ({ summary: `report ${++auxRuns}` });
	const server = await initServer({
		appContext: {
			db,
			config: {
				modelBackends: { backends: [], default: "fake" },
				allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
			},
			optionalConfig: {},
			eventBus,
			logger: { debug() {}, info() {}, warn() {}, error: (m: string) => errors.push(m) },
			siteId: SITE,
			hostName: SITE,
		},
		modelRouter: {
			getDefaultId: () => "fake",
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
			listBackends: () => backends,
			getDefault: () => {
				throw new Error("default backend is missing");
			},
		},
		agentLoopFactory: factory,
		executorTimers: timers,
		clusterFsObj: null,
		relayProcessor: {
			setAgentLoopFactory() {},
			setThreadExecutor() {},
			setWsRegistry() {},
			setPlatformMcpRegistry() {},
		},
		oauthMcpBridge: null,
		getMcpAppAccessToken: null,
		ports: { webPort: 0, syncPort: 0, webHost: "localhost", syncHost: "localhost" },
	} as never);
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await server.webServer?.stop();
		db.close();
	});
	const say = async (id: string, threadId = MAIN) => {
		addMessage(db, id, threadId);
		eventBus.emit("message:created", {
			message: { id, thread_id: threadId, role: "user", content: id } as never,
			thread_id: threadId,
		});
		await settle();
	};
	return {
		server,
		timers,
		errors,
		say,
		auxRuns: () => auxRuns,
		runs: (threadId = MAIN) => mainRuns.filter((id) => id === threadId).length,
		wake: async (thread_id: string) => {
			eventBus.emit("notify:enqueued", { thread_id });
			await settle();
		},
	};
}

/** Fail every statement on `threadId`'s queue rows that would set `state`. */
const refuseState = (db: Database, state: string, threadId: string) =>
	db.run(
		`CREATE TRIGGER refuse BEFORE UPDATE ON durable_work
		 WHEN NEW.claim_state = '${state}' AND json_extract(NEW.payload, '$.thread_id') = '${threadId}'
		 BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
	);
const heal = (db: Database) => db.run("DROP TRIGGER refuse");

/** Count the statements matching `sql`, and fail them while `failing()`. */
function watch(
	db: Database,
	matches: (sql: string, params: unknown[]) => boolean,
	failing: () => boolean,
) {
	let count = 0;
	for (const method of ["query", "prepare"] as const) {
		const real = db[method].bind(db) as (sql: string) => object;
		(db as unknown as Record<string, unknown>)[method] = (sql: string) => {
			const statement = real(sql);
			return new Proxy(statement, {
				get(target, key) {
					const value = Reflect.get(target, key, target);
					if (typeof value !== "function") return value;
					return (...params: unknown[]) => {
						if (["get", "all", "run"].includes(String(key)) && matches(sql, params)) {
							count++;
							if (failing()) throw new Error("disk I/O error");
						}
						return value.apply(target, params);
					};
				},
			});
		};
	}
	return () => count;
}

const states = (db: Database, threadId: string) =>
	(
		db
			.query(
				"SELECT claim_state AS s FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? ORDER BY created_at, rowid",
			)
			.all(threadId) as Array<{ s: string }>
	).map((row) => row.s);

const contents = (db: Database, threadId: string, role: string) =>
	(
		db
			.query("SELECT content AS c FROM messages WHERE thread_id = ? AND role = ? ORDER BY rowid")
			.all(threadId, role) as Array<{ c: string }>
	).map((row) => row.c);

describe("queued work that cannot be claimed (#963)", () => {
	it("backs off up to a cap, keeps other threads going, and recovers by itself", async () => {
		const db = makeDb();
		const claims = watch(
			db,
			(sql, params) => sql.includes("SET claim_state = 'processing'") && params.length === 3,
			() => false,
		);
		refuseState(db, "processing", MAIN);
		const host = await start(db);
		await host.say("one");
		expect(claims()).toBe(1);

		// New messages are queued. They neither cut the wait short nor add attempts.
		for (const id of ["two", "three", "four"]) await host.say(id);
		expect(claims()).toBe(1);
		await host.say("elsewhere", OTHER);
		expect(host.runs(OTHER)).toBe(1);

		let seen = claims();
		for (let delay = FIRST_DELAY; delay < MAX_DELAY; delay *= 2) {
			await host.timers.advance(delay - 1);
			expect(claims()).toBe(seen);
			await host.timers.advance(1);
			expect(claims()).toBe(++seen);
		}
		for (let i = 0; i < 5; i++) {
			await host.timers.advance(MAX_DELAY - 1);
			expect(claims()).toBe(seen);
			await host.timers.advance(1);
			expect(claims()).toBe(++seen);
		}
		// 13 failed attempts, logged at 1, 2, 4 and 8.
		expect(host.errors.filter((m) => m.includes("disk full"))).toHaveLength(4);

		heal(db);
		await host.timers.advance(MAX_DELAY);
		expect(host.runs()).toBe(1);
		expect(states(db, MAIN)).toEqual(["consumed", "consumed", "consumed", "consumed"]);
		// The backoff is forgotten: the next message runs at once.
		await host.say("five");
		expect(host.runs()).toBe(2);
		expect(host.timers.pending()).toBe(0);
	}, 60_000);

	it("retries a thread lookup that fails before the claim", async () => {
		const db = makeDb();
		let failing = true;
		const host = await start(db);
		const reads = watch(
			db,
			(sql) => /"agent_id" from "threads"/i.test(sql),
			() => failing,
		);
		await host.say("one");
		expect(reads()).toBe(1);
		failing = false;
		await host.timers.advance(FIRST_DELAY);
		expect(host.runs()).toBe(1);
		expect(states(db, MAIN)).toEqual(["consumed"]);
	});

	it("drops a pending retry at shutdown and leaves the message queued", async () => {
		const db = makeDb();
		refuseState(db, "processing", MAIN);
		const host = await start(db);
		await host.say("one");
		expect(host.timers.pending()).toBe(1);
		expect(await host.server.threadExecutor.waitForIdle(0)).toBe(true);
		host.server.stopScanIntervals();
		expect(host.timers.pending()).toBe(0);
		expect(states(db, MAIN)).toEqual(["pending"]);
	});
});

describe("a finished turn whose acknowledgement fails (#963)", () => {
	it("retries the acknowledgement and does not run the turn again", async () => {
		const db = makeDb();
		refuseState(db, "consumed", MAIN);
		const host = await start(db);
		await host.say("one");
		expect(host.runs()).toBe(1);
		await host.say("two");
		await host.timers.advance(FIRST_DELAY);
		await host.timers.advance(FIRST_DELAY * 2);
		expect(host.runs()).toBe(1);
		expect(states(db, MAIN)).toEqual(["processing", "pending"]);

		heal(db);
		await host.timers.advance(MAX_DELAY);
		// One more run, for the message that came in later.
		expect(host.runs()).toBe(2);
		expect(states(db, MAIN)).toEqual(["consumed", "consumed"]);
	});

	it("does not retry when only the thread's title cannot be generated", async () => {
		const db = makeDb();
		const host = await start(db, undefined, [{ id: "other" }]);
		await host.say("one");
		expect(host.runs()).toBe(1);
		expect(host.timers.pending()).toBe(0);
		expect(host.errors).toEqual([]);
		expect(states(db, MAIN)).toEqual(["consumed"]);
	});

	it("settles it at shutdown when writes work again", async () => {
		const db = makeDb();
		refuseState(db, "consumed", MAIN);
		const host = await start(db);
		await host.say("one");
		heal(db);
		host.server.stopScanIntervals();
		expect(states(db, MAIN)).toEqual(["consumed"]);
	});
});

describe("a background aux that cannot be settled (#963)", () => {
	it("backs off while the check for its report keeps failing", async () => {
		const db = makeDb();
		let failing = true;
		const host = await start(db);
		const reads = watch(
			db,
			(sql) => sql.includes("$.background_delivered"),
			() => failing,
		);
		enqueueMessage(db, "seed", AUX);
		await host.wake(AUX);
		expect(reads()).toBe(1);
		await host.wake(AUX);
		expect(reads()).toBe(1);
		await host.timers.advance(FIRST_DELAY);
		expect(reads()).toBe(2);
		expect(host.auxRuns()).toBe(0);
		failing = false;
		await host.timers.advance(FIRST_DELAY * 2);
		expect(host.auxRuns()).toBe(1);
		expect(states(db, AUX)).toEqual(["consumed"]);
	});

	it("retries a report that cannot be stored without running the errand again", async () => {
		const db = makeDb();
		const host = await start(db);
		db.run(
			"CREATE TRIGGER refuse BEFORE UPDATE ON messages WHEN NEW.id = 'placeholder' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		enqueueMessage(db, "seed", AUX);
		await host.wake(AUX);
		await host.timers.advance(FIRST_DELAY);
		expect(host.auxRuns()).toBe(1);
		heal(db);
		await host.timers.advance(FIRST_DELAY * 2);
		expect(host.auxRuns()).toBe(1);
		expect(contents(db, OTHER, "tool_result")).toEqual(["report 1"]);
		expect(states(db, AUX)).toEqual(["consumed"]);
	});

	it("backs off while the alert on a host that does not own it cannot be stored", async () => {
		const db = makeDb(OWNER);
		const host = await start(db);
		db.run(
			"CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'alert' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const claims = watch(
			db,
			(sql, params) => sql.includes("SET claim_state = 'processing'") && params.length === 3,
			() => false,
		);
		await host.say("hello", AUX);
		expect(claims()).toBe(1);
		await host.timers.advance(FIRST_DELAY);
		expect(claims()).toBe(2);
		heal(db);
		await host.timers.advance(FIRST_DELAY * 2);
		expect(contents(db, AUX, "alert")).toEqual([expect.stringContaining(OWNER)]);
		expect(states(db, AUX)).toEqual(["consumed"]);
		expect(host.auxRuns()).toBe(0);
	});
});

describe("a notification whose stored row cannot be looked up (#963)", () => {
	it("runs its turn once reads work, without another wake", async () => {
		const db = makeDb();
		let failing = false;
		const host = await start(db, (run) => {
			if (run > 1) return {};
			failing = true;
			return { yielded: true };
		});
		const stored = () =>
			(
				db.query("SELECT id FROM messages WHERE role = 'developer'").get() as {
					id: string;
				} | null
			)?.id;
		const reads = watch(
			db,
			(sql, params) =>
				/from "messages" where "id" = \?/i.test(sql) && failing && params.flat().includes(stored()),
			() => failing,
		);
		enqueueNotification(db, MAIN, { type: "proactive", content: "PING" }, "note");
		await host.wake(MAIN);
		expect(host.runs()).toBe(1);
		expect(reads()).toBe(1);
		await host.timers.advance(FIRST_DELAY);
		expect(reads()).toBe(2);
		failing = false;
		await host.timers.advance(FIRST_DELAY * 2);
		expect(host.runs()).toBe(2);
		expect(contents(db, MAIN, "developer")).toEqual([expect.stringContaining("PING")]);
		expect(states(db, MAIN)).toEqual(["consumed"]);
	});
});

describe("a stored user message whose queue write fails (#975, #1005)", () => {
	const refuseQueue = (db: Database) =>
		db.run(
			`CREATE TRIGGER refuse BEFORE INSERT ON durable_work
			 WHEN NEW.kind = 'dispatch_message' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
		);
	const trySay = async (host: Awaited<ReturnType<typeof start>>, id: string) => {
		try {
			await host.say(id);
		} catch {}
	};

	it("is queued and answered once when writes work again, in order, with a backoff", async () => {
		const db = makeDb();
		refuseQueue(db);
		const host = await start(db);
		await trySay(host, "one");
		await trySay(host, "two");
		expect(host.runs()).toBe(0);
		// 250 ms, then 500 ms: the waits double while the write fails.
		await host.timers.advance(FIRST_DELAY);
		await host.timers.advance(FIRST_DELAY * 2 - 1);
		expect(host.timers.pending()).toBe(1);
		heal(db);
		await host.timers.advance(1);
		expect(host.runs()).toBe(1);
		const order = db
			.query(
				"SELECT json_extract(payload, '$.message_id') AS m FROM durable_work WHERE kind = 'dispatch_message' ORDER BY created_at, rowid",
			)
			.all() as Array<{ m: string }>;
		expect(order.map((row) => row.m)).toEqual(["one", "two"]);
		expect(states(db, MAIN)).toEqual(["consumed", "consumed"]);
		await host.timers.advance(MAX_DELAY);
		expect(host.runs()).toBe(1);
		expect(host.timers.pending()).toBe(0);
	});

	it("drops the retry at shutdown", async () => {
		const db = makeDb();
		refuseQueue(db);
		const host = await start(db);
		await trySay(host, "one");
		expect(host.timers.pending()).toBe(1);
		host.server.stopScanIntervals();
		expect(host.timers.pending()).toBe(0);
		heal(db);
		await host.timers.advance(MAX_DELAY);
		expect(host.runs()).toBe(0);
	});

	it("does not answer a message redacted or deleted before the retry", async () => {
		const db = makeDb();
		refuseQueue(db);
		const host = await start(db);
		await trySay(host, "one");
		await trySay(host, "two");
		db.run("UPDATE messages SET content = '[redacted]' WHERE id = 'one'");
		db.run("UPDATE messages SET deleted = 1 WHERE id = 'two'");
		heal(db);
		await host.timers.advance(MAX_DELAY);
		expect(host.runs()).toBe(0);
		expect(states(db, MAIN)).toEqual([]);
	});
});

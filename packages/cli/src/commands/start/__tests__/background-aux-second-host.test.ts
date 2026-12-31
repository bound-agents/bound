/**
 * #967: a background aux's seed replicates to every host, but only the host that
 * dispatched the errand may run it. Two servers with separate databases share the
 * replicated rows. The test moves relay rows between them, as sync would.
 *
 * #968: archiving an aux thread does not change which loop may run on it.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { rerouteStrandedNotifyWakeups } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	enqueueNotification,
	findBackgroundPlaceholderDeliveryState,
	hasPending,
	insertRow,
	publishConnectedPeers,
	resetProcessingDurableWork,
	resolveDeferredToolResult,
	softDelete,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { initServer } from "../server.js";

const OWNER = "owner-site";
const OTHER = "other-site";
const PARENT = "parent-thread";
const AUX = "aux-thread";
const AGENT = "aux-agent";
const NOTE = { type: "proactive", content: "PING" };
const INPUTS = ["unwritable notification", "writable notification", "user message"] as const;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function until(done: () => boolean, what: string) {
	for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
	if (!done()) throw new Error(`timed out: ${what}`);
}

/** The errand as the `aux` tool leaves it on the host that dispatched it. */
function ownerDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	for (const site of [OWNER, OTHER])
		db.run(
			"INSERT INTO hosts (site_id, host_name, platforms, work_spool_capable, online_at, modified_at, deleted) VALUES (?1, ?1, '[]', 1, ?2, ?2, 0)",
			[site, now],
		);
	const times = { created_at: now, modified_at: now, deleted: 0 };
	insertRow(
		db,
		"agents",
		{ id: AGENT, name: "worker", persona: "worker", tools: null, model_hint: null, ...times },
		OWNER,
	);
	for (const [id, agentId] of [
		[PARENT, null],
		[AUX, AGENT],
	])
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "operator",
				interface: agentId ? "aux" : "web",
				host_origin: OWNER,
				color: 0,
				title: "t",
				last_message_at: now,
				agent_id: agentId,
				parent_thread_id: agentId ? PARENT : null,
				...times,
			},
			OWNER,
		);
	for (const row of [
		{
			id: "placeholder",
			thread_id: PARENT,
			role: "tool_result",
			content: "[running]",
			tool_name: "call-1",
			metadata: JSON.stringify({ background: true, aux_thread: AUX }),
		},
		{
			id: "seed",
			thread_id: AUX,
			role: "user",
			content: "errand",
			metadata: JSON.stringify({ background_parent: { thread_id: PARENT, call_id: "call-1" } }),
		},
	])
		insertRow(db, "messages", { ...row, host_origin: OWNER, ...times }, OWNER);
	enqueueMessage(db, "seed", AUX);
	return db;
}

/** What another host holds: every synced row, and none of the local queue. */
function replica(db: Database): Database {
	const copy = Database.deserialize(db.serialize());
	copy.run("DELETE FROM durable_work");
	return copy;
}

async function startHost(
	db: Database,
	siteId: string,
	gate?: Promise<void>,
	opts: {
		scanIntervals?: { expiryScanIntervalMs: number };
		warn?: (msg: string, ctx?: unknown) => void;
	} = {},
) {
	const eventBus = new TypedEventEmitter();
	let runs = 0;
	const mainRuns: string[] = [];
	const factory = (config: { threadId: string }) => ({
		run: async () => {
			mainRuns.push(config.threadId);
			return { messagesCreated: 0, toolCallsMade: 0 };
		},
	});
	factory.createAuxLoopRunner = () => async () => {
		runs++;
		await gate;
		return { summary: `report ${runs}` };
	};
	const server = await initServer({
		// The owner host here runs no relay processor: a forwarded stop (#1077) would wait its full window.
		threadCancelForwardTimeoutMs: 200,
		appContext: {
			db,
			config: {
				modelBackends: { backends: [], default: "fake" },
				allowlist: { default_web_user: "operator", users: { operator: { display_name: "Op" } } },
			},
			optionalConfig: {},
			eventBus,
			logger: {
				debug() {},
				info() {},
				warn: (m: string, c?: unknown) => opts.warn?.(m, c),
				error() {},
			},
			siteId,
			hostName: siteId,
		},
		modelRouter: {
			getDefaultId: () => "fake",
			getCacheTtl: () => undefined,
			getCacheWarmConfig: () => undefined,
			listBackends: () => [],
		},
		agentLoopFactory: factory,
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
		...(opts.scanIntervals && { scanIntervals: opts.scanIntervals }),
	} as never);
	const web = server.webServer;
	if (!web) throw new Error("web server did not start");
	const idle = () => !hasPending(db, AUX) && !server.threadExecutor.isActive(AUX);
	cleanups.push(async () => {
		server.handleMessageTracker.stopWatchdog?.();
		server.stopScanIntervals();
		server.stopLeaderElections();
		await web.stop();
		db.close();
	});
	const rows = (role: string) =>
		(
			db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = ? ORDER BY created_at, rowid",
				)
				.all(AUX, role) as Array<{ content: string }>
		).map((row) => row.content);
	return {
		db,
		bus: eventBus,
		rows,
		idle: () => until(idle, `${siteId} idle`),
		runs: () => runs,
		/** Runs of the main loop on the aux thread. There must never be one. */
		mainRunsOnAux: () => mainRuns.filter((id) => id === AUX).length,
		mainRuns: () => mainRuns.length,
		wake: (thread_id = AUX) => eventBus.emit("notify:enqueued", { thread_id }),
		reported: () =>
			findBackgroundPlaceholderDeliveryState(db, PARENT, "call-1")?.delivered === true,
		notify: () => {
			enqueueNotification(db, AUX, NOTE, `notify:${randomUUID()}`);
			eventBus.emit("notify:enqueued", { thread_id: AUX });
		},
		/** Another client's cancel through the real route. */
		cancel: () =>
			fetch(`http://localhost:${web.port()}/api/status/cancel/${AUX}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_id: "canceller", last_seq: 0 }),
			}),
		/** A stop forwarded from another host without a boundary (#1077). */
		forwardedStop: (queuedBefore: string) =>
			web.cancelThread?.(AUX, undefined, { forwarded: true, queuedBefore }),
		/** A user message through the real `message:send` handler. */
		say: async (content: string, order: Record<string, unknown> = {}) => {
			const before = rows("user").length;
			const ws = new WebSocket(`ws://localhost:${web.port()}/ws`);
			cleanups.push(() => ws.close());
			await new Promise<void>((resolve, reject) => {
				ws.onopen = () => resolve();
				ws.onerror = () => reject(new Error("socket failed to open"));
			});
			ws.send(JSON.stringify({ type: "message:send", thread_id: AUX, content, ...order }));
			await until(() => rows("user").length > before, "message stored");
		},
	};
}

type Host = Awaited<ReturnType<typeof startHost>>;

function relayed(db: Database) {
	return db
		.query(
			"SELECT target_site_id, payload, idempotency_key FROM durable_work WHERE kind = 'notify_wakeup'",
		)
		.all() as Array<{ target_site_id: string; payload: string; idempotency_key: string }>;
}

/** Hand `from`'s relay rows to `to`, as the relay consumer does. */
function deliver(from: Host, to: Host) {
	for (const row of relayed(from.db)) {
		const wire = JSON.parse(row.payload) as { thread_id: string; payload: Record<string, unknown> };
		enqueueNotification(to.db, wire.thread_id, wire.payload, row.idempotency_key);
	}
	to.wake();
}

const refuseWrites = (db: Database) =>
	db.run(
		"CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
	);

async function send(host: Host, input: (typeof INPUTS)[number]) {
	if (input === "user message") await host.say("hello");
	else {
		if (input === "unwritable notification") refuseWrites(host.db);
		host.notify();
	}
	await host.idle();
}

const goStale = (db: Database) =>
	db.run("UPDATE hosts SET modified_at = ?1, online_at = ?1 WHERE site_id = ?2", [
		new Date(Date.now() - 60 * 60_000).toISOString(),
		OWNER,
	]);

describe("a background aux on a host that did not dispatch it (#967)", () => {
	for (const state of ["running", "finished"] as const) {
		for (const input of INPUTS) {
			it(`${input} while the errand is ${state} on its own host`, async () => {
				let release = () => {};
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const owner = await startHost(ownerDb(), OWNER, gate);
				cleanups.push(() => release());
				await until(() => owner.runs() === 1, "errand started");
				if (state === "finished") {
					release();
					await owner.idle();
					expect(owner.reported()).toBe(true);
				}

				const other = await startHost(replica(owner.db), OTHER);
				await send(other, input);

				expect(other.runs()).toBe(0);
				expect(other.reported()).toBe(state === "finished");
				if (input === "user message") {
					// #970: the owner is woken for the stored message, not sent its text.
					expect(other.rows("user")).toEqual(["errand", "hello"]);
					expect(other.rows("alert")).toEqual([]);
					expect(messageWakes(other.db)).toEqual([
						{ target: OWNER, messageId: userMessageId(other.db, "hello") },
					]);
				} else {
					// The owner gets it. Nothing is written here, so it is delivered once.
					expect(relayed(other.db).map((row) => row.target_site_id)).toEqual([OWNER]);
					expect(other.rows("developer")).toEqual([]);
					expect(other.rows("alert")).toEqual([]);
					deliver(other, owner);
					release();
					await owner.idle();
					deliver(other, owner);
					await owner.idle();
					expect(owner.rows("developer")).toEqual([expect.stringContaining("PING")]);
					expect(owner.runs()).toBe(2);
				}
			});
		}
	}

	it("keeps a notification readable in the thread when the owner is offline", async () => {
		const db = replica(ownerDb());
		goStale(db);
		const other = await startHost(db, OTHER);
		await send(other, "writable notification");
		expect(other.runs()).toBe(0);
		expect(relayed(db)).toEqual([]);
		expect(other.rows("developer")).toEqual([expect.stringContaining("PING")]);
		expect(other.rows("alert")).toEqual([expect.stringContaining(OWNER)]);
	});

	it("retries a notification it could neither forward nor write", async () => {
		const db = replica(ownerDb());
		goStale(db);
		const other = await startHost(db, OTHER);
		await send(other, "unwritable notification");
		expect(other.rows("developer")).toEqual([]);
		db.run("DROP TRIGGER refuse");
		// The message waits for its owner (#970), and its claim takes the kept notification.
		await other.say("hello");
		await until(() => other.rows("developer").length === 1, "notification stored");
		expect(other.runs()).toBe(0);
		expect(other.rows("developer")).toEqual([expect.stringContaining("PING")]);
	});

	it("does not forward a notification an interrupted attempt already stored", async () => {
		const db = replica(ownerDb());
		goStale(db);
		const other = await startHost(db, OTHER);
		await send(other, "writable notification");
		// A crash before the ack leaves the claim to be repeated, and the owner is back.
		const now = new Date().toISOString();
		db.run("UPDATE hosts SET modified_at = ?1, online_at = ?1", [now]);
		db.run("UPDATE durable_work SET claim_state = 'pending', consumed_at = NULL");
		other.wake();
		await other.idle();
		expect(relayed(db)).toEqual([]);
		expect(other.rows("developer")).toHaveLength(1);
		expect(other.rows("alert")).toHaveLength(1);
	});

	it("a cancel that drops a message gives the same alert, once (#998)", async () => {
		const db = replica(ownerDb());
		const other = await startHost(db, OTHER);
		db.run(
			"CREATE TRIGGER no_claim BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'processing' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		await other.say("hello", { client_id: "c", client_seq: 1 });
		await other.cancel();
		await other.cancel();
		db.run("DROP TRIGGER no_claim");
		await other.idle();
		expect(other.rows("alert")).toEqual([expect.stringContaining(`send it from ${OWNER}`)]);
		expect(other.runs()).toBe(0);
	});

	it("a forwarded stop does not report an errand queued after its cutoff (#1077)", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const db = ownerDb();
		db.run(
			"CREATE TRIGGER no_claim BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'processing' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const owner = await startHost(db, OWNER, gate);
		cleanups.push(() => release());
		owner.forwardedStop(new Date(Date.now() - 60_000).toISOString());
		expect(owner.reported()).toBe(false);
		db.run("DROP TRIGGER no_claim");
		release();
		owner.wake();
		await until(() => owner.runs() === 1, "errand ran");
		await owner.idle();
		await until(() => owner.reported(), "errand reported");
		const results = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.all(PARENT) as Array<{ content: string }>;
		expect(results.some((row) => row.content.includes("report 1"))).toBe(true);
	});
});

function messageWakes(db: Database) {
	return relayed(db).flatMap((row) => {
		const wire = JSON.parse(row.payload) as { message_id?: string };
		return wire.message_id ? [{ target: row.target_site_id, messageId: wire.message_id }] : [];
	});
}

function userMessageId(db: Database, content: string): string {
	const row = db
		.query("SELECT id FROM messages WHERE thread_id = ? AND role = 'user' AND content = ?")
		.get(AUX, content) as { id: string } | null;
	if (!row) throw new Error(`no message ${content}`);
	return row.id;
}

/** Copy a message row, as sync does. */
function replicate(from: Host, to: Host, id: string) {
	const row = from.db.query("SELECT * FROM messages WHERE id = ?").get(id) as Record<
		string,
		unknown
	>;
	const cols = Object.keys(row);
	to.db.run(
		`INSERT INTO messages (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
		cols.map((c) => row[c]) as never,
	);
	to.bus.emit("changelog:written", { hlc: "h", tableName: "messages", siteId: OTHER });
}

const wakeState = (db: Database, messageId: string) =>
	db
		.query(
			"SELECT claim_state, last_error FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.message_id') = ?",
		)
		.get(messageId) as { claim_state: string; last_error: string | null } | null;

/** Hand `from`'s message wakes to `to`, as the relay consumer does. */
function deliverMessageWakes(from: Host, to: Host) {
	for (const { messageId } of messageWakes(from.db)) enqueueMessage(to.db, messageId, AUX);
	to.wake();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a user message to a background aux through another host (#970)", () => {
	for (const state of ["running", "finished"] as const) {
		it(`wakes the aux once on its owner while the errand is ${state}`, async () => {
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const owner = await startHost(ownerDb(), OWNER, gate);
			cleanups.push(() => release());
			await until(() => owner.runs() === 1, "errand started");
			if (state === "finished") {
				release();
				await owner.idle();
			}
			const other = await startHost(replica(owner.db), OTHER);
			await other.say("hello");
			await other.idle();
			const id = userMessageId(other.db, "hello");
			expect(messageWakes(other.db)).toEqual([{ target: OWNER, messageId: id }]);

			// The wake can arrive before the message row: the aux waits for it.
			deliverMessageWakes(other, owner);
			release();
			await sleep(300);
			expect(owner.runs()).toBe(1);
			replicate(other, owner, id);
			await until(() => owner.runs() === 2, "aux woken by the message");
			await owner.idle();

			// Redelivery runs nothing more.
			deliverMessageWakes(other, owner);
			await owner.idle();
			expect(owner.runs()).toBe(2);
			expect(owner.mainRunsOnAux()).toBe(0);
			expect(other.mainRunsOnAux()).toBe(0);
			expect(other.runs()).toBe(0);
			expect(owner.rows("alert")).toEqual([]);
		});
	}

	it("tells the sender when the owner is offline and keeps the wake for its return", async () => {
		const db = replica(ownerDb());
		goStale(db);
		const other = await startHost(db, OTHER);
		await other.say("hello");
		await other.idle();
		expect(other.rows("alert")).toEqual([expect.stringContaining("offline")]);
		// Queued for the owner; the transfer carries it once that host is connected.
		expect(messageWakes(db)).toEqual([{ target: OWNER, messageId: userMessageId(db, "hello") }]);
		const state = db
			.query("SELECT claim_state FROM durable_work WHERE kind = 'notify_wakeup'")
			.get() as { claim_state: string };
		expect(state.claim_state).toBe("pending");
		// The stranded-wakeup sweep never runs it here instead.
		expect(rerouteStrandedNotifyWakeups(db, new TypedEventEmitter(), OTHER)).toBe(0);
		await other.idle();
		expect(other.runs()).toBe(0);
		expect(other.mainRunsOnAux()).toBe(0);
		expect(hasPending(db, AUX)).toBe(false);
	});

	it("a wake whose message has not synced holds back nothing else, and runs once it syncs", async () => {
		const owner = await startHost(ownerDb(), OWNER);
		await until(owner.reported, "errand reported");
		await owner.idle();
		const other = await startHost(replica(owner.db), OTHER);
		await other.say("hello");
		await other.idle();
		const id = userMessageId(other.db, "hello");

		deliverMessageWakes(other, owner);
		owner.notify();
		await until(() => owner.rows("developer").length === 1, "notification ran");
		await owner.idle();
		expect(owner.runs()).toBe(2);
		expect(wakeState(owner.db, id)?.claim_state).toBe("dead_letter");

		replicate(other, owner, id);
		await until(() => owner.runs() === 3, "aux woken by the message");
		await owner.idle();
		expect(wakeState(owner.db, id)?.claim_state).toBe("consumed");
	});

	it("checks for parked wakes once for a burst of synced messages", async () => {
		const owner = await startHost(ownerDb(), OWNER);
		await until(owner.reported, "errand reported");
		await owner.idle();
		// Let a check started by the errand's own messages finish first.
		await sleep(400);

		let checks = 0;
		const query = owner.db.query.bind(owner.db);
		owner.db.query = ((sql: string) => {
			if (sql.startsWith("SELECT 1 FROM durable_work") && sql.includes("last_error IN")) checks++;
			return query(sql);
		}) as typeof owner.db.query;
		for (let i = 0; i < 1000; i++)
			owner.bus.emit("changelog:written", { hlc: "h", tableName: "messages", siteId: OTHER });
		await sleep(400);
		expect(checks).toBe(1);
	});

	it("stops waiting for a message that never syncs, with a log line, and keeps the wake", async () => {
		const warned: string[] = [];
		const owner = await startHost(ownerDb(), OWNER, undefined, {
			scanIntervals: { expiryScanIntervalMs: 20 },
			warn: (m, c) => warned.push(`${m} ${JSON.stringify(c)}`),
		});
		await until(owner.reported, "errand reported");
		await owner.idle();
		enqueueMessage(owner.db, "never-synced", AUX);
		owner.wake();
		await until(() => wakeState(owner.db, "never-synced")?.claim_state === "dead_letter", "parked");
		await sleep(100);
		expect(warned.filter((w) => w.includes("never-synced"))).toEqual([]);

		// Its wait began longer ago than any sync backlog lasts.
		owner.db.run("UPDATE durable_work SET dead_lettered_at = ? WHERE kind = 'dispatch_message'", [
			new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
		]);
		await until(() => warned.some((w) => w.includes("never-synced")), "wait ended");
		const ended = wakeState(owner.db, "never-synced");
		expect(ended?.claim_state).toBe("dead_letter");
		expect(ended?.last_error).toContain("did not sync");
		expect(owner.runs()).toBe(1);
	});

	it("a deleted message does not wake the aux", async () => {
		const owner = await startHost(ownerDb(), OWNER);
		await until(owner.reported, "errand reported");
		await owner.idle();
		const other = await startHost(replica(owner.db), OTHER);
		await other.say("hello");
		await other.idle();
		const id = userMessageId(other.db, "hello");
		softDelete(other.db, "messages", id, OTHER);
		replicate(other, owner, id);
		deliverMessageWakes(other, owner);
		await owner.idle();
		expect(owner.runs()).toBe(1);
		expect(wakeState(owner.db, id)?.claim_state).toBe("consumed");
	});

	it("does not call an owner offline while the hub lists it connected (#1042)", async () => {
		const db = replica(ownerDb());
		goStale(db);
		publishConnectedPeers(db, "hub-site", { [OWNER]: Date.now() + 60_000 });
		const other = await startHost(db, OTHER);
		await other.say("hello");
		await other.idle();
		expect(other.rows("alert")).toEqual([]);
		expect(messageWakes(db)).toEqual([{ target: OWNER, messageId: userMessageId(db, "hello") }]);
	});
});

describe("a background aux on the host that dispatched it (#967)", () => {
	it("resumes once after a restart, from the rows v0.0.354 leaves", async () => {
		const db = ownerDb();
		db.run("UPDATE durable_work SET claim_state = 'processing', claim_token = 'old'");
		expect(resetProcessingDurableWork(db, "local")).toBe(1);
		const owner = await startHost(db, OWNER);
		await until(owner.reported, "errand reported");
		await owner.idle();
		expect(owner.runs()).toBe(1);
	});

	it("runs a finished aux for a user message after its dispatch row was pruned", async () => {
		const owner = await startHost(ownerDb(), OWNER);
		await until(owner.reported, "errand reported");
		await owner.idle();
		owner.db.run("DELETE FROM durable_work");
		await owner.say("one more thing");
		await until(() => owner.runs() === 2, "aux ran again");
		await owner.idle();
		expect(owner.runs()).toBe(2);
		expect(owner.rows("alert")).toEqual([]);
	});
});

/** Work of each kind that can still arrive after the thread was archived. */
const LATE_WORK = {
	notification: (db: Database) => {
		enqueueNotification(db, AUX, NOTE, "late-note");
	},
	"background result": (db: Database) => {
		const now = new Date().toISOString();
		insertRow(
			db,
			"messages",
			{
				id: "aux-placeholder",
				thread_id: AUX,
				role: "tool_result",
				content: "[running]",
				tool_name: "aux-call",
				metadata: JSON.stringify({ background: true, background_tool: { execution_id: "bg-1" } }),
				host_origin: OWNER,
				created_at: now,
				modified_at: now,
				deleted: 0,
			},
			OWNER,
		);
		const owner = { executionId: "bg-1" };
		resolveDeferredToolResult(db, AUX, "aux-call", "OUT", false, OWNER, undefined, undefined, {
			owner,
		});
	},
	"cache-warm poke": (db: Database) => {
		enqueueNotification(db, AUX, { type: "cache_warm_poke" }, "old-poke");
	},
};

const claimStates = (db: Database, threadId = AUX) =>
	(
		db
			.query(
				"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
			)
			.all(threadId) as Array<{ claim_state: string }>
	).map((row) => row.claim_state);

describe("an archived aux thread (#968)", () => {
	for (const [name, enqueue] of Object.entries(LATE_WORK)) {
		it(`background aux: a late ${name} never starts a main loop`, async () => {
			const owner = await startHost(ownerDb(), OWNER);
			await until(owner.reported, "errand reported");
			await owner.idle();
			softDelete(owner.db, "threads", AUX, OWNER);
			enqueue(owner.db);
			owner.wake();
			await owner.idle();

			expect(owner.mainRunsOnAux()).toBe(0);
			// As on a live aux: new input runs the aux loop, and a poke is dropped (#965).
			expect(owner.runs()).toBe(name === "cache-warm poke" ? 1 : 2);
			expect(owner.rows("developer")).toEqual(
				name === "notification" ? [expect.stringContaining("PING")] : [],
			);
			expect(new Set(claimStates(owner.db))).toEqual(new Set(["consumed"]));
		});

		it(`foreground aux: a late ${name} stays queued and starts nothing`, async () => {
			const db = ownerDb();
			db.run("UPDATE messages SET metadata = NULL WHERE id = 'seed'");
			db.run("DELETE FROM durable_work");
			softDelete(db, "threads", AUX, OWNER);
			enqueue(db);
			// Startup recovery wakes the thread once, then the listener does.
			const owner = await startHost(db, OWNER);
			owner.wake();
			await new Promise((r) => setTimeout(r, 50));

			expect(owner.mainRunsOnAux()).toBe(0);
			expect(owner.runs()).toBe(0);
			expect(claimStates(db)).toEqual(["pending"]);
		});
	}

	it("still runs an errand that was queued before the archive, and reports to the parent", async () => {
		const db = ownerDb();
		softDelete(db, "threads", AUX, OWNER);
		const owner = await startHost(db, OWNER);
		await owner.idle();
		expect(owner.mainRunsOnAux()).toBe(0);
		expect(owner.runs()).toBe(1);
		expect(owner.reported()).toBe(true);
	});

	it("forwards a notification from a host that does not own the errand (#967)", async () => {
		const db = replica(ownerDb());
		softDelete(db, "threads", AUX, OWNER);
		const other = await startHost(db, OTHER);
		await send(other, "writable notification");
		expect(other.mainRunsOnAux()).toBe(0);
		expect(other.runs()).toBe(0);
		expect(relayed(db).map((row) => row.target_site_id)).toEqual([OWNER]);
	});

	it("leaves archived main threads as they were: queued work runs the main loop", async () => {
		const db = ownerDb();
		db.run("DELETE FROM durable_work");
		softDelete(db, "threads", PARENT, OWNER);
		const owner = await startHost(db, OWNER);
		enqueueNotification(db, PARENT, NOTE, "late-note");
		owner.wake(PARENT);
		await until(() => claimStates(db, PARENT).join() === "consumed", "notification consumed");
		expect(owner.mainRuns()).toBe(1);
	});
});

describe("work for a thread whose row has not synced (#971)", () => {
	it("waits for the row, holds back nothing else, and runs the aux once it arrives", async () => {
		const db = ownerDb();
		const row = db.query("SELECT * FROM threads WHERE id = ?").get(AUX) as Record<string, unknown>;
		db.run("DELETE FROM threads WHERE id = ?", [AUX]);
		const owner = await startHost(db, OWNER);
		owner.notify();
		await owner.idle();
		await sleep(300);
		expect(owner.mainRunsOnAux()).toBe(0);
		expect(owner.runs()).toBe(0);
		expect(new Set(claimStates(db))).toEqual(new Set(["dead_letter"]));

		// Another thread's work is not held up.
		enqueueNotification(db, PARENT, NOTE, "parent-note");
		owner.wake(PARENT);
		await until(() => claimStates(db, PARENT).join() === "consumed", "parent ran");
		expect(owner.mainRuns()).toBe(1);

		// The row lands, as sync writes it.
		const cols = Object.keys(row);
		db.run(
			`INSERT INTO threads (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
			cols.map((c) => row[c]) as never,
		);
		owner.bus.emit("changelog:written", { hlc: "h", tableName: "threads", siteId: OTHER });
		await until(owner.reported, "errand reported");
		await owner.idle();
		expect(owner.runs()).toBe(1);
		expect(owner.mainRunsOnAux()).toBe(0);
		expect(owner.rows("developer")).toEqual([expect.stringContaining("PING")]);
		expect(new Set(claimStates(db))).toEqual(new Set(["consumed"]));

		// Redelivery runs nothing more.
		owner.wake();
		await owner.idle();
		expect(owner.runs()).toBe(1);
	});

	it("stops waiting for a row that never syncs, with a log line, and keeps the work", async () => {
		const warned: string[] = [];
		const db = ownerDb();
		db.run("DELETE FROM threads WHERE id = ?", [AUX]);
		const owner = await startHost(db, OWNER, undefined, {
			scanIntervals: { expiryScanIntervalMs: 20 },
			warn: (m, c) => warned.push(`${m} ${JSON.stringify(c)}`),
		});
		await owner.idle();
		await until(() => claimStates(db).join() === "dead_letter", "parked");
		db.run("UPDATE durable_work SET dead_lettered_at = ? WHERE kind = 'dispatch_message'", [
			new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
		]);
		await until(() => warned.some((w) => w.includes(AUX)), "wait ended");
		const ended = db
			.query("SELECT claim_state, last_error FROM durable_work WHERE kind = 'dispatch_message'")
			.get() as { claim_state: string; last_error: string };
		expect(ended.claim_state).toBe("dead_letter");
		expect(ended.last_error).toContain("did not sync");
		expect(owner.mainRunsOnAux()).toBe(0);
		expect(owner.runs()).toBe(0);
	});
});

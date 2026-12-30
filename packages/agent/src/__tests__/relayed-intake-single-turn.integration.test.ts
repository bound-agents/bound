/**
 * #995: one chat-platform message starts exactly one turn, whichever host leads
 * the connector. Two hosts with their own databases run the real registry,
 * scheduler and relay processor; the test carries spool rows between them.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	deadLetterExpiredDurableWork,
	getChangeLogHlcAtOffset,
	INTAKE_AWAITING_SYNC_LAST_ERROR,
	insertDurableWork,
	insertRow,
	reclassifyTransferExhaustedDeadLetters,
	setChangelogEventBus,
	setDurableWorkEventBus,
	ThreadExecutor,
	TRANSFER_EXHAUSTED_LAST_ERROR,
	updateRow,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import {
	createConnectorHandle,
	PlatformMcpRegistry,
	registerConnectorEventDelivery,
} from "@bound/platforms";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { decodeFrame, updatePeerCursor, WsMessageType, WsTransport } from "@bound/sync";
import { VirtualTimeScheduler } from "rxjs";
import { RelayProcessor } from "../relay-processor";
import { routeRelayRequest } from "../relay-router";
import { Scheduler } from "../scheduler";
import type { AgentLoopConfig, AgentLoopResult } from "../types";
import { waitFor } from "./helpers";

const LEADER = "leader-spoke";
// Sorts before LEADER: with no other preference, intake goes to the lowest site id.
const HUB = "a-hub";
/** First release whose hub forwards a relayed message under its own key. */
const INTAKE_FORWARD_VERSION = "0.0.357";
const THREAD = "platform-thread";
const TASK = "bound-task";
const MINUTE = 60_000;
const logger = { debug() {}, info() {}, warn() {}, error() {} };

type SpoolRow = Parameters<typeof insertDurableWork>[1];

interface Host {
	siteId: string;
	db: Database;
	bus: TypedEventEmitter;
	processor: RelayProcessor;
	turns: string[];
	/** For each intake turn, whether its message was in the thread when it started. */
	sawMessage: boolean[];
	deliver: (ids: string[]) => void;
	/** Let the scheduler and the relay lane finish everything they can start. */
	settle: () => Promise<void>;
	recover: (now?: Date) => Promise<void>;
	/** Move the relay processor's clock forward. */
	advance: (ms: number) => void;
	close: () => Promise<void>;
}

const hosts: Host[] = [];

function makeHost(
	siteId: string,
	opts: {
		hubSiteId?: string;
		platformHost?: string;
		runCount?: number;
		capable?: string[];
		version?: string | null;
	},
): Host {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const now = new Date().toISOString();
	db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)", [siteId]);
	for (const id of [LEADER, HUB]) {
		db.run(
			`INSERT INTO hosts (site_id, host_name, version, platforms, online_at, modified_at, work_spool_capable, deleted)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
			[
				id,
				id,
				opts.version === undefined ? INTAKE_FORWARD_VERSION : opts.version,
				opts.platformHost === id ? '["discord"]' : null,
				now,
				now,
				(opts.capable ?? [LEADER, HUB]).includes(id) ? 1 : 0,
			],
		);
	}
	insertRow(
		db,
		"threads",
		{
			id: THREAD,
			// The host operator owns it: system tasks keep only operator or system threads (#915).
			user_id: deterministicUUID(BOUND_NAMESPACE, "test"),
			interface: "platform",
			host_origin: LEADER,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);
	const handleId = createConnectorHandle(db, siteId, {
		serverName: "discord",
		eventName: "message.received",
		eventArgs: { channel_id: "c" },
		deliveryMode: "push",
		taskId: TASK,
	});
	insertRow(
		db,
		"tasks",
		{
			id: TASK,
			type: "event",
			status: "pending",
			trigger_spec: `connector:event:${handleId}`,
			thread_id: THREAD,
			owner_user_id: "system",
			run_count: opts.runCount ?? 0,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		siteId,
	);

	const eventBus = new TypedEventEmitter();
	const turns: string[] = [];
	const sawMessage: boolean[] = [];
	const ctx = {
		db,
		logger,
		eventBus,
		hostName: siteId,
		siteId,
		config: {
			allowlist: { default_web_user: "test", users: { test: { display_name: "T" } } },
			modelBackends: { backends: [] },
		},
		optionalConfig: {},
	} as unknown as AppContext;
	const loop = (kind: string) => (config: AgentLoopConfig) => ({
		run: async (): Promise<AgentLoopResult> => {
			config.eventWakeup?.fold(100_000);
			turns.push(kind);
			if (kind === "intake") {
				sawMessage.push(db.query("SELECT 1 FROM messages WHERE role = 'developer'").get() !== null);
			}
			return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
		},
	});
	const scheduler = new Scheduler(ctx, loop("scheduled") as never, { leaseVerifySettleMs: 0 });
	// Ticks are driven by settle(); the timer itself never fires in a test.
	scheduler.start(60 * MINUTE);
	registerConnectorEventDelivery(eventBus, scheduler);
	const executor = new ThreadExecutor(db, logger);
	let skew = 0;
	const processor = new RelayProcessor(
		db,
		siteId,
		new Map(),
		new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
		logger,
		eventBus,
		ctx,
		undefined,
		new Map(),
		loop("intake") as never,
		() => Date.now() + skew,
	);
	processor.setThreadExecutor(executor);
	const registry = new PlatformMcpRegistry({
		db,
		siteId,
		eventBus,
		logger,
		hubSiteId: opts.hubSiteId,
		routeRelayRequest: (params) => routeRelayRequest(db, { ...params, topologyRole: "spoke" }),
	});
	const subscription = {
		handleId,
		serverName: "discord",
		eventName: "message.received",
		params: { channel_id: "c" },
		deliveryMode: "push",
		taskId: TASK,
		threadId: THREAD,
		buffer: [],
		flushTimer: null,
		deduplicationSet: new Set<string>(),
		persistedCursor: null,
		stream: null,
		reconnectTimer: null,
		reconnectAttempts: 0,
		rediscovered: false,
	};
	const idle = () =>
		waitFor(
			() =>
				(scheduler as unknown as { runningTasks: Map<string, unknown> }).runningTasks.size === 0 &&
				!executor.isActive(THREAD),
		);
	const host: Host = {
		siteId,
		db,
		bus: eventBus,
		processor,
		turns,
		sawMessage,
		deliver: (ids) =>
			registry.deliverBatch(
				subscription as never,
				ids.map((eventId) => ({
					eventId,
					name: "message.received",
					timestamp: now,
					data: { channel_id: "c", text: eventId },
					cursor: eventId,
				})),
			),
		settle: async () => {
			// One claim per kind and pass, so repeat until neither side has work.
			for (let pass = 0; pass < 4; pass++) {
				(scheduler as unknown as { tick: () => void }).tick();
				await (
					processor as unknown as { processPendingDurableWork: () => Promise<void> }
				).processPendingDurableWork();
				await idle();
			}
		},
		recover: async (at = new Date()) => {
			(
				processor as unknown as { recoverUndeliveredIntake?: (now: Date) => void }
			).recoverUndeliveredIntake?.(at);
			await idle();
		},
		advance: (ms) => {
			skew += ms;
		},
		close: async () => {
			scheduler.stop();
			executor.stop();
			await registry.shutdown();
			db.close();
		},
	};
	hosts.push(host);
	return host;
}

/** What SPOOL_TRANSFER, its ack and changelog sync do between two connected hosts. */
function carry(from: Host, to: Host): number {
	for (const row of from.db.query("SELECT * FROM messages").all() as Record<string, unknown>[]) {
		if (to.db.query("SELECT 1 FROM messages WHERE id = ?").get(row.id as string)) continue;
		insertRow(to.db, "messages", row, to.siteId);
	}
	const rows = from.db
		.query("SELECT * FROM durable_work WHERE target_site_id = ? AND claim_state = 'pending'")
		.all(to.siteId) as Array<SpoolRow & { id: string }>;
	for (const row of rows) {
		insertDurableWork(to.db, row);
		from.db.run("DELETE FROM durable_work WHERE id = ?", [row.id]);
	}
	return rows.length;
}

async function runCluster(leader: Host, hub: Host): Promise<void> {
	for (let round = 0; round < 3; round++) {
		await leader.settle();
		carry(leader, hub);
		await hub.settle();
		carry(hub, leader);
	}
	await leader.settle();
}

/** Releases before the #995 forward reused the held row's key, so the spool dropped it. */
function dropForwards(hub: Host): void {
	hub.db.run("DELETE FROM durable_work WHERE idempotency_key LIKE 'forward:%'");
}

function cluster(
	opts: {
		platformHost?: string;
		runCount?: number;
		capable?: string[];
		version?: string | null;
	} = {},
) {
	return {
		leader: makeHost(LEADER, { ...opts, hubSiteId: HUB }),
		hub: makeHost(HUB, opts),
	};
}

const storedMessages = (host: Host) =>
	host.db.query("SELECT COUNT(*) AS n FROM messages WHERE deleted = 0").get();

afterEach(async () => {
	for (const host of hosts.splice(0)) await host.close();
});

describe("a relayed platform message starts one turn (#995)", () => {
	for (const runCount of [0, 3]) {
		it(`runs once on the hub when no host claims the platform, run_count=${runCount}`, async () => {
			const { leader, hub } = cluster({ runCount });
			leader.deliver(["e1"]);
			await runCluster(leader, hub);
			expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: [], hub: ["intake"] });
		});

		it(`runs once on the leader when it hosts the platform, run_count=${runCount}`, async () => {
			const { leader, hub } = cluster({ runCount, platformHost: LEADER });
			leader.deliver(["e1"]);
			await runCluster(leader, hub);
			expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["intake"], hub: [] });
		});

		it(`runs once without a relay, run_count=${runCount}`, async () => {
			const single = makeHost(LEADER, { runCount });
			const leadingHub = makeHost(HUB, { runCount, hubSiteId: HUB });
			for (const host of [single, leadingHub]) {
				host.deliver(["e1"]);
				await host.settle();
				expect(host.turns).toEqual(["scheduled"]);
			}
		});
	}

	it("starts no scheduled turn for a batch, and one turn per relayed message", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER });
		leader.deliver(["e1", "e2", "e3"]);
		await runCluster(leader, hub);
		expect(hub.turns).toEqual([]);
		expect(leader.turns).toEqual(["intake", "intake", "intake"]);
	});

	it("folds a local batch into one turn", async () => {
		const single = makeHost(LEADER, {});
		single.deliver(["e1", "e2", "e3"]);
		await single.settle();
		expect(single.turns).toEqual(["scheduled"]);
	});

	for (const runCount of [0, 3]) {
		it(`runs on the leader when the relay is refused, run_count=${runCount}`, async () => {
			const { leader, hub } = cluster({ runCount, capable: [LEADER] });
			leader.deliver(["e1", "e2"]);
			await runCluster(leader, hub);
			expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["scheduled"], hub: [] });
			expect(
				leader.db
					.query("SELECT COUNT(*) AS n FROM durable_work WHERE claim_state = 'consumed'")
					.get(),
			).toEqual({ n: 2 });
		});
	}

	it("runs on the hub when the forward to the platform's host is refused", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER, capable: [HUB] });
		leader.deliver(["e1"]);
		await runCluster(leader, hub);
		expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: [], hub: ["intake"] });
	});

	it("runs on the leader once when the hub stays down until the relay expires", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		await leader.settle();
		await leader.recover();
		expect(leader.turns).toEqual([]);
		const later = new Date(Date.now() + 6 * MINUTE);
		deadLetterExpiredDurableWork(leader.db, later.toISOString());
		await leader.recover(later);
		await leader.recover(later);
		await leader.settle();
		expect(leader.turns).toEqual(["intake"]);
	});

	it("recovers an expired relay before the expiry sweep reaches it", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		await leader.recover(new Date(Date.now() + 6 * MINUTE));
		expect(leader.turns).toEqual(["intake"]);
	});

	it("recovers a relay whose transfers were never acknowledged", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		leader.db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = ?, dead_lettered_at = ?",
			[TRANSFER_EXHAUSTED_LAST_ERROR, new Date().toISOString()],
		);
		await leader.recover();
		expect(leader.turns).toEqual(["intake"]);
	});

	it("runs on the hub when the platform's host is gone before the forward arrives", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER });
		leader.deliver(["e1"]);
		carry(leader, hub);
		await hub.settle();
		expect(hub.turns).toEqual([]);
		await hub.recover(new Date(Date.now() + 6 * MINUTE));
		expect(hub.turns).toEqual(["intake"]);
	});

	it("still runs a message the hub claims after its deadline", async () => {
		const { leader, hub } = cluster({});
		leader.deliver(["e1"]);
		leader.db.run("UPDATE durable_work SET expires_at = '2020-01-01T00:00:00.000Z'");
		carry(leader, hub);
		await hub.settle();
		expect(hub.turns).toEqual(["intake"]);
	});

	it("leaves old messages and other failures alone", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1", "e2"]);
		const hourAgo = new Date(Date.now() - 60 * MINUTE).toISOString();
		leader.db.run("UPDATE messages SET created_at = ? WHERE content LIKE '%e1%'", [hourAgo]);
		leader.db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'expired', dead_lettered_at = ? WHERE idempotency_key LIKE '%e1'",
			[hourAgo],
		);
		leader.db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = 'other', dead_lettered_at = ? WHERE idempotency_key LIKE '%e2'",
			[new Date().toISOString()],
		);
		await leader.recover();
		expect(leader.turns).toEqual([]);
	});

	for (const version of ["0.0.355", "0.0.356", null, "1", "dev", "0.0.357-rc.1"]) {
		it(`answers a first message when the hub is on ${version} and drops the forward`, async () => {
			const { leader, hub } = cluster({ platformHost: LEADER, version });
			leader.deliver(["e1"]);
			await leader.settle();
			carry(leader, hub);
			await hub.settle();
			dropForwards(hub);
			await runCluster(leader, hub);
			expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["scheduled"], hub: [] });
		});
	}

	for (const version of [INTAKE_FORWARD_VERSION, "v0.1.0"]) {
		it(`leaves a first message to the relay when the hub is on ${version}`, async () => {
			const { leader, hub } = cluster({ platformHost: LEADER, version });
			leader.deliver(["e1"]);
			await runCluster(leader, hub);
			expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["intake"], hub: [] });
		});
	}

	const backdate = (host: Host, minutes: number) =>
		host.db.run("UPDATE messages SET created_at = ?", [
			new Date(Date.now() - minutes * MINUTE).toISOString(),
		]);

	it("keeps but does not answer an old message whose relay only just expired", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		backdate(leader, 180);
		leader.db.run("UPDATE durable_work SET expires_at = '2020-01-01T00:00:00.000Z'");
		deadLetterExpiredDurableWork(leader.db);
		await leader.recover();
		expect(leader.turns).toEqual([]);
		expect(storedMessages(leader)).toEqual({ n: 1 });
	});

	it("keeps but does not answer an old message the hub claims late", async () => {
		const { leader, hub } = cluster({});
		leader.deliver(["e1"]);
		backdate(leader, 180);
		carry(leader, hub);
		await hub.settle();
		expect(hub.turns).toEqual([]);
		expect(storedMessages(hub)).toEqual({ n: 1 });
	});

	it("does not run a very late forward again", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER });
		leader.deliver(["e1"]);
		carry(leader, hub);
		await hub.settle();
		backdate(leader, 180);
		carry(hub, leader);
		await leader.settle();
		expect(leader.turns).toEqual([]);
	});

	it("queues a recovered message in the transaction that takes its row", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		leader.db.run(`CREATE TRIGGER refuse BEFORE INSERT ON durable_work
			WHEN NEW.kind = 'dispatch_message' BEGIN SELECT RAISE(ABORT, 'refused'); END`);
		const later = new Date(Date.now() + 6 * MINUTE);
		await leader.recover(later).catch(() => {});
		leader.db.run("DROP TRIGGER refuse");
		await leader.recover(later);
		expect(leader.turns).toEqual(["intake"]);
	});
});

describe("a relayed platform message keeps its turn in edge cases (#1001)", () => {
	const later = () => new Date(Date.now() + 6 * MINUTE);
	const rows = (host: Host, kind: string) =>
		host.db
			.query("SELECT claim_state, attempt_count, last_error FROM durable_work WHERE kind = ?")
			.all(kind);
	const refuse = (host: Host, condition: string) =>
		host.db.run(`CREATE TRIGGER refuse BEFORE INSERT ON durable_work
			WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
	const RETRY_MS = 30_000;

	it("queues nothing for a deleted thread when it recovers a relay", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		leader.db.run("UPDATE threads SET deleted = 1");
		await leader.recover(later());
		expect(rows(leader, "dispatch_message")).toEqual([]);
		expect(leader.turns).toEqual([]);
	});

	it("recovers a relay that was redriven on reconnect and then lost again", async () => {
		const { leader } = cluster({});
		leader.deliver(["e1"]);
		leader.db.run(
			"UPDATE durable_work SET claim_state = 'dead_letter', last_error = ?, dead_lettered_at = ?, expires_at = ?",
			[
				TRANSFER_EXHAUSTED_LAST_ERROR,
				new Date().toISOString(),
				new Date(Date.now() + 7 * 24 * 60 * MINUTE).toISOString(),
			],
		);
		expect(reclassifyTransferExhaustedDeadLetters(leader.db, HUB, 15 * MINUTE)).toBe(1);
		await leader.recover();
		expect(leader.turns).toEqual([]);
		await leader.recover(later());
		expect(leader.turns).toEqual(["intake"]);
	});

	it("keeps the row claimable when queueing the message fails", async () => {
		const { leader, hub } = cluster({});
		leader.deliver(["e1"]);
		carry(leader, hub);
		refuse(hub, "NEW.kind = 'dispatch_message'");
		await hub.settle();
		expect(rows(hub, "intake")).toMatchObject([{ claim_state: "pending", attempt_count: 1 }]);
		hub.db.run("DROP TRIGGER refuse");
		await hub.settle();
		expect(hub.turns).toEqual([]);
		hub.advance(RETRY_MS);
		await hub.settle();
		expect(hub.turns).toEqual(["intake"]);
		expect(rows(hub, "intake")).toMatchObject([{ claim_state: "consumed" }]);
	});

	it("keeps the row claimable when storing the forward fails", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER });
		leader.deliver(["e1"]);
		carry(leader, hub);
		refuse(hub, "NEW.idempotency_key LIKE 'forward:%'");
		await hub.settle();
		hub.db.run("DROP TRIGGER refuse");
		hub.advance(RETRY_MS);
		await runCluster(leader, hub);
		expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["intake"], hub: [] });
	});

	it("dead-letters a row whose handling failed three times", async () => {
		const { leader, hub } = cluster({});
		leader.deliver(["e1"]);
		carry(leader, hub);
		refuse(hub, "NEW.kind = 'dispatch_message'");
		for (let attempt = 0; attempt < 5; attempt++) {
			await hub.settle();
			hub.advance(RETRY_MS);
		}
		const [row] = rows(hub, "intake") as Array<Record<string, unknown>>;
		expect(row).toMatchObject({ claim_state: "dead_letter", attempt_count: 3 });
		expect(row?.last_error).toContain("refused");
		hub.db.run("DROP TRIGGER refuse");
		await hub.recover(later());
		expect(hub.turns).toEqual([]);
	});

	it("runs on the hub at once when the platform's host is offline", async () => {
		const { leader, hub } = cluster({ platformHost: LEADER });
		const stale = new Date(Date.now() - 10 * MINUTE).toISOString();
		hub.db.run("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = ?", [
			stale,
			stale,
			LEADER,
		]);
		leader.deliver(["e1"]);
		carry(leader, hub);
		// Relayed by a host that no longer leads the platform.
		hub.db.run("UPDATE durable_work SET source_site = 'former-leader' WHERE kind = 'intake'");
		await hub.settle();
		expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: [], hub: ["intake"] });
	});

	describe("when the hub has not caught up with the sender", () => {
		const leaderLastSeen = (hub: Host, minutes: number) => {
			const at = new Date(Date.now() - minutes * MINUTE).toISOString();
			hub.db.run("UPDATE hosts SET modified_at = ?, online_at = ? WHERE site_id = ?", [
				at,
				at,
				LEADER,
			]);
		};
		/** The spool overtakes the changelog: the row arrives before what it names. */
		const arriveFirst = (leader: Host, hub: Host, missing: "message" | "thread") => {
			leader.deliver(["e1"]);
			carry(leader, hub);
			hub.db.run("DELETE FROM messages");
			if (missing === "thread") hub.db.run("DELETE FROM threads");
		};
		const syncRows = (leader: Host, hub: Host) => {
			for (const table of ["threads", "messages"] as const) {
				for (const row of leader.db.query(`SELECT * FROM ${table}`).all()) {
					const { id } = row as { id: string };
					if (hub.db.query(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) continue;
					insertRow(hub.db, table, row as Record<string, unknown>, hub.siteId);
				}
			}
		};

		for (const missing of ["message", "thread"] as const) {
			it(`runs on the leader last seen 12 hours ago, ${missing} not synced`, async () => {
				const { leader, hub } = cluster({ platformHost: LEADER });
				leaderLastSeen(hub, 12 * 60);
				arriveFirst(leader, hub, missing);
				await hub.settle();
				carry(hub, leader);
				await leader.settle();
				expect({ leader: leader.turns, hub: hub.turns }).toEqual({ leader: ["intake"], hub: [] });
			});

			it(`waits for the ${missing} when the hub itself must run it`, async () => {
				const { leader, hub } = cluster({});
				arriveFirst(leader, hub, missing);
				await hub.settle();
				await hub.recover();
				expect(hub.turns).toEqual([]);
				syncRows(leader, hub);
				await hub.recover();
				await hub.recover();
				expect(hub.turns).toEqual(["intake"]);
			});

			it(`waits for the ${missing} when the forward is refused`, async () => {
				const { leader, hub } = cluster({ platformHost: LEADER, capable: [HUB] });
				leaderLastSeen(hub, 12 * 60);
				arriveFirst(leader, hub, missing);
				await hub.settle();
				expect(hub.turns).toEqual([]);
				syncRows(leader, hub);
				await hub.recover();
				expect(hub.turns).toEqual(["intake"]);
			});

			it(`waits for the ${missing} when the forward expires`, async () => {
				const { leader, hub } = cluster({ platformHost: LEADER });
				leaderLastSeen(hub, 12 * 60);
				arriveFirst(leader, hub, missing);
				await hub.settle();
				await hub.recover(later());
				expect(hub.turns).toEqual([]);
				syncRows(leader, hub);
				await hub.recover(later());
				await hub.recover(later());
				expect(hub.turns).toEqual(["intake"]);
			});
		}

		it("does not hold up other messages", async () => {
			const { leader, hub } = cluster({});
			arriveFirst(leader, hub, "message");
			leader.db.run("DELETE FROM messages");
			leader.deliver(["e2"]);
			carry(leader, hub);
			await hub.settle();
			expect(hub.turns).toEqual(["intake"]);
			expect(rows(hub, "intake")).toMatchObject([
				{ claim_state: "dead_letter" },
				{ claim_state: "consumed" },
			]);
		});

		it("does not count the sender as live once its row has waited here", async () => {
			const { leader, hub } = cluster({ platformHost: LEADER });
			leaderLastSeen(hub, 12 * 60);
			leader.deliver(["e1"]);
			carry(leader, hub);
			hub.advance(6 * MINUTE);
			await hub.settle();
			expect(hub.turns).toEqual(["intake"]);
		});

		it("runs a forwarded row where it lands, whoever sent it", async () => {
			const { leader, hub } = cluster({ platformHost: LEADER });
			leader.deliver(["e1"]);
			carry(leader, hub);
			await hub.settle();
			carry(hub, leader);
			leader.db.run("UPDATE hosts SET platforms = NULL");
			await leader.settle();
			expect(leader.turns).toEqual(["intake"]);
			expect(carry(leader, hub)).toBe(0);
		});
	});
	describe("when the relay row reaches the hub before its message", () => {
		const KEY = new Uint8Array(32).fill(7);
		const cleanups: Array<() => void> = [];
		afterEach(() => {
			for (const cleanup of cleanups.splice(0)) cleanup();
		});

		/** Real transports on both hosts; the test hands the leader's frames to the hub. */
		function connect(leader: Host, hub: Host) {
			const sent: Uint8Array[] = [];
			const transports = [leader, hub].map(
				(host) =>
					new WsTransport({
						db: host.db,
						siteId: host.siteId,
						eventBus: host.bus,
						isHub: host === hub,
						logger,
					}),
			);
			const [leaderTransport, hubTransport] = transports as [WsTransport, WsTransport];
			for (const transport of transports) transport.start();
			// Both hosts start with the same rows, so the hub already has the leader's.
			// Otherwise the first live push would send them too (#888).
			const synced = getChangeLogHlcAtOffset(leader.db, 0);
			if (!synced) throw new Error("the leader has no change log");
			updatePeerCursor(leader.db, HUB, { last_sent: synced, last_confirmed: synced });
			leaderTransport.addPeer(HUB, (frame) => sent.push(frame) > 0, KEY);
			hubTransport.addPeer(LEADER, () => true, KEY);
			// Virtual time never advances, so no poll or 60 s pass can start the turn.
			const processing = hub.processor.start(500, new VirtualTimeScheduler());
			cleanups.push(() => {
				processing.stop();
				for (const transport of transports) transport.stop();
			});
			return {
				stop: () => processing.stop(),
				/** Run a write on the leader with its own event buses, then collect what it sent. */
				async onLeader(write: () => void) {
					setDurableWorkEventBus(leader.bus);
					setChangelogEventBus(leader.bus);
					try {
						write();
						await turnOfEventLoop(3);
					} finally {
						setDurableWorkEventBus(null);
						setChangelogEventBus(null);
					}
					return sent.splice(0).flatMap((frame) => {
						const decoded = decodeFrame(frame, KEY);
						if (!decoded.ok) return [];
						const { type, payload } = decoded.value;
						if (type === WsMessageType.SPOOL_TRANSFER) {
							return [
								{ type: "spool", land: () => hubTransport.handleSpoolTransfer(LEADER, payload) },
							];
						}
						if (type === WsMessageType.CHANGELOG_PUSH) {
							return [
								{
									type: "changelog",
									land: () => hubTransport.handleChangelogPush(LEADER, payload),
								},
							];
						}
						return [];
					});
				},
			};
		}

		async function turnOfEventLoop(times = 20): Promise<void> {
			for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		}

		const touchThread = (leader: Host) => () =>
			updateRow(leader.db, "threads", THREAD, { title: "t" }, LEADER);

		for (const gap of ["back to back", "apart"] as const) {
			it(`starts one turn promptly with the message, frames ${gap}`, async () => {
				const { leader, hub } = cluster({});
				const link = connect(leader, hub);
				const frames = await link.onLeader(() => leader.deliver(["e1"]));
				expect(frames[0]?.type).toBe("spool");
				expect(frames.slice(1).some((frame) => frame.type === "changelog")).toBe(true);
				for (const frame of frames) {
					frame.land();
					if (gap === "apart") await turnOfEventLoop();
				}
				await turnOfEventLoop();
				expect({ turns: hub.turns, sawMessage: hub.sawMessage }).toEqual({
					turns: ["intake"],
					sawMessage: [true],
				});
				await hub.recover();
				await hub.settle();
				expect(hub.turns).toEqual(["intake"]);
				// A normal delivery leaves no dead letter behind.
				expect(rows(hub, "intake")).toMatchObject([{ claim_state: "consumed", last_error: null }]);
			});
		}

		for (const last of ["thread", "message"] as const) {
			it(`starts the turn only once both rows are here, ${last} last`, async () => {
				const { leader, hub } = cluster({});
				hub.db.run("DELETE FROM threads");
				const link = connect(leader, hub);
				const message = await link.onLeader(() => leader.deliver(["e1"]));
				const thread = await link.onLeader(touchThread(leader));
				const [spool, ...rest] = message;
				spool?.land();
				await turnOfEventLoop();
				for (const frame of last === "thread" ? rest : thread) frame.land();
				await turnOfEventLoop();
				expect(hub.turns).toEqual([]);
				for (const frame of last === "thread" ? thread : rest) frame.land();
				await turnOfEventLoop();
				expect({ turns: hub.turns, sawMessage: hub.sawMessage }).toEqual({
					turns: ["intake"],
					sawMessage: [true],
				});
			});
		}

		it("starts no turn when the message arrives past the age limit", async () => {
			const { leader, hub } = cluster({});
			const link = connect(leader, hub);
			const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e1"]));
			spool?.land();
			await turnOfEventLoop();
			expect(rows(hub, "intake")).toMatchObject([{ claim_state: "dead_letter", attempt_count: 0 }]);
			hub.advance(16 * MINUTE);
			for (const frame of rest) frame.land();
			await turnOfEventLoop();
			expect(hub.turns).toEqual([]);
			expect(storedMessages(hub)).toEqual({ n: 1 });
		});

		it("reads the queue only for the row that was missing", async () => {
			const { leader, hub } = cluster({});
			const link = connect(leader, hub);
			const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e1"]));
			const other = await link.onLeader(() => {
				const [row] = leader.db.query("SELECT * FROM messages").all() as Record<string, unknown>[];
				for (const id of ["other-1", "other-2"]) {
					insertRow(leader.db, "messages", { ...row, id }, LEADER);
				}
			});
			spool?.land();
			await turnOfEventLoop();
			const wakes: string[][] = [];
			const processor = hub.processor as unknown as { wakeParkedIntake(ids: string[]): void };
			const wake = processor.wakeParkedIntake.bind(hub.processor);
			processor.wakeParkedIntake = (ids) => {
				wakes.push(ids);
				wake(ids);
			};
			for (const frame of other) frame.land();
			await turnOfEventLoop();
			expect(wakes).toEqual([]);
			for (const frame of rest) frame.land();
			await turnOfEventLoop();
			expect(wakes).toHaveLength(1);
			expect(hub.turns).toEqual(["intake"]);
		});

		describe("delays, failed writes and races (#1005)", () => {
			const ids = (hub: Host) =>
				hub.db
					.query(
						"SELECT idempotency_key AS key, claim_state, attempt_count FROM durable_work WHERE kind = 'intake' ORDER BY idempotency_key",
					)
					.all() as Array<{ key: string; claim_state: string; attempt_count: number }>;
			const refuseUpdate = (hub: Host, condition: string) =>
				hub.db.run(`CREATE TRIGGER refuse_update BEFORE UPDATE ON durable_work
					WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'refused'); END`);
			const messageIdOf = (host: Host, event: string) =>
				(
					host.db.query("SELECT id FROM messages WHERE content LIKE ?").get(`%${event}%`) as {
						id: string;
					}
				).id;
			/** The events whose turns started, in order. */
			const watchTurns = (leader: Host, hub: Host, onTurn?: () => void) => {
				const started: string[] = [];
				const processor = hub.processor as unknown as {
					startIntakeTurn(payload: { message_id: string }): void;
				};
				const start = processor.startIntakeTurn.bind(hub.processor);
				processor.startIntakeTurn = (payload) => {
					const row = leader.db
						.query("SELECT content FROM messages WHERE id = ?")
						.get(payload.message_id) as { content: string };
					started.push(/e\d/.exec(row.content)?.[0] ?? "?");
					start(payload);
					onTurn?.();
				};
				return started;
			};
			const state = (claim_state: string, attempt_count: number) => ({
				claim_state,
				attempt_count,
			});

			it("claims other messages in order while one failed row waits", async () => {
				const { leader, hub } = cluster({});
				leader.deliver(["e1", "e2", "e3"]);
				carry(leader, hub);
				for (const n of [1, 2, 3]) {
					hub.db.run(
						"UPDATE durable_work SET created_at = ? WHERE kind = 'intake' AND idempotency_key LIKE ?",
						[new Date(Date.now() - MINUTE + n).toISOString(), `%e${n}`],
					);
				}
				const started = watchTurns(leader, hub);
				refuse(
					hub,
					`NEW.kind = 'dispatch_message' AND NEW.payload LIKE '%${messageIdOf(hub, "e1")}%'`,
				);
				await hub.settle();
				await hub.settle();
				expect(started).toEqual(["e2", "e3"]);
				expect(ids(hub)[0]).toMatchObject(state("pending", 1));
				hub.advance(RETRY_MS - 5_000);
				await hub.settle();
				expect(ids(hub)[0]).toMatchObject(state("pending", 1));
				for (let attempt = 0; attempt < 4; attempt++) {
					hub.advance(RETRY_MS);
					await hub.settle();
				}
				expect(ids(hub)[0]).toMatchObject(state("dead_letter", 3));
				expect(started).toEqual(["e2", "e3"]);
			});

			it("wakes a parked row at once while another row waits out its delay", async () => {
				const { leader, hub } = cluster({});
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				refuse(hub, "NEW.kind = 'dispatch_message'");
				for (const frame of await link.onLeader(() => leader.deliver(["e1"]))) frame.land();
				await turnOfEventLoop();
				expect(ids(hub)).toMatchObject([state("pending", 1)]);
				hub.db.run("DROP TRIGGER refuse");
				const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e2"]));
				spool?.land();
				await turnOfEventLoop();
				for (const frame of rest) frame.land();
				await turnOfEventLoop();
				expect(started).toEqual(["e2"]);
				hub.advance(RETRY_MS);
				await hub.settle();
				expect(started).toEqual(["e2", "e1"]);
			});

			it("parks the row on a later pass when the park write fails", async () => {
				const { leader, hub } = cluster({});
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				refuseUpdate(hub, `NEW.last_error = '${INTAKE_AWAITING_SYNC_LAST_ERROR}'`);
				const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e1"]));
				spool?.land();
				await turnOfEventLoop();
				hub.db.run("DROP TRIGGER refuse_update");
				await hub.settle();
				expect(ids(hub)).toMatchObject([state("dead_letter", 0)]);
				for (const frame of rest) frame.land();
				await turnOfEventLoop();
				expect(started).toEqual(["e1"]);
			});

			it("runs the message when it lands between a failed park write and its retry", async () => {
				const { leader, hub } = cluster({});
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				refuseUpdate(hub, `NEW.last_error = '${INTAKE_AWAITING_SYNC_LAST_ERROR}'`);
				for (const frame of await link.onLeader(() => leader.deliver(["e1"]))) {
					frame.land();
					await turnOfEventLoop();
				}
				hub.db.run("DROP TRIGGER refuse_update");
				await hub.settle();
				await turnOfEventLoop();
				expect(started).toEqual(["e1"]);
			});

			it("retries the release of a failed row when that write fails too", async () => {
				const { leader, hub } = cluster({});
				leader.deliver(["e1"]);
				carry(leader, hub);
				refuse(hub, "NEW.kind = 'dispatch_message'");
				refuseUpdate(hub, "OLD.claim_state = 'processing' AND NEW.claim_state = 'pending'");
				await hub.settle().catch(() => {});
				expect(ids(hub)).toMatchObject([state("processing", 1)]);
				hub.db.run("DROP TRIGGER refuse");
				hub.db.run("DROP TRIGGER refuse_update");
				await hub.settle();
				expect(ids(hub)).toMatchObject([state("pending", 1)]);
				hub.advance(RETRY_MS);
				await hub.settle();
				expect(hub.turns).toEqual(["intake"]);
			});

			it("keeps the prompt wake of a newer row that waits for the same thread", async () => {
				const { leader, hub } = cluster({});
				hub.db.run("DELETE FROM threads");
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				for (const event of ["e1", "e2"]) {
					for (const frame of await link.onLeader(() => leader.deliver([event]))) frame.land();
					await turnOfEventLoop();
					if (event === "e1") hub.advance(10 * MINUTE);
				}
				hub.db.run("UPDATE messages SET created_at = ? WHERE id = ?", [
					new Date(Date.now() + 10 * MINUTE).toISOString(),
					messageIdOf(hub, "e2"),
				]);
				hub.advance(6 * MINUTE);
				(hub.processor as unknown as { forgetOldParkedIntake(): void }).forgetOldParkedIntake();
				for (const frame of await link.onLeader(touchThread(leader))) frame.land();
				await turnOfEventLoop();
				expect(started).toEqual(["e2"]);
			});

			it("wakes every row that waits for one thread", async () => {
				const { leader, hub } = cluster({});
				hub.db.run("DELETE FROM threads");
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				for (const event of ["e1", "e2", "e3"]) {
					for (const frame of await link.onLeader(() => leader.deliver([event]))) frame.land();
					await turnOfEventLoop();
				}
				expect(started).toEqual([]);
				for (const frame of await link.onLeader(touchThread(leader))) frame.land();
				await turnOfEventLoop();
				expect([...started].sort()).toEqual(["e1", "e2", "e3"]);
			});

			for (const first of ["the 60 s pass", "the wake"] as const) {
				it(`starts one turn when a wake races the 60 s pass, ${first} first`, async () => {
					const { leader, hub } = cluster({});
					const link = connect(leader, hub);
					const started = watchTurns(leader, hub);
					const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e1"]));
					spool?.land();
					await turnOfEventLoop();
					for (const frame of rest) frame.land();
					if (first === "the wake") await Promise.resolve();
					await hub.recover();
					await turnOfEventLoop();
					await hub.settle();
					expect(started).toEqual(["e1"]);
				});
			}

			it("leaves a parked row parked when it stops before the wake", async () => {
				const { leader, hub } = cluster({});
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub);
				const [spool, ...rest] = await link.onLeader(() => leader.deliver(["e1"]));
				spool?.land();
				await turnOfEventLoop();
				for (const frame of rest) frame.land();
				link.stop();
				await turnOfEventLoop();
				expect(started).toEqual([]);
				expect(ids(hub)).toMatchObject([state("dead_letter", 0)]);
				await hub.recover();
				expect(started).toEqual(["e1"]);
			});

			it("claims no further woken row once it stops", async () => {
				const { leader, hub } = cluster({});
				hub.db.run("DELETE FROM threads");
				const link = connect(leader, hub);
				const started = watchTurns(leader, hub, () => link.stop());
				for (const event of ["e1", "e2"]) {
					for (const frame of await link.onLeader(() => leader.deliver([event]))) frame.land();
					await turnOfEventLoop();
				}
				for (const frame of await link.onLeader(touchThread(leader))) frame.land();
				await turnOfEventLoop();
				expect(started).toHaveLength(1);
				expect(ids(hub).filter((row) => row.claim_state === "pending")).toHaveLength(1);
			});
		});
	});
});

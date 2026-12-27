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
	insertDurableWork,
	insertRow,
	ThreadExecutor,
	TRANSFER_EXHAUSTED_LAST_ERROR,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import {
	createConnectorHandle,
	PlatformMcpRegistry,
	registerConnectorEventDelivery,
} from "@bound/platforms";
import { TypedEventEmitter } from "@bound/shared";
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
	turns: string[];
	deliver: (ids: string[]) => void;
	/** Let the scheduler and the relay lane finish everything they can start. */
	settle: () => Promise<void>;
	recover: (now?: Date) => Promise<void>;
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
			user_id: "u",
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
			return { messagesCreated: 1, toolCallsMade: 0, filesChanged: 0 };
		},
	});
	const scheduler = new Scheduler(ctx, loop("scheduled") as never, { leaseVerifySettleMs: 0 });
	// Ticks are driven by settle(); the timer itself never fires in a test.
	scheduler.start(60 * MINUTE);
	registerConnectorEventDelivery(eventBus, scheduler);
	const executor = new ThreadExecutor(db, logger);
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
		turns,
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
	const storedMessages = (host: Host) =>
		host.db.query("SELECT COUNT(*) AS n FROM messages WHERE deleted = 0").get();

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

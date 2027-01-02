import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	insertRow,
	probeOrVoidExternalWake,
	readExternalWakeTurn,
} from "@bound/core";
import { ModelRouter } from "@bound/llm";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";

// #1085 R-ET178 to R-ET181, R-ET191, R-ET192: the route host's handler of external_wake_probe.

const SITE = "route-host";
const STARTER = "starter";
const PEER = "peer";
const T0 = "2027-01-01T00:00:00.000Z";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const site of [STARTER, PEER])
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.398', 'x', 0, 1)",
			[site, site],
		);
});
afterEach(() => db.close());

function task(mark: string | null = JSON.stringify({ wakeId: "w1", routeSiteId: SITE })): void {
	insertRow(
		db,
		"tasks",
		{
			id: "task-1",
			type: "deferred",
			status: "running",
			trigger_spec: "in:1m",
			created_at: T0,
			modified_at: T0,
			deleted: 0,
			claimed_by: STARTER,
			lease_id: "L",
			external_wake: mark,
		} as never,
		SITE,
	);
}

function processor(evictable?: boolean): RelayProcessor {
	const p = new RelayProcessor(
		db,
		SITE,
		new Map<string, MCPClient>(),
		new ModelRouter(new Map(), "m"),
		logger,
		new TypedEventEmitter(),
	);
	if (evictable !== undefined) p.setExternalWakeEvictionRule(() => evictable);
	return p;
}

async function ask(
	p: RelayProcessor,
	source = STARTER,
	payload = { wake_id: "w1", task_id: "task-1" },
) {
	const id = randomUUID();
	const entry = {
		id,
		source_site_id: source,
		kind: "external_wake_probe",
		ref_id: null,
		idempotency_key: id,
		stream_id: null,
		payload: JSON.stringify(payload),
		expires_at: new Date(Date.now() + 15_000).toISOString(),
		received_at: new Date().toISOString(),
		processed: 0,
		trace_context: null,
	};
	await (
		p as unknown as { handleExternalWakeProbe: (e: unknown) => Promise<null> }
	).handleExternalWakeProbe(entry);
	const row = db
		.query("SELECT payload FROM durable_work WHERE ref_id = ? AND kind = 'result'")
		.get(id) as { payload: string } | null;
	return JSON.parse(JSON.parse(row?.payload ?? "{}").stdout ?? "{}");
}

function link(state: string, outcome: string | null = null): void {
	db.run(
		"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, outcome, claimed_at, task_id) VALUES ('w1', 'th', ?, ?, 't-1', ?, ?, 'task-1')",
		[STARTER, state, outcome, T0],
	);
}
describe("external_wake_probe on the route host", () => {
	it("is registered on the control lane", () => {
		const handlers = (processor() as unknown as { handlerMap: Record<string, unknown> }).handlerMap;
		expect(typeof handlers.external_wake_probe).toBe("function");
	});

	it("voids an unseen wake for the starting host and refuses its later copy (R-ET180, R-ET192)", async () => {
		task();
		expect(await ask(processor())).toEqual({ status: "voided" });
		expect(readExternalWakeTurn(db, "w1")).toMatchObject({ state: "voided", task_id: "task-1" });
		expect(await ask(processor())).toEqual({ status: "voided" });
	});

	it("leaves a claimed or open wake running (R-ET191)", async () => {
		task();
		link("open");
		const before = readExternalWakeTurn(db, "w1");
		expect(await ask(processor())).toEqual({ status: "running" });
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
	});

	it("answers an ended turn with its ID, status and final message (R-ET181)", async () => {
		task();
		link(
			"finished",
			JSON.stringify({
				kind: "result",
				body: { wake_id: "w1", turn_id: "t-1", status: "completed", final_message_id: "m-1" },
			}),
		);
		expect(await ask(processor())).toEqual({
			status: "ended",
			turn_id: "t-1",
			turn_status: "completed",
			final_message_id: "m-1",
		});
	});

	it("declines a peer unless its own task copy names the wake and the eviction rule permits (R-ET179)", async () => {
		task();
		expect(await ask(processor(), PEER)).toEqual({ status: "declined" });
		expect(await ask(processor(false), PEER)).toEqual({ status: "declined" });
		expect(readExternalWakeTurn(db, "w1")).toBeNull();
		expect(await ask(processor(true), PEER)).toEqual({ status: "voided" });
	});

	it("declines when the task record names another wake or no task is here", async () => {
		task(JSON.stringify({ wakeId: "w-other", routeSiteId: SITE }));
		expect(await ask(processor(true), PEER)).toEqual({ status: "declined" });
		expect(await ask(processor(true), PEER, { wake_id: "w1", task_id: "missing" })).toEqual({
			status: "declined",
		});
		expect(readExternalWakeTurn(db, "w1")).toBeNull();
	});

	it("declines the lease holder when its task record names another wake (R-ET179)", async () => {
		task(JSON.stringify({ wakeId: "w-other", routeSiteId: SITE }));
		expect(await ask(processor())).toEqual({ status: "declined" });
		expect(readExternalWakeTurn(db, "w1")).toBeNull();
		expect(readExternalWakeTurn(db, "w-other")).toBeNull();
	});

	it("trusts the link's source_site over the task's lease holder", async () => {
		task();
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id) VALUES ('w1', 'th', ?, 'claimed', ?, 'task-1')",
			[PEER, T0],
		);
		const before = readExternalWakeTurn(db, "w1");
		expect(await ask(processor(), STARTER)).toEqual({ status: "declined" });
		expect(await ask(processor(), PEER)).toEqual({ status: "running" });
		expect(readExternalWakeTurn(db, "w1")).toEqual(before);
	});

	it("a voided wake that arrives later is refused from its link, no turn started", async () => {
		probeOrVoidExternalWake(db, { wakeId: "w-late", taskId: "task-1", now: T0 });
		const p = processor();
		const entry = {
			id: "w-late",
			source_site_id: STARTER,
			kind: "notify_wakeup",
			ref_id: null,
			idempotency_key: "w-late",
			stream_id: null,
			payload: JSON.stringify({ thread_id: "th", model: "m", task_id: "task-1" }),
			expires_at: null,
			received_at: new Date().toISOString(),
			processed: 0,
			trace_context: null,
		};
		await (p as unknown as { handleNotifyWakeup: (e: unknown) => Promise<null> })
			.handleNotifyWakeup(entry)
			.catch(() => null);
		expect(readExternalWakeTurn(db, "w-late")?.state).toBe("voided");
		const reply = db
			.query("SELECT payload FROM durable_work WHERE ref_id = 'w-late' AND kind = 'error'")
			.get() as { payload: string } | null;
		expect(JSON.parse(reply?.payload ?? "{}")).toMatchObject({
			code: "external_wake_refused",
			reason: "voided",
		});
	});
});

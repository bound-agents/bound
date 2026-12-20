import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, insertRow } from "@bound/core";
import { type EventMap, type Task, TypedEventEmitter } from "@bound/shared";
import {
	applyAdvisory,
	approveAdvisory,
	createAdvisory,
	deferAdvisory,
	dismissAdvisory,
	pruneResolvedAdvisories,
	softDeleteAdvisory,
} from "../advisories";
import { deliverAdvisoryEvent, registerAdvisoryEventDelivery } from "../advisory-events";
import { buildEventWakeupContent } from "../event-payload";
import { reportFriction } from "../friction";

const SITE = "site-home";

function seedAdvisory(db: Database, bus: TypedEventEmitter, title = "deploy prod"): string {
	return createAdvisory(
		db,
		{
			type: "general",
			status: "proposed",
			title,
			detail: "stage and ship",
			action: "deploy",
			impact: null,
			evidence: null,
		},
		SITE,
		null,
		bus,
	);
}

function seedEventTask(db: Database, triggerSpec: string, overrides: Partial<Task> = {}): string {
	const id = randomUUID();
	const now = new Date().toISOString();
	insertRow(
		db,
		"tasks",
		{
			id,
			type: "event",
			status: "pending",
			trigger_spec: triggerSpec,
			payload: "continue the deploy",
			thread_id: randomUUID(),
			origin_thread_id: null,
			claimed_by: null,
			claimed_at: null,
			lease_id: null,
			next_run_at: null,
			last_run_at: null,
			run_count: 0,
			max_runs: null,
			requires: null,
			model_hint: null,
			no_history: 0,
			inject_mode: "results",
			depends_on: null,
			require_success: 0,
			alert_threshold: 3,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			system_prompt_addition: null,
			heartbeat_at: null,
			result: null,
			error: null,
			created_at: now,
			created_by: SITE,
			modified_at: now,
			deleted: 0,
			...overrides,
		} as Task,
		SITE,
	);
	return id;
}

function taskRow(db: Database, id: string): Task {
	return db.query("SELECT * FROM tasks WHERE id = ?").get(id) as Task;
}

function intakeRows(
	db: Database,
): Array<{ ref_id: string; payload: string; target_site_id: string }> {
	return db
		.query(
			"SELECT ref_id, payload, target_site_id FROM durable_work WHERE kind = 'advisory_event' ORDER BY created_at",
		)
		.all() as Array<{ ref_id: string; payload: string; target_site_id: string }>;
}

describe("advisory transition events (#343)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let wakeups: EventMap["connector:event"][];
	let changes: EventMap["advisory:changed"][];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		bus = new TypedEventEmitter();
		wakeups = [];
		changes = [];
		bus.on("connector:event", (e) => wakeups.push(e));
		bus.on("advisory:changed", (e) => changes.push(e));
		registerAdvisoryEventDelivery(bus, db, SITE);
	});

	afterEach(() => {
		db.close();
	});

	it("approve wakes approved and resolved waiters with the note in the wakeup", () => {
		const id = seedAdvisory(db, bus);
		const approvedTask = seedEventTask(db, `advisory:approved:${id}`);
		const resolvedTask = seedEventTask(db, `advisory:resolved:${id}`);

		const result = approveAdvisory(db, id, { note: "go ahead", by: "op-1" }, SITE, bus);
		expect(result.ok).toBe(true);

		expect(wakeups.map((w) => [w.trigger_key, w.task_id]).sort()).toEqual(
			[
				[`advisory:approved:${id}`, approvedTask],
				[`advisory:resolved:${id}`, resolvedTask],
			].sort(),
		);
		const rows = intakeRows(db);
		expect(rows).toHaveLength(2);
		expect(rows.every((r) => r.target_site_id === SITE)).toBe(true);

		const wakeup = buildEventWakeupContent(db, taskRow(db, approvedTask), SITE, {
			budgetTokens: Number.POSITIVE_INFINITY,
		});
		expect(wakeup.durableClaims).toHaveLength(1);
		expect(wakeup.content).toContain('kind="advisory_event"');
		expect(wakeup.content).toContain('status="approved"');
		expect(wakeup.content).toContain('resolved-by="op-1"');
		expect(wakeup.content).toContain("Title: deploy prod");
		expect(wakeup.content).toContain("Note: go ahead");
	});

	it("dismiss wakes resolved waiters and not approved waiters", () => {
		const id = seedAdvisory(db, bus);
		seedEventTask(db, `advisory:approved:${id}`);
		const resolvedTask = seedEventTask(db, `advisory:resolved:${id}`);

		dismissAdvisory(db, id, { note: "not needed", by: "op-1" }, SITE, bus);

		expect(wakeups).toEqual([
			{
				trigger_key: `advisory:resolved:${id}`,
				task_id: resolvedTask,
				handle_id: "",
				batch_size: 1,
			},
		]);
	});

	it("creation fires advisory:created:<type>", () => {
		const taskId = seedEventTask(db, "advisory:created:general");
		seedAdvisory(db, bus);
		expect(wakeups.map((w) => w.task_id)).toEqual([taskId]);
		expect(changes[0]?.transition).toBe("created");
	});

	it("a replayed change does not write or wake twice", () => {
		const id = seedAdvisory(db, bus);
		seedEventTask(db, `advisory:approved:${id}`);
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		const event = changes.at(-1);
		expect(event?.status).toBe("approved");
		if (!event) throw new Error("no event");
		expect(deliverAdvisoryEvent(db, bus, SITE, event)).toBe(0);
		expect(wakeups).toHaveLength(1);
		expect(intakeRows(db)).toHaveLength(1);
	});

	it("defer then apply deliver distinct wakeups to the resolved waiter", () => {
		const id = seedAdvisory(db, bus);
		seedEventTask(db, `advisory:resolved:${id}`);
		deferAdvisory(db, id, "2030-01-01T00:00:00.000Z", { note: "later", by: "op" }, SITE, bus);
		approveAdvisory(db, id, { note: "now", by: "op" }, SITE, bus);
		applyAdvisory(db, id, { note: "done", by: "op" }, SITE, bus);
		expect(wakeups).toHaveLength(3);
	});

	it("soft-delete of a non-terminal advisory delivers the terminal deleted wakeup", () => {
		const id = seedAdvisory(db, bus);
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		const taskId = seedEventTask(db, `advisory:resolved:${id}`);

		expect(softDeleteAdvisory(db, id, SITE, bus)).toBe(true);

		expect(wakeups.map((w) => w.task_id)).toEqual([taskId]);
		const payload = JSON.parse(intakeRows(db)[0].payload) as { status: string; transition: string };
		expect(payload).toMatchObject({ status: "deleted", transition: "deleted" });
		expect(softDeleteAdvisory(db, id, SITE, bus)).toBe(false);
	});

	it("deleting an already-terminal advisory emits nothing", () => {
		const id = seedAdvisory(db, bus);
		dismissAdvisory(db, id, { note: "no", by: "op" }, SITE, bus);
		seedEventTask(db, `advisory:resolved:${id}`);
		changes = [];

		softDeleteAdvisory(db, id, SITE, bus);
		db.run("UPDATE advisories SET resolved_at = '2000-01-01T00:00:00.000Z'");
		const other = seedAdvisory(db, bus, "old");
		dismissAdvisory(db, other, { note: "no", by: "op" }, SITE, bus);
		db.run("UPDATE advisories SET resolved_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [other]);
		changes = [];
		wakeups = [];
		pruneResolvedAdvisories(db, SITE);

		expect(changes).toEqual([]);
		expect(wakeups).toEqual([]);
	});

	it("assigns and persists a thread for a task that has none yet", () => {
		const id = seedAdvisory(db, bus);
		const taskId = seedEventTask(db, `advisory:approved:${id}`, { thread_id: null });
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		const threadId = taskRow(db, taskId).thread_id;
		expect(threadId).toBeTruthy();
		expect(intakeRows(db)[0].ref_id).toBe(threadId as string);
	});

	it("delivers to claimed and running tasks so a mid-run arrival re-arms", () => {
		const id = seedAdvisory(db, bus);
		seedEventTask(db, `advisory:approved:${id}`, { status: "running" });
		seedEventTask(db, `advisory:approved:${id}`, { status: "claimed" });
		seedEventTask(db, `advisory:approved:${id}`, { status: "cancelled" });
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		expect(intakeRows(db)).toHaveLength(2);
	});

	it("matches legacy JSON trigger specs", () => {
		const id = seedAdvisory(db, bus);
		const taskId = seedEventTask(
			db,
			JSON.stringify({ type: "event", event: `advisory:approved:${id}` }),
		);
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		expect(wakeups.map((w) => w.task_id)).toEqual([taskId]);
	});

	it("delivers only on the task's home host", () => {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, deleted) VALUES ('site-peer', 'peer', ?, 0)",
			[now],
		);
		const id = seedAdvisory(db, bus);
		seedEventTask(db, `advisory:approved:${id}`, { created_by: "site-peer" });
		const systemTask = seedEventTask(db, `advisory:approved:${id}`, { created_by: "system" });
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE, bus);
		expect(wakeups.map((w) => w.task_id)).toEqual([systemTask]);
	});

	it("helpers without an event bus emit nothing", () => {
		const id = createAdvisory(
			db,
			{
				type: "general",
				status: "proposed",
				title: "quiet",
				detail: "d",
				action: null,
				impact: null,
				evidence: null,
			},
			SITE,
		);
		seedEventTask(db, `advisory:approved:${id}`);
		approveAdvisory(db, id, { note: "ok", by: "op" }, SITE);
		expect(changes).toEqual([]);
		expect(wakeups).toEqual([]);
	});

	it("a friction recurrence after applied re-wakes advisory:created:friction once per cycle (#348)", async () => {
		seedEventTask(db, "advisory:created:friction");
		const message = "relay stream stalled at seq 4";

		// First sighting files the untriaged friction advisory and wakes the triager.
		expect(reportFriction(db, { source: "probe", message, siteId: SITE, eventBus: bus })).toBe(
			"created",
		);
		expect(wakeups.map((w) => w.trigger_key)).toEqual(["advisory:created:friction"]);
		const id = (
			db.query("SELECT id FROM advisories WHERE type = 'friction'").get() as { id: string }
		).id;
		expect(applyAdvisory(db, id, { note: "patched", by: "op" }, SITE, bus).ok).toBe(true);
		wakeups = [];

		// A recurrence after applied reopens to proposed and wakes the triager again.
		await new Promise((r) => setTimeout(r, 5));
		expect(reportFriction(db, { source: "probe", message, siteId: SITE, eventBus: bus })).toBe(
			"reopened",
		);
		expect(wakeups.map((w) => w.trigger_key)).toEqual(["advisory:created:friction"]);
		expect(intakeRows(db)).toHaveLength(2); // original creation + this reopen

		// A re-report while still proposed writes nothing and does not re-wake.
		wakeups = [];
		expect(reportFriction(db, { source: "probe", message, siteId: SITE, eventBus: bus })).toBe(
			"unchanged",
		);
		expect(wakeups).toEqual([]);

		// A second genuine cycle (apply then recur) wakes the triager a third time.
		expect(applyAdvisory(db, id, { note: "patched again", by: "op" }, SITE, bus).ok).toBe(true);
		wakeups = [];
		await new Promise((r) => setTimeout(r, 5));
		expect(reportFriction(db, { source: "probe", message, siteId: SITE, eventBus: bus })).toBe(
			"reopened",
		);
		expect(wakeups.map((w) => w.trigger_key)).toEqual(["advisory:created:friction"]);
		expect(intakeRows(db)).toHaveLength(3);
	});

	it("a reopen created event delivers idempotently per modified_at stamp (#348)", () => {
		const triager = seedEventTask(db, "advisory:created:friction");
		const id = createAdvisory(
			db,
			{
				type: "friction",
				status: "proposed",
				title: "friction: boom",
				detail: "boom",
				action: "",
				impact: null,
				evidence: null,
			},
			SITE,
			null,
			bus,
		);
		wakeups = [];
		// The reopen created event the sync transport emits is stamped with the reopen
		// modified_at, not the original proposed_at, so its idempotency key is distinct.
		const reopen = {
			id,
			type: "friction" as const,
			title: "friction: boom",
			status: "proposed" as const,
			transition: "created" as const,
			resolved_by: null,
			resolution_note: "recurred",
			stamp: "2030-02-02T00:00:00.000Z",
		};
		expect(deliverAdvisoryEvent(db, bus, SITE, reopen)).toBe(1);
		expect(deliverAdvisoryEvent(db, bus, SITE, reopen)).toBe(0); // replay is idempotent
		expect(wakeups.map((w) => [w.trigger_key, w.task_id])).toEqual([
			["advisory:created:friction", triager],
		]);
		// A later cycle carries a newer stamp and wakes again.
		expect(
			deliverAdvisoryEvent(db, bus, SITE, { ...reopen, stamp: "2030-03-03T00:00:00.000Z" }),
		).toBe(1);
		expect(wakeups).toHaveLength(2);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, findAdvisoryById, insertRow, listAdvisoriesByType } from "@bound/core";
import { type EventMap, getBuildInfo, type Task, TypedEventEmitter } from "@bound/shared";
import { applyAdvisory, approveAdvisory, deferAdvisory, dismissAdvisory } from "../advisories";
import { registerAdvisoryEventDelivery } from "../advisory-events";
import { frictionTitle, normalizeFrictionSignature, reportFriction } from "../friction";

const SITE = "site-home";

function seedEventTask(db: Database, triggerSpec: string): string {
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
			payload: "triage friction",
			created_at: now,
			created_by: SITE,
			thread_id: randomUUID(),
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
			inject_mode: "status",
			depends_on: null,
			require_success: 0,
			alert_threshold: 1,
			consecutive_failures: 0,
			event_depth: 0,
			no_quiescence: 0,
			heartbeat_at: null,
			result: null,
			error: null,
			modified_at: now,
			deleted: 0,
		} as unknown as Task,
		SITE,
	);
	return id;
}

describe("normalizeFrictionSignature", () => {
	it("strips UUIDs, hex ids, numbers, and quoted spans", () => {
		const a = normalizeFrictionSignature(
			'Task 3f2b1c9e-1111-4222-8333-444455556666 failed: Model "bedrock-main" is no longer available after 3 retries (trace deadbeef01)',
		);
		const b = normalizeFrictionSignature(
			'Task 0a0b0c0d-aaaa-4bbb-8ccc-dddddddddddd failed: Model "other-model" is no longer available after 12 retries (trace 0123abcd99)',
		);
		expect(a).toBe(b);
		expect(a).toBe(
			'Task <id> failed: Model "…" is no longer available after <n> retries (trace <id>)',
		);
	});

	it("handles single quotes and backticks and collapses whitespace", () => {
		expect(normalizeFrictionSignature("no  route   for 'x'\n via `y`")).toBe(
			"no route for '…' via `…`",
		);
	});

	it("keeps plain words that happen to be hex letters", () => {
		expect(normalizeFrictionSignature("cafebabe facade decade")).toBe("cafebabe facade decade");
	});

	it("caps long signatures", () => {
		const out = normalizeFrictionSignature("word ".repeat(100));
		expect(out.length).toBeLessThanOrEqual(160);
		expect(out.endsWith("…")).toBe(true);
	});
});

describe("reportFriction", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let events: EventMap["advisory:changed"][];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		bus = new TypedEventEmitter();
		events = [];
		bus.on("advisory:changed", (e) => events.push(e));
	});

	afterEach(() => {
		db.close();
	});

	const report = (message: string) =>
		reportFriction(db, {
			source: "test_alert",
			message,
			siteId: SITE,
			threadId: "thread-1",
			eventBus: bus,
			impact: "not a blocker",
		});

	it("files one untriaged friction advisory for two occurrences of one signature", () => {
		expect(report("Model bedrock-main is no longer available (task 1234)")).toBe("created");
		expect(report("Model bedrock-main is no longer available (task 5678)")).toBe("unchanged");

		const rows = listAdvisoriesByType(db, "friction");
		expect(rows).toHaveLength(1);
		const row = rows[0];
		expect(row.title).toBe(frictionTitle("Model bedrock-main is no longer available (task 1)"));
		expect(row.status).toBe("proposed");
		expect(row.action).toBe("");
		expect(row.impact).toBe("not a blocker");
		expect(row.thread_id).toBe("thread-1");
		expect(row.detail).toBe("Model bedrock-main is no longer available (task 1234)");
		expect(JSON.parse(row.evidence ?? "{}")).toEqual({
			source: "test_alert",
			sample: "Model bedrock-main is no longer available (task 1234)",
		});
		expect(events.map((e) => e.transition)).toEqual(["created"]);
	});

	it("writes nothing for a repeat of an approved or deferred signature", () => {
		report("boom 1");
		const id = listAdvisoriesByType(db, "friction")[0].id;
		approveAdvisory(db, id, { note: "fix agreed", by: "agent" }, SITE);
		const before = findAdvisoryById(db, id)?.modified_at;
		expect(report("boom 2")).toBe("unchanged");
		expect(findAdvisoryById(db, id)?.modified_at).toBe(before);

		report("other 1");
		const id2 = listAdvisoriesByType(db, "friction").find((r) => r.status === "proposed")?.id ?? "";
		deferAdvisory(db, id2, "2099-01-01T00:00:00.000Z", { note: "transient", by: "agent" }, SITE);
		expect(report("other 2")).toBe("unchanged");
		expect(findAdvisoryById(db, id2)?.status).toBe("deferred");
	});

	it("reopens an applied signature with a build note", () => {
		report("flaky thing 1");
		const id = listAdvisoriesByType(db, "friction")[0].id;
		applyAdvisory(db, id, { note: "fixed in abc", by: "agent" }, SITE);
		events.length = 0;

		expect(report("flaky thing 2")).toBe("reopened");
		const row = findAdvisoryById(db, id);
		const build = getBuildInfo();
		expect(row?.status).toBe("proposed");
		expect(row?.resolved_at).toBeNull();
		expect(row?.resolved_by).toBeNull();
		expect(row?.resolution_note).toBe(`recurred on build ${build.version} (${build.commitHash})`);
		expect(listAdvisoriesByType(db, "friction")).toHaveLength(1);
		expect(events.map((e) => [e.transition, e.status])).toEqual([
			["status", "proposed"],
			["created", "proposed"],
		]);
		for (const e of events) expect(e.stamp).toBe(row?.modified_at ?? "");
	});

	it("leaves a dismissed signature dismissed", () => {
		report("expected noise 1");
		const id = listAdvisoriesByType(db, "friction")[0].id;
		dismissAdvisory(db, id, { note: "expected", by: "agent" }, SITE);
		expect(report("expected noise 2")).toBe("unchanged");
		expect(findAdvisoryById(db, id)?.status).toBe("dismissed");
		expect(listAdvisoriesByType(db, "friction")).toHaveLength(1);
	});

	it("never throws when the write fails", () => {
		const warnings: string[] = [];
		db.close();
		const outcome = reportFriction(db, {
			source: "test_alert",
			message: "anything",
			siteId: SITE,
			logger: { warn: (msg: string) => warnings.push(msg) },
		});
		expect(outcome).toBe("failed");
		expect(warnings).toHaveLength(1);
		db = new Database(":memory:");
	});

	describe("triage wakeups", () => {
		let wakeups: EventMap["connector:event"][];

		beforeEach(() => {
			registerAdvisoryEventDelivery(bus, db, SITE);
			wakeups = [];
			bus.on("connector:event", (e) => wakeups.push(e));
		});

		it("wakes an advisory:created:friction task once per new signature", () => {
			const taskId = seedEventTask(db, "advisory:created:friction");
			report("new defect 1");
			report("new defect 2");
			expect(wakeups).toEqual([
				{ trigger_key: "advisory:created:friction", task_id: taskId, handle_id: "", batch_size: 1 },
			]);
		});

		it("wakes the triager again when an applied signature recurs, on every recurrence", () => {
			seedEventTask(db, "advisory:created:friction");
			report("recurring 1");
			const id = listAdvisoriesByType(db, "friction")[0].id;
			for (let i = 0; i < 2; i++) {
				applyAdvisory(db, id, { note: `fixed ${i}`, by: "agent" }, SITE);
				// Distinct modified_at stamps across recurrences.
				Bun.sleepSync(2);
				expect(report(`recurring ${i + 2}`)).toBe("reopened");
			}
			const triage = wakeups.filter((w) => w.trigger_key === "advisory:created:friction");
			expect(triage).toHaveLength(3);
		});
	});
});

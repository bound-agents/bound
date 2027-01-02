import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase, insertRow, readExternalWakeTurn } from "@bound/core";
import { wireExternalWakeEviction } from "../external-wake-eviction-wiring";

// #1085 R-ET179: the route host's eviction rule is the scheduler's selector for one task;
// R-ET178: the scheduler's probe answers a same-host route in process.

const SITE = "site-a";

function setup() {
	const db = createDatabase(":memory:");
	applySchema(db);
	const appContext = {
		db,
		siteId: SITE,
		optionalConfig: {},
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	} as unknown as AppContext;
	const task = (id: string, heartbeatAgoMs: number) => {
		const now = Date.now();
		insertRow(
			db,
			"tasks",
			{
				id,
				type: "deferred",
				trigger_spec: "{}",
				status: "running",
				created_at: new Date(now).toISOString(),
				modified_at: new Date(now).toISOString(),
				claimed_by: "gone",
				claimed_at: new Date(now - heartbeatAgoMs).toISOString(),
				lease_id: randomUUID(),
				deleted: 0,
				heartbeat_at: new Date(now - heartbeatAgoMs).toISOString(),
			} as never,
			SITE,
		);
	};
	let rule: ((task: Record<string, unknown>) => boolean) | null = null;
	const probe = wireExternalWakeEviction(
		appContext,
		{ setExternalWakeEvictionRule: (r) => (rule = r) },
		undefined,
	);
	return { db, task, probe, rule: () => rule };
}

describe("wireExternalWakeEviction", () => {
	it("sets the relay's eviction rule to the single-task eviction selector", () => {
		const s = setup();
		s.task("stale", 30 * 60_000);
		s.task("fresh", 0);
		const rule = s.rule();
		expect(rule).not.toBeNull();
		expect(rule?.({ id: "stale" })).toBe(true);
		expect(rule?.({ id: "fresh" })).toBe(false);
		expect(rule?.({ id: "missing" })).toBe(false);
		expect(rule?.({})).toBe(false);
	});

	it("returns a probe that answers a same-host route in process", async () => {
		const s = setup();
		expect(await s.probe({ taskId: "t1", mark: { wakeId: "w1", routeSiteId: SITE } })).toEqual({
			kind: "evict",
			reason: "voided",
		});
		expect(readExternalWakeTurn(s.db, "w1")?.state).toBe("voided");
	});
});

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { ExternalWakeMessageSweep } from "../external-wake-answers";
import { queueExternalWake, readExternalWakeSend } from "../external-wake-sends";
import { createCoreTestDb } from "./test-database";

// The sweep judges a route host gone only while this host's own view is fresh: the
// hub's `hosts` row is fresh by the same staleness rule (PLATFORM_HOST_STALE_THRESHOLD_MS).
const SELF = "A";
const HUB = "hub-site";
const ROUTE = "route-host";
const STALE = 300_000;
const STEP = STALE / 3;
const T0 = Date.parse("2027-01-01T00:00:00.000Z");
const logger = { warn: () => {} };
let db: Database;

const iso = (ms: number) => new Date(ms).toISOString();
const host = (site: string, beatAt: number) =>
	db.run(
		"INSERT OR REPLACE INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[site, site, iso(beatAt)],
	);

beforeEach(() => {
	db = createCoreTestDb();
	// queueExternalWake checks the route host's version, so both rows exist first.
	host(HUB, T0);
	host(ROUTE, T0);
	db.run(
		"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('cluster_hub', ?, 'x', 0)",
		[HUB],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', 'A', 0, 'x', 'x', 'x', 0)",
	);
});

const queue = (route = ROUTE) => {
	expect(
		queueExternalWake(
			db,
			{
				id: "wake-1",
				target_site_id: route,
				kind: "notify_wakeup",
				payload: JSON.stringify({ thread_id: "t-1", route_id: `${route}:agy:m` }),
				idempotency_key: "notify:wake-1",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
			},
			{ thread_id: "t-1", turn_kind: "message", owner_id: null },
			{ hubSiteId: null, minVersion: "0.0.391" },
		),
	).toBe(true);
	db.run("DELETE FROM durable_work WHERE id = 'wake-1'");
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = 'wake-1'");
};

/** On-time passes every STEP from `from` to `to` inclusive; returns how many interrupted. */
const passes = (
	sweep: ExternalWakeMessageSweep,
	from: number,
	to: number,
	each?: (t: number) => void,
) => {
	let n = 0;
	for (let t = from; t <= to; t += STEP) {
		each?.(t);
		n += sweep.run(t);
	}
	return n;
};
const state = () => readExternalWakeSend(db, "wake-1")?.state;

describe("the message sweep never judges from a stale view of its own", () => {
	it("a host cut off from the hub for longer than the threshold judges no route host", () => {
		queue();
		host(HUB, T0);
		host(ROUTE, T0);
		// Nothing arrives: both rows age past the threshold on this host's clock.
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger, STALE);
		expect(passes(sweep, T0, T0 + 4 * STALE)).toBe(0);
		expect(state()).toBe("accepted");
	});

	it("after reconnecting, it watches a full period before judging; a route row that syncs in time keeps the turn", () => {
		queue();
		host(HUB, T0);
		host(ROUTE, T0);
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger, STALE);
		passes(sweep, T0, T0 + 3 * STALE);
		const back = T0 + 3 * STALE + STEP;
		// The hub's heartbeat arrives first; the route host's row is still the old one.
		host(HUB, back);
		expect(sweep.run(back)).toBe(0);
		expect(passes(sweep, back + STEP, back + STALE - STEP, (t) => host(HUB, t))).toBe(0);
		// The route host's row syncs before the period ends: it is live (and keeps beating).
		host(ROUTE, back + STALE - STEP);
		expect(
			passes(sweep, back + STALE, back + 3 * STALE, (t) => {
				host(HUB, t);
				host(ROUTE, t);
			}),
		).toBe(0);
		expect(state()).toBe("accepted");
	});

	it("a route host that is really gone is interrupted once the view has been fresh a full period", () => {
		queue();
		host(ROUTE, T0 - 2 * STALE);
		const sweep = new ExternalWakeMessageSweep(db, SELF, logger, STALE);
		expect(passes(sweep, T0, T0 + STALE - STEP, (t) => host(HUB, t))).toBe(0);
		expect(passes(sweep, T0 + STALE, T0 + STALE, (t) => host(HUB, t))).toBe(1);
		expect(state()).toBe("interrupted");
	});

	it("a starting host that is the hub judges from its own rows", () => {
		queue();
		host(HUB, T0 - 10 * STALE);
		host(ROUTE, T0 - 2 * STALE);
		const sweep = new ExternalWakeMessageSweep(db, HUB, logger, STALE);
		expect(passes(sweep, T0, T0 + STALE)).toBe(1);
	});

	it("a route host that is the hub: live while its row is fresh, never judged while it is stale", () => {
		queue(HUB);
		const live = new ExternalWakeMessageSweep(db, SELF, logger, STALE);
		expect(passes(live, T0, T0 + 3 * STALE, (t) => host(HUB, t))).toBe(0);
		expect(state()).toBe("accepted");
		const cut = new ExternalWakeMessageSweep(db, SELF, logger, STALE);
		expect(passes(cut, T0 + 4 * STALE, T0 + 8 * STALE)).toBe(0);
		expect(state()).toBe("accepted");
	});
});

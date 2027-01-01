import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { applySchema, ExternalWakeMessageSweep, readExternalWakeSend } from "../index";

// Review fix 3 (first half): a late pass restarts the watching period, so the
// on-time pass after it never judges the route host by rows not yet synced.
it("does not judge on the on-time pass that follows a late one", () => {
	const db = new Database(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-1', 't-1', 'message', NULL, 'accepted', 0, 'gone-host', 'x', 'x')",
	);
	const sweep = new ExternalWakeMessageSweep(db, "me", { warn: () => {} }, 300);
	for (const at of [0, 100, 200]) expect(sweep.run(at)).toBe(0);
	expect(sweep.run(1_000)).toBe(0); // late: the host slept
	expect(sweep.run(1_100)).toBe(0); // on time, but the period restarted at 1000
	expect(readExternalWakeSend(db, "w-1")?.state).toBe("accepted");
	expect(sweep.run(1_200)).toBe(0);
	expect(sweep.run(1_300)).toBe(1); // a full threshold watched since the late pass
});

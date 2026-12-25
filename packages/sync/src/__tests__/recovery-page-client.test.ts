import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	RECOVERY_PAGE_BUSY_BUDGET_MS,
	type RecoveryTransferStatus,
	startRecoveryPageClient,
} from "../recovery-page-client.js";
import type { RecoveryPageRequest } from "../recovery-page-wire.js";
import { MAX_VERIFICATION_MS } from "../recovery-state.js";

const hlc = "2026-01-01T00:00:00.000Z_0000_hub";
const gap = { first_missed_hlc: hlc, pruned_through_hlc: hlc };

test("busy retries cover a maximum proof with capped backoff and stop at the elapsed deadline", async () => {
	using db = new Database(":memory:");
	let now = 0;
	const requests: RecoveryPageRequest[] = [];
	const statuses: RecoveryTransferStatus[] = [];
	const timers = new Set<{ at: number; run: () => void }>();
	const client = startRecoveryPageClient({
		db,
		hub: "hub",
		gap,
		current: () => true,
		send: (request) => {
			requests.push(request);
			return true;
		},
		status: (status) => statuses.push(status),
		monotonicNow: () => now,
		schedule(run, delay) {
			const timer = { at: now + delay, run };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	});
	const backoffs: number[] = [];
	await Promise.resolve();
	while (client.isAwaiting()) {
		client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "busy" });
		expect(timers.size).toBe(1);
		const [timer] = timers;
		if (!timer) throw new Error("Expected a pending retry");
		timers.delete(timer);
		backoffs.push(timer.at - now);
		now = timer.at;
		if (now < RECOVERY_PAGE_BUSY_BUDGET_MS) expect(statuses).toEqual(["transferring"]);
		timer.run();
	}
	expect(backoffs.slice(0, 5)).toEqual([250, 500, 1000, 2000, 2000]);
	expect(Math.max(...backoffs)).toBe(2000);
	expect(requests.length).toBeGreaterThan(20);
	expect(requests.every((request) => request.sequence === 0)).toBe(true);
	expect(now).toBe(RECOVERY_PAGE_BUSY_BUDGET_MS);
	expect(now).toBeGreaterThan(MAX_VERIFICATION_MS);
	expect(statuses).toEqual(["transferring", "busy"]);
	expect(timers.size).toBe(0);
});

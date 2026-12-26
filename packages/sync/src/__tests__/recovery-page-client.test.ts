import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { type RecoveryTransferStatus, startRecoveryPageClient } from "../recovery-page-client.js";
import type { RecoveryPageRequest } from "../recovery-page-wire.js";
import { MAX_VERIFICATION_MS } from "../recovery-state.js";

const hlc = "2026-01-01T00:00:00.000Z_0000_hub";
const gap = { first_missed_hlc: hlc, pruned_through_hlc: hlc };

test("busy backoff stays capped until a terminal reply; that reply cancels retry", async () => {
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
	while (now < 3 * MAX_VERIFICATION_MS && client.isAwaiting()) {
		client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "busy" });
		expect(timers.size).toBe(1);
		const [timer] = timers;
		if (!timer) throw new Error("Expected a pending retry");
		timers.delete(timer);
		backoffs.push(timer.at - now);
		now = timer.at;
		timer.run();
	}
	expect(backoffs.slice(0, 5)).toEqual([250, 500, 1000, 2000, 2000]);
	expect(Math.max(...backoffs)).toBe(2000);
	expect(requests.length).toBeGreaterThan(20);
	expect(requests.every((request) => request.sequence === 0)).toBe(true);
	expect(now).toBeGreaterThanOrEqual(3 * MAX_VERIFICATION_MS);
	expect(statuses).toEqual(["transferring", "waiting"]);
	client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "stale-gap" });
	expect(statuses.at(-1)).toBe("stale-gap");
	expect(timers.size).toBe(0);
});

for (const status of [
	"stale-gap",
	"row-too-large",
	"invalid-row-image",
	"schema-mismatch",
	"read-failed",
	"not-admitted",
	"invalid-sequence",
	"page",
] as const) {
	test(`terminal ${status} is never a retry loop`, async () => {
		using db = new Database(":memory:");
		const timers = new Set<() => void>();
		const statuses: RecoveryTransferStatus[] = [];
		let sends = 0;
		const client = startRecoveryPageClient({
			db,
			hub: "hub",
			gap,
			current: () => true,
			send: () => {
				sends++;
				return true;
			},
			status: (value) => statuses.push(value),
			schedule(run) {
				timers.add(run);
				return () => {
					timers.delete(run);
				};
			},
		});
		await Promise.resolve();
		client.receive(
			status === "page"
				? { ...gap, kind: "recovery-page-reply", sequence: 0, status, page: {} as never }
				: { ...gap, kind: "recovery-page-reply", sequence: 0, status },
		);
		expect(statuses.at(-1)).toBe(status === "page" ? "apply-failed" : status);
		expect(timers.size).toBe(0);
		expect(client.isAwaiting()).toBe(false);
		expect(sends).toBe(1);
	});
}

for (const phase of ["request", "busy", "reply"] as const) {
	test(`invalidation in ${phase} phase cancels all timers`, async () => {
		using db = new Database(":memory:");
		let current = true;
		const timers = new Set<() => void>();
		let sends = 0;
		const client = startRecoveryPageClient({
			db,
			hub: "hub",
			gap,
			current: () => current,
			send: () => {
				sends++;
				return true;
			},
			status: () => {},
			schedule(run) {
				timers.add(run);
				return () => {
					timers.delete(run);
				};
			},
		});
		if (phase !== "request") await Promise.resolve();
		if (phase === "busy")
			client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "busy" });
		current = false;
		if (phase === "reply")
			client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "busy" });
		else client.stop();
		await Promise.resolve();
		expect(timers.size).toBe(0);
		expect(client.isAwaiting()).toBe(false);
		expect(sends).toBe(phase === "request" ? 0 : 1);
	});
}

test("transient send refusal shares capped busy backoff and preserves the sequence", async () => {
	using db = new Database(":memory:");
	const timers = new Set<{ run: () => void; delay: number }>();
	const statuses: RecoveryTransferStatus[] = [];
	const requests: RecoveryPageRequest[] = [];
	const client = startRecoveryPageClient({
		db,
		hub: "hub",
		gap,
		current: () => true,
		send: (request) => {
			requests.push(request);
			return requests.length > 5;
		},
		status: (status) => statuses.push(status),
		schedule(run, delay) {
			const timer = { run, delay };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	});
	await Promise.resolve();
	const delays: number[] = [];
	for (let i = 0; i < 5; i++) {
		expect(timers.size).toBe(1);
		const timer = [...timers][0]!;
		timers.delete(timer);
		delays.push(timer.delay);
		timer.run();
	}
	expect(delays).toEqual([250, 500, 1000, 2000, 2000]);
	expect(requests.every((request) => request.sequence === 0)).toBe(true);
	expect(client.isAwaiting()).toBe(true);
	client.receive({ ...gap, kind: "recovery-page-reply", sequence: 0, status: "busy" });
	expect([...timers][0]?.delay).toBe(2000);
	expect(statuses).toEqual(["transferring", "waiting"]);
	client.stop();
	expect(timers.size).toBe(0);
});

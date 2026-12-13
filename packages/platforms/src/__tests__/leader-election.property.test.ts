import { Database } from "bun:sqlite";
import { expect, it, spyOn } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import fc from "fast-check";
import { PlatformLeaderElection } from "../leader-election.js";

const threshold = 30_000;
const leaderKey = "platform_leader:feed";
const self = "self";
const rival = "rival";
function setupElection(db: Database) {
	applySchema(db);
	const now = new Date().toISOString();
	insertRow(db, "hosts", { site_id: rival, host_name: rival, modified_at: now }, self);
	const ownership = (seat: string, age = 0) => {
		updateRow(db, "cluster_config", leaderKey, { value: seat }, self);
		// Simulate a replicated host heartbeat, preserving its source timestamp.
		db.run("UPDATE hosts SET modified_at = ? WHERE site_id = ?", [
			new Date(Date.now() - age).toISOString(),
			rival,
		]);
	};
	return ownership;
}

function captureIntervals() {
	const timers = new Map<ReturnType<typeof setInterval>, () => void | Promise<void>>();
	const realSet = globalThis.setInterval;
	const realClear = globalThis.clearInterval;
	const set = spyOn(globalThis, "setInterval").mockImplementation((callback, interval, ...args) => {
		if (interval !== threshold / 3) return realSet(callback, interval, ...args);
		const handle = realSet(() => {}, 86_400_000);
		timers.set(handle, () => callback(...args));
		return handle;
	});
	const clear = spyOn(globalThis, "clearInterval").mockImplementation((handle) => {
		if (handle) timers.delete(handle as ReturnType<typeof setInterval>);
		realClear(handle);
	});
	return {
		timers,
		async tick() {
			for (const callback of [...timers.values()]) await callback();
		},
		restore() {
			for (const handle of timers.keys()) realClear(handle);
			clear.mockRestore();
			set.mockRestore();
		},
	};
}

const config = { allowed_users: [], failover_threshold_ms: threshold };

it("refines a stopped/standby/serving machine under ownership changes and repeated starts", async () => {
	const op = fc.constantFrom("start", "stop", "replace", "expire", "tick");
	await fc.assert(
		fc.asyncProperty(fc.array(op, { minLength: 3, maxLength: 12 }), async (ops) => {
			using db = new Database(":memory:");
			const ownership = setupElection(db);
			const clock = captureIntervals();
			let active = false;
			let starts = 0;
			const election = new PlatformLeaderElection(
				{
					platform: "feed",
					connect: async () => {
						active = true;
						starts++;
					},
					disconnect: async () => {
						active = false;
					},
				},
				config,
				db,
				self,
				undefined,
				undefined,
				{ hostHeartbeatIntervalMs: 0 },
			);
			let phase: "stopped" | "standby" | "serving" = "stopped";
			let seat = self;
			let expired = false;
			let claims = 0;
			try {
				for (const step of ops) {
					switch (step) {
						case "start":
							if (phase === "stopped") {
								phase = seat === self ? "serving" : "standby";
								if (phase === "serving") claims++;
							}
							await election.start();
							break;
						case "stop":
							phase = "stopped";
							election.stop();
							break;
						case "replace":
						case "expire":
							seat = rival;
							expired = step === "expire";
							if (!db.query("SELECT 1 FROM cluster_config WHERE key = ?").get(leaderKey)) {
								insertRow(
									db,
									"cluster_config",
									{ key: leaderKey, value: rival, modified_at: new Date().toISOString() },
									self,
								);
							}
							ownership(seat, expired ? threshold + 1 : 0);
							break;
						case "tick":
							if (phase === "serving" && seat === rival) phase = "standby";
							else if (phase === "standby" && expired) {
								phase = "serving";
								seat = self;
								claims++;
							}
							await clock.tick();
					}
					expect(election.isLeader()).toBe(phase === "serving");
					expect(active).toBe(phase === "serving");
					expect(starts).toBe(claims);
					expect(clock.timers.size).toBe(phase === "stopped" ? 0 : 1);
				}
			} finally {
				election.stop();
				clock.restore();
			}
		}),
		{
			numRuns: 24,
			examples: [
				[["start", "start", "stop"]],
				[["expire", "start", "tick"]],
				[["start", "replace", "tick", "expire", "tick"]],
			],
		},
	);
});

it("does not rearm a stopped election when an in-flight transition settles", async () => {
	await fc.assert(
		fc.asyncProperty(fc.boolean(), fc.boolean(), async (isConnect, rejects) => {
			using db = new Database(":memory:");
			const ownership = setupElection(db);
			const clock = captureIntervals();
			const deferred = Promise.withResolvers<void>();
			const election = new PlatformLeaderElection(
				{
					platform: "feed",
					connect: async () => {
						if (isConnect) await deferred.promise;
					},
					disconnect: async () => {
						if (!isConnect) await deferred.promise;
					},
				},
				config,
				db,
				self,
				undefined,
				undefined,
				{ hostHeartbeatIntervalMs: 0 },
			);
			try {
				let pending: Promise<unknown>;
				if (isConnect) pending = election.start().catch((error: unknown) => error);
				else {
					await election.start();
					ownership(rival);
					pending = clock.tick();
				}
				election.stop();
				if (rejects) deferred.reject(new Error("adapter failure"));
				else deferred.resolve();
				await pending;
				expect(election.isLeader()).toBe(false);
				expect(clock.timers.size).toBe(0);
				await clock.tick();
				expect(election.isLeader()).toBe(false);
			} finally {
				election.stop();
				clock.restore();
			}
		}),
		{
			numRuns: 12,
			examples: [
				[true, false],
				[false, true],
			],
		},
	);
});

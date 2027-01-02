/**
 * #1085 S5f: an aux run's external-turn hook and the write that ends it. The shipped gate
 * (EXTERNAL_WAKE_MIN_VERSION 0.0.399) admits, but refuses a route host below it; with a
 * null minimum nothing is admitted, and a native run writes exactly as before.
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { assembleContext, frozenClock } from "@bound/agent";
import {
	applyMetricsSchema,
	applySchema,
	ExecutorTimeoutError,
	findRunExternalWake,
	insertDurableWork,
} from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import { createAuxExternalTurn } from "../aux-external-turn";
import { createExternalTurnDeps } from "../external-turn-deps";

const SITE = "site-a";
const SEED = "seed-1";

function setup(minVersion?: string | null) {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	const deps = createExternalTurnDeps({
		db,
		siteId: SITE,
		hubSiteId: undefined,
		...(minVersion !== undefined && { minVersion }),
	});
	deps.attachForwarder(async () => []);
	const logger = { debug() {}, info() {}, warn() {}, error() {} };
	const make = (stopSignal?: AbortSignal) =>
		createAuxExternalTurn({
			deps,
			db,
			siteId: SITE,
			logger,
			seedMessageId: SEED,
			ownerUserId: "u",
			deadline: Date.now() + 60_000,
			...(stopSignal && { stopSignal }),
		});
	return { db, deps, make };
}

function record(db: Database, wakeId: string, state: string) {
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES (?, 't', 'aux', ?, ?, 0, 'route', 'x', 'x')",
		[wakeId, SEED, state],
	);
}

function taken(db: Database, wakeId: string): string | null {
	return (
		db.query("SELECT outcome_taken_at FROM external_wake_sends WHERE wake_id = ?").get(wakeId) as {
			outcome_taken_at: string | null;
		}
	).outcome_taken_at;
}

describe("aux external turn (#1085 S5f)", () => {
	it("the shipped gate admits, but refuses a route host it has no 0.0.399 row for", () => {
		const { db, make } = setup();
		const { hook } = make();
		expect(hook.admits()).toBe(true);
		expect(hook.pathSupported("route")).toBe(false);
		db.run(
			"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', '0.0.398', ?, 0, 1)",
			[new Date().toISOString()],
		);
		expect(hook.pathSupported("route")).toBe(false);
		db.run("UPDATE hosts SET version = '0.0.399' WHERE site_id = 'route'");
		expect(hook.pathSupported("route")).toBe(true);
	});

	it("admits nothing with a null minimum", () => {
		const { make } = setup(null);
		const { hook } = make();
		expect(hook.admits()).toBe(false);
		expect(hook.pathSupported("route")).toBe(false);
	});

	it("calls forRun once per run", () => {
		const { deps, make } = setup();
		let calls = 0;
		const forRun = deps.forRun.bind(deps);
		deps.forRun = (s) => {
			calls++;
			return forRun(s);
		};
		make();
		expect(calls).toBe(1);
	});

	it("a native run with no record writes the report and nothing else", () => {
		const { make } = setup();
		let wrote = 0;
		expect(make().finish({}, () => wrote++)).toBe(true);
		expect(wrote).toBe(1);
	});

	it("a result marks its take in the report's transaction", () => {
		const { db, make } = setup();
		record(db, "w1", "result_received");
		const done = make().finish({ externalTurn: { kind: "result", take: "w1" } }, () => {
			expect(taken(db, "w1")).toBeNull();
		});
		expect(done).toBe(true);
		expect(taken(db, "w1")).not.toBeNull();
	});

	it("a failed report write marks nothing", () => {
		const { db, make } = setup();
		record(db, "w1", "result_received");
		expect(() =>
			make().finish({ externalTurn: { kind: "result", take: "w1" } }, () => {
				throw new Error("disk");
			}),
		).toThrow("disk");
		expect(taken(db, "w1")).toBeNull();
	});

	it("a release stores nothing and leaves the record", () => {
		const { db, make } = setup();
		record(db, "w1", "accepted");
		let wrote = 0;
		expect(make().finish({ externalTurn: { kind: "released", take: null } }, () => wrote++)).toBe(
			false,
		);
		expect(wrote).toBe(0);
		expect(findRunExternalWake(db, "aux", SEED)?.wake_id).toBe("w1");
	});

	it("a hook that threw leaves the record for no rerun and retires nothing", () => {
		const { db, make } = setup();
		record(db, "w1", "stale");
		let wrote = 0;
		make().finish({ mayHaveRun: true }, () => wrote++);
		expect(wrote).toBe(1);
		expect(taken(db, "w1")).toBeNull();
	});

	it("a throw after a redirect marks only the redirect's take", () => {
		const { db, make } = setup();
		record(db, "w1", "refused");
		record(db, "w2", "stale");
		make().finish({ mayHaveRun: true, externalTurn: { kind: "redirect", take: "w1" } }, () => {});
		expect(taken(db, "w1")).not.toBeNull();
		expect(taken(db, "w2")).toBeNull();
	});

	it("a native end retires the owner's settled records left over", () => {
		const { db, make } = setup();
		record(db, "w1", "refused");
		make().finish({}, () => {});
		expect(taken(db, "w1")).not.toBeNull();
	});

	it("resume: no record is null (native run unchanged)", async () => {
		const { make } = setup();
		expect(await make().hook.resume?.()).toBeNull();
	});

	it("resume: a refused record left over redirects, naming its route host", async () => {
		const { db, make } = setup();
		record(db, "w1", "refused");
		const resumed = await make().hook.resume?.();
		expect(resumed?.kind).toBe("redirect");
		expect(resumed?.take).toBe("w1");
		expect(resumed?.routeSiteId).toBe("route");
	});

	it("the wake's inputs are the invocation's effort and the native run's read scope", async () => {
		const { deps, db } = setup("0.0.1");
		const logger = { debug() {}, info() {}, warn() {}, error() {} };
		const seen: unknown[] = [];
		const turn = createAuxExternalTurn({
			deps,
			db,
			siteId: SITE,
			logger,
			seedMessageId: SEED,
			ownerUserId: "u",
			effort: "low",
			fileReadScope: ["u", "v"],
		});
		await expect(
			turn.hook.run({
				redirected: false,
				redirectedFrom: undefined,
				assemble: (caller) => {
					seen.push(caller);
					throw new Error("captured");
				},
			} as never),
		).rejects.toThrow("captured");
		expect(seen).toEqual([
			expect.objectContaining({ thinkingLevel: "low", fileReadScope: ["u", "v"] }),
		]);
	});

	it("finish makes no second read after a resume found no record", async () => {
		const { db, make } = setup();
		const turn = make();
		expect(await turn.hook.resume?.()).toBeNull();
		// Stands in for a read: a record appearing now is not seen, so not retired.
		record(db, "w1", "refused");
		let wrote = 0;
		turn.finish({}, () => wrote++);
		expect(wrote).toBe(1);
		expect(taken(db, "w1")).toBeNull();
	});

	it("external() is false for a native run and after a resumed redirect, which resolves again", async () => {
		const { db, make } = setup();
		const native = make();
		await native.hook.resume?.();
		expect(native.external()).toBe(false);
		record(db, "w1", "refused");
		const resumed = make();
		expect((await resumed.hook.resume?.())?.kind).toBe("redirect");
		// A native route may serve what follows: it keeps the executor's attempt count.
		expect(resumed.external()).toBe(false);
	});

	it("external() is true as soon as resume finds a record, before its wait ends", async () => {
		const { db, deps, make } = setup();
		record(db, "w1", "accepted");
		const turn = make();
		const waiting = turn.hook.resume?.();
		expect(turn.external()).toBe(true);
		deps.close();
		expect((await waiting)?.kind).toBe("released");
		expect(turn.external()).toBe(true);
	});

	it("the run's cancel is the hook's stop and the holder's close releases it", () => {
		const { deps, make } = setup("0.0.1");
		const cancel = new AbortController();
		let seen: { stop?: AbortSignal; release?: AbortSignal } = {};
		const forRun = deps.forRun.bind(deps);
		deps.forRun = (s) => {
			const r = forRun(s);
			seen = { stop: r.stopSignal, release: r.releaseSignal };
			return r;
		};
		make(cancel.signal);
		cancel.abort();
		expect(seen.stop?.aborted).toBe(true);
		expect(seen.release?.aborted).toBe(false);
		deps.close();
		expect(seen.release?.aborted).toBe(true);
	});

	it("an executor timeout is not a stop: the waiter's own limit ends the turn", () => {
		const { deps, make } = setup("0.0.1");
		const executor = new AbortController();
		let stop: AbortSignal | undefined;
		const forRun = deps.forRun.bind(deps);
		deps.forRun = (s) => {
			const r = forRun(s);
			stop = r.stopSignal;
			return r;
		};
		make(executor.signal);
		executor.abort(new ExecutorTimeoutError("t", 1));
		expect(stop?.aborted).toBe(false);
	});

	describe("notifications around an external turn (#1085 S5f item 4)", () => {
		const ROUTE_ID = "route:antigravity:m";

		function seedTurn(db: Database): void {
			const at = new Date(Date.now() - 86_400_000).toISOString();
			db.run(
				"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u', 'U', NULL, ?, ?, 0)",
				[at, at],
			);
			db.run(
				"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES ('t', 'u', 'aux', 'local', 0, 'T', ?, ?, ?, 0)",
				[at, at, at],
			);
			for (const [id, role, content] of [
				[SEED, "user", "errand"],
				["final", "assistant", "done"],
			]) {
				db.run(
					"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, 't', ?, ?, ?, ?, 'local', 0)",
					[id, role, content, at, at],
				);
			}
			setRouteVersion(db, "0.0.391");
		}

		function setRouteVersion(db: Database, version: string): void {
			db.run(
				"INSERT OR REPLACE INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES ('route', 'route', ?, ?, 0, 1)",
				[version, new Date().toISOString()],
			);
		}

		const wakeIds = (db: Database) =>
			(
				db.query("SELECT wake_id FROM external_wake_sends ORDER BY rowid").all() as Array<{
					wake_id: string;
				}>
			).map((r) => r.wake_id);

		let seq = 0;
		/** The route host ran the turn and its final message synced. */
		function answer(db: Database, wakeId: string, refused = false): void {
			db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
			const id = `answer-${++seq}`;
			insertDurableWork(db, {
				id,
				target_site_id: SITE,
				kind: refused ? "error" : "result",
				payload: JSON.stringify(
					refused
						? {
								error: "refused",
								retriable: false,
								code: "external_wake_refused",
								reason: "unsupported",
							}
						: {
								wake_id: wakeId,
								turn_id: `turn-${seq}`,
								status: "ok",
								final_message_id: "final",
							},
				),
				idempotency_key: `response:${id}`,
				ref_id: wakeId,
				source_site: "route",
			});
		}

		/** Calls `onWake` once for each newly queued wake, in order. */
		function onEachWake(db: Database, onWake: (wakeId: string, index: number) => void) {
			const done = new Set<string>();
			let stopped = false;
			void (async () => {
				while (!stopped) {
					for (const w of wakeIds(db)) {
						if (done.has(w)) continue;
						done.add(w);
						onWake(w, done.size - 1);
					}
					await new Promise((r) => setTimeout(r, 2));
				}
			})();
			return () => {
				stopped = true;
			};
		}

		function harness(
			deliveries: string[][],
			stopSignal?: AbortSignal,
			extra: { triggerMessageIds?: string[] } = {},
		) {
			const { db, deps } = setup("0.0.1");
			seedTurn(db);
			const events: string[] = [];
			const callers: Array<{ triggers: unknown; triggerCount: number }> = [];
			const options = {
				deps,
				db,
				siteId: SITE,
				logger: { debug() {}, info() {}, warn() {}, error() {} },
				seedMessageId: SEED,
				ownerUserId: "u",
				deadline: Date.now() + 60_000,
				...(stopSignal && { stopSignal }),
				...(extra.triggerMessageIds && { triggerMessageIds: extra.triggerMessageIds }),
				deliverNotifications: () => {
					const ids = deliveries.shift() ?? [];
					events.push(`deliver:${ids.join(",")}`);
					return ids;
				},
			} as Parameters<typeof createAuxExternalTurn>[0];
			const turn = createAuxExternalTurn(options);
			const fresh = () => createAuxExternalTurn({ ...options, deliverNotifications: () => [] });
			const run = () =>
				turn.hook.run({
					resolution: {} as never,
					routeId: ROUTE_ID,
					routeSiteId: "route",
					redirected: false,
					redirectedFrom: undefined,
					assemble: (caller) => {
						events.push("assemble");
						callers.push(caller);
						const nowMs = Date.now();
						return {
							...caller,
							assembled: assembleContext({
								db,
								threadId: "t",
								userId: "u",
								currentModel: "m",
								hostName: "h",
								siteId: SITE,
								clock: frozenClock(nowMs),
								withParts: true,
							}),
							threadId: "t",
							model: "m",
							routeId: ROUTE_ID,
							routeHostSiteId: "route",
							agent: { kind: "aux", id: "a" },
							tools: [{ name: "memory" }],
							nowMs,
							confirmedWatermark: HLC_ZERO,
						};
					},
				});
			return { db, turn, run, events, callers, fresh };
		}

		it("delivers pending notifications before the first assemble", async () => {
			const h = harness([["n0"]]);
			const stop = onEachWake(h.db, (w) => answer(h.db, w));
			try {
				const outcome = await h.run();
				expect(outcome.kind).toBe("result");
				expect(h.events.slice(0, 2)).toEqual(["deliver:n0", "assemble"]);
				// What came before the wake is context; the seed starts the turn.
				expect(h.callers[0]?.triggers).toEqual([{ message_id: SEED }]);
			} finally {
				stop();
			}
		});

		it("the first wake's triggers are the claimed messages that started the turn (R-ET75)", async () => {
			const h = harness([], undefined, { triggerMessageIds: [SEED, "m2"] });
			const stop = onEachWake(h.db, (w) => answer(h.db, w));
			try {
				await h.run();
				expect(h.callers[0]?.triggers).toEqual([{ message_id: SEED }, { message_id: "m2" }]);
				expect(h.callers[0]?.triggerCount).toBe(2);
			} finally {
				stop();
			}
		});

		it("a further attempt refused after a delivered notification is retired with the report", async () => {
			const h = harness([[], ["n1"]]);
			const stop = onEachWake(h.db, (w, index) => answer(h.db, w, index === 1));
			try {
				const outcome = await h.run();
				const [w1, w2] = wakeIds(h.db);
				expect(wakeIds(h.db)).toHaveLength(2);
				expect(outcome.kind).toBe("result");
				expect(outcome.take).toBe(w1 ?? "missing");
				h.turn.finish({ externalTurn: { kind: outcome.kind, take: outcome.take } }, () => {});
				expect(taken(h.db, w2 ?? "missing")).not.toBeNull();
				// The errand's next occurrence does not redirect on the refusal it already ended past.
				expect(await h.fresh().hook.resume?.()).toBeNull();
			} finally {
				stop();
			}
		});

		it("a first attempt that redirects leaves the run native for what follows", async () => {
			const h = harness([]);
			const stop = onEachWake(h.db, (w) => answer(h.db, w, true));
			try {
				const running = h.run();
				expect(h.turn.external()).toBe(true);
				expect((await running).kind).toBe("redirect");
				expect(h.turn.external()).toBe(false);
			} finally {
				stop();
			}
		});

		it("one wake and no further attempt when nothing arrived during the turn", async () => {
			const h = harness([]);
			const stop = onEachWake(h.db, (w) => answer(h.db, w));
			try {
				const outcome = await h.run();
				expect(outcome.kind).toBe("result");
				expect(wakeIds(h.db)).toHaveLength(1);
				expect(outcome.take).toBe(wakeIds(h.db)[0] ?? "missing");
				expect(h.events).toEqual(["deliver:", "assemble", "deliver:"]);
			} finally {
				stop();
			}
		});

		it("a notification delivered after a result starts one more wake, triggered by it", async () => {
			const h = harness([[], ["n1"], []]);
			const stop = onEachWake(h.db, (w) => answer(h.db, w));
			try {
				const outcome = await h.run();
				const [w1, w2] = wakeIds(h.db);
				expect(wakeIds(h.db)).toHaveLength(2);
				expect(outcome.kind).toBe("result");
				expect(outcome.take).toBe(w2 ?? "missing");
				expect(h.callers.map((c) => c.triggers)).toEqual([
					[{ message_id: SEED }],
					[{ message_id: "n1" }],
				]);
				expect(h.callers[1]?.triggerCount).toBe(1);
				// The first result was not resumed, and the second queue retired it.
				expect(taken(h.db, w1 ?? "missing")).not.toBeNull();
				expect(
					h.turn.finish({ externalTurn: { kind: outcome.kind, take: outcome.take } }, () => {}),
				).toBe(true);
				expect(taken(h.db, w2 ?? "missing")).not.toBeNull();
			} finally {
				stop();
			}
		});

		it("a further attempt that sends nothing ends the run with the result it follows", async () => {
			const h = harness([[], ["n1"]]);
			const stop = onEachWake(h.db, (w) => {
				// The route host is gone below the gate before the further attempt queues.
				setRouteVersion(h.db, "dev");
				answer(h.db, w);
			});
			try {
				const outcome = await h.run();
				const [w1] = wakeIds(h.db);
				expect(wakeIds(h.db)).toHaveLength(1);
				expect(outcome.kind).toBe("result");
				expect(outcome.wakeId).toBe(w1 ?? "missing");
				expect(outcome.take).toBe(w1 ?? "missing");
			} finally {
				stop();
			}
		});

		it("an outcome other than a result claims no notification and sends no further wake", async () => {
			const h = harness([[], ["n1"]]);
			const stop = onEachWake(h.db, (w) => answer(h.db, w, true));
			try {
				const outcome = await h.run();
				expect(outcome.kind).toBe("redirect");
				expect(wakeIds(h.db)).toHaveLength(1);
				expect(h.events).toEqual(["deliver:", "assemble"]);
			} finally {
				stop();
			}
		});

		it("a stopped run claims no notification after its result", async () => {
			const cancel = new AbortController();
			const h = harness([[], ["n1"]], cancel.signal);
			const stop = onEachWake(h.db, (w) => {
				answer(h.db, w);
				cancel.abort();
			});
			try {
				const outcome = await h.run();
				expect(outcome.kind).toBe("result");
				expect(wakeIds(h.db)).toHaveLength(1);
				expect(h.events).toEqual(["deliver:", "assemble"]);
			} finally {
				stop();
			}
		});
	});
});

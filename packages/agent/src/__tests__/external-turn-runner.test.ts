/** Piece 13 step 9 S2: runExternalTurn on the starting host (no caller; no agy harness). */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
	applyMetricsSchema,
	applySchema,
	consumeExternalWakeAnswers,
	ExternalWakeRouteWatch,
	findRunExternalWake,
	insertDurableWork,
	markExternalWakeOutcomeTaken,
	readExternalWakeSend,
	withdrawExternalWake,
} from "@bound/core";
import { HLC_ZERO } from "@bound/shared";
import { assembleContext, frozenClock } from "../context-assembly";
import { type ExternalTurnKind, runExternalTurn } from "../external-turn-runner";
import type { ExternalWakeBuildInput } from "../external-wake-builder";
import { waitFor } from "./helpers";

const SITE = "start-host";
const ROUTE = "route-host";
const HUB = "hub-host";
const THREAD = "thread-rt";
const USER = "user-rt";
const NOW = Date.now();
const GATE = { hubSiteId: null, minVersion: "0.0.391" };
const logger = { warn: () => {} };

let dbs: Database[] = [];
afterEach(() => {
	for (const db of dbs) db.close();
	dbs = [];
});

function seed(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	dbs.push(db);
	const at = new Date(NOW - 86_400_000).toISOString();
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
		[USER, at, at],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, 0)",
		[THREAD, USER, at, at, at],
	);
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m1', ?, 'user', 'hello', ?, ?, 'local', 0)",
		[THREAD, at, at],
	);
	hostSeen(db, ROUTE, new Date().toISOString());
	return db;
}

function hostSeen(db: Database, siteId: string, at: string, name = siteId): void {
	db.run(
		"INSERT OR REPLACE INTO hosts (site_id, host_name, version, modified_at, deleted, work_spool_capable) VALUES (?, ?, '0.0.391', ?, 0, 1)",
		[siteId, name, at],
	);
}

function assembler(db: Database): { assemble: () => ExternalWakeBuildInput; calls: () => number } {
	let calls = 0;
	return {
		calls: () => calls,
		assemble: () => {
			calls++;
			const assembled = assembleContext({
				db,
				threadId: THREAD,
				userId: USER,
				currentModel: "opus",
				hostName: "h",
				siteId: SITE,
				clock: frozenClock(NOW),
				withParts: true,
			});
			return {
				assembled,
				threadId: THREAD,
				model: "gemini-4-neon",
				routeId: `${ROUTE}:antigravity:gemini-4-neon`,
				routeHostSiteId: ROUTE,
				thinkingLevel: "high",
				triggers: [{ message_id: "m1" }],
				triggerCount: 1,
				ownerUserId: USER,
				agent: { kind: "main" },
				tools: [{ name: "memory" }],
				fileReadScope: "all",
				nowMs: NOW,
				confirmedWatermark: HLC_ZERO,
			};
		},
	};
}

const wakes = (db: Database) =>
	db
		.query<{ wake_id: string; state: string }, []>(
			"SELECT wake_id, state FROM external_wake_sends ORDER BY rowid",
		)
		.all();

type Answer =
	| "result"
	| "result_unsynced"
	| "refused"
	| "stale"
	| "erased"
	| "failed"
	| "uncertain"
	| "task_wake_live";
const ANSWERS: Answer[] = [
	"result",
	"result_unsynced",
	"refused",
	"stale",
	"erased",
	"failed",
	"uncertain",
];

let seq = 0;
/** What transport and the route host would do: the frame left, then the route host answered. */
function answer(db: Database, wakeId: string, a: Answer): void {
	db.run("UPDATE external_wake_sends SET state = 'accepted' WHERE wake_id = ?", [wakeId]);
	if (a === "uncertain") {
		db.run("UPDATE external_wake_sends SET state = 'uncertain' WHERE wake_id = ?", [wakeId]);
		return;
	}
	const id = `answer-${++seq}`;
	const result = a === "result" || a === "result_unsynced";
	const payload = result
		? {
				wake_id: wakeId,
				turn_id: `turn-${seq}`,
				status: "ok",
				final_message_id: a === "result" ? "m1" : "never-synced",
			}
		: a === "failed"
			? { error: "boom", retriable: false }
			: {
					error: "refused",
					retriable: false,
					code: "external_wake_refused",
					reason: a === "refused" ? "unsupported" : a,
				};
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: result ? "result" : "error",
		payload: JSON.stringify(payload),
		idempotency_key: `response:${id}`,
		ref_id: wakeId,
		source_site: ROUTE,
	});
}

/** Answers each newly queued wake with the next scripted answer. */
function script(
	db: Database,
	answers: Answer[],
	onAnswer?: (a: Answer) => void,
): { stop: () => void } {
	const done = new Set<string>();
	let stopped = false;
	const loop = async () => {
		while (!stopped) {
			for (const w of wakes(db)) {
				if (done.has(w.wake_id) || w.state !== "queued") continue;
				done.add(w.wake_id);
				const next = answers.shift();
				if (next) answer(db, w.wake_id, next);
				if (next) onAnswer?.(next);
			}
			await new Promise((r) => setTimeout(r, 2));
		}
	};
	void loop();
	return {
		stop: () => {
			stopped = true;
		},
	};
}

const base = (
	db: Database,
	assemble: () => ExternalWakeBuildInput,
	kind: ExternalTurnKind = "task",
) => ({
	db,
	siteId: SITE,
	logger,
	kind,
	ownerId: kind === "message" ? null : `${kind}-owner`,
	assemble,
	gate: GATE,
	requestStop: async () => false,
	pollMs: 5,
	messageWaitMs: 50,
	stopWaitMs: 50,
});

describe("runExternalTurn (piece 13 step 9 S2)", () => {
	for (const kind of ["message", "task", "aux"] as const) {
		it(`returns the result and final message of a ${kind} turn, one wake sent`, async () => {
			const db = seed();
			const a = assembler(db);
			const s = script(db, ["result"]);
			try {
				const r = await runExternalTurn(base(db, a.assemble, kind));
				expect(r.kind).toBe("result");
				if (r.kind !== "result") return;
				expect(r.status).toBe("ok");
				expect(r.message).toEqual({ state: "present", id: "m1", text: "hello" });
				const sent = wakes(db);
				expect(sent).toHaveLength(1);
				const entry = readExternalWakeSend(db, r.wakeId);
				expect(entry?.turn_kind).toBe(kind);
				expect(entry?.owner_id).toBe(kind === "message" ? null : `${kind}-owner`);
			} finally {
				s.stop();
			}
		});
	}

	it("ends interrupted when the final message never syncs, with no second send", async () => {
		const db = seed();
		const s = script(db, ["result_unsynced", "result"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r.kind).toBe("interrupted");
			expect(wakes(db)).toHaveLength(1);
		} finally {
			s.stop();
		}
	});

	it("returns a redirect for a refused wake, and fails a second refusal after the redirect", async () => {
		const db = seed();
		const s = script(db, ["refused", "refused"]);
		try {
			const first = await runExternalTurn(base(db, assembler(db).assemble));
			expect(first.kind).toBe("redirect");
			const second = await runExternalTurn({
				...base(db, assembler(db).assemble),
				redirected: true,
				redirectedFrom: first.take,
			});
			expect(second).toMatchObject({ kind: "failed", reason: "refused" });
			expect(wakes(db)).toHaveLength(2);
		} finally {
			s.stop();
		}
	});

	// M2 (#1085 R-ET177, R-ET193): another run holds the task, so the refusal never redirects.
	it("gives a task run up without a redirect when another wake of the task is live", async () => {
		const db = seed();
		const s = script(db, ["task_wake_live"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r.kind).not.toBe("redirect");
			expect(r).toMatchObject({ kind: "released", take: null, markUnconfirmed: true });
			expect(wakes(db)).toHaveLength(1);
			// Its outcome is taken: a resume of the occurrence never waits on it again.
			expect(findRunExternalWake(db, "task", "task-owner")).toBeNull();
		} finally {
			s.stop();
		}
	});

	it("returns a redirect with no wake below the version gate, writing nothing", async () => {
		const db = seed();
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			gate: { hubSiteId: null, minVersion: null },
		});
		expect(r).toEqual({
			kind: "redirect",
			wakeId: null,
			routeId: `${ROUTE}:antigravity:gemini-4-neon`,
			reason: "version_gate",
			take: null,
		});
		expect(wakes(db)).toHaveLength(0);
	});

	it("assembles and builds again once after stale, then returns that wake's result", async () => {
		const db = seed();
		const a = assembler(db);
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn(base(db, a.assemble));
			expect(r.kind).toBe("result");
			expect(a.calls()).toBe(2);
			expect(wakes(db).map((w) => w.state)).toEqual(["stale", "result_received"]);
		} finally {
			s.stop();
		}
	});

	it("fails after a second stale, never sending a third wake", async () => {
		const db = seed();
		const a = assembler(db);
		const s = script(db, ["stale", "stale", "result"]);
		try {
			const r = await runExternalTurn(base(db, a.assemble));
			expect(r).toMatchObject({ kind: "failed", reason: "stale" });
			expect(a.calls()).toBe(2);
			expect(wakes(db)).toHaveLength(2);
		} finally {
			s.stop();
		}
	});

	it("ends an erased wake with no redirect and no rerun", async () => {
		const db = seed();
		const s = script(db, ["erased", "result"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r.kind).toBe("erased");
			expect(wakes(db)).toHaveLength(1);
		} finally {
			s.stop();
		}
	});

	it("ends an uncertain wake interrupted with no second send", async () => {
		const db = seed();
		const s = script(db, ["uncertain", "result"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r.kind).toBe("interrupted");
			expect(wakes(db).map((w) => w.state)).toEqual(["interrupted"]);
		} finally {
			s.stop();
		}
	});

	it("types a failed answer as failed", async () => {
		const db = seed();
		const s = script(db, ["failed"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r).toMatchObject({ kind: "failed", reason: "failed" });
		} finally {
			s.stop();
		}
	});

	it("redirects a build refusal with its reason and route, sending nothing: too large", async () => {
		const db = seed();
		const r = await runExternalTurn({ ...base(db, assembler(db).assemble), maxPayloadBytes: 10 });
		expect(r).toEqual({
			kind: "redirect",
			wakeId: null,
			routeId: `${ROUTE}:antigravity:gemini-4-neon`,
			reason: "build_refused",
			buildRefusal: "too_large",
			take: null,
		});
		expect(wakes(db)).toHaveLength(0);
	});

	it("redirects after a source changed after both assemblies, sending nothing", async () => {
		const db = seed();
		const a = assembler(db);
		let n = 0;
		const r = await runExternalTurn({
			...base(db, () => {
				const input = a.assemble();
				db.run("UPDATE messages SET content = ? WHERE id = 'm1'", [`edited-${++n}`]);
				return input;
			}),
		});
		expect(r).toMatchObject({
			kind: "redirect",
			reason: "build_refused",
			buildRefusal: "history_changed",
		});
		expect(a.calls()).toBe(2);
		expect(wakes(db)).toHaveLength(0);
	});

	it("for each first answer, with any second queued behind it, only stale sends a second wake", async () => {
		for (const first of ANSWERS) {
			for (const second of ANSWERS) {
				const db = seed();
				const a = assembler(db);
				const s = script(db, [first, second, "result"]);
				try {
					await runExternalTurn(base(db, a.assemble));
					const expected = first === "stale" ? 2 : 1;
					expect({ first, second, sent: wakes(db).length }).toEqual({
						first,
						second,
						sent: expected,
					});
				} finally {
					s.stop();
				}
			}
		}
	});
});

describe("runExternalTurn signals (piece 13 step 9 S2)", () => {
	it("a release ends the wait and leaves the record and the turn untouched", async () => {
		const db = seed();
		const release = new AbortController();
		let asked = 0;
		const s = script(db, []);
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			releaseSignal: release.signal,
			requestStop: async () => {
				asked++;
				return true;
			},
		});
		try {
			await waitFor(() => wakes(db).length === 1);
			db.run("UPDATE external_wake_sends SET state = 'accepted'");
			release.abort();
			const r = await run;
			expect(r.kind).toBe("released");
			expect(wakes(db).map((w) => w.state)).toEqual(["accepted"]);
			expect(asked).toBe(0);
		} finally {
			s.stop();
		}
	});

	it("the caller's stop asks the route host once and ends stopped when confirmed", async () => {
		const db = seed();
		const stop = new AbortController();
		const targets: string[] = [];
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			requestStop: async (t) => {
				targets.push(t.routeSiteId ?? "none");
				return true;
			},
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		stop.abort();
		const r = await run;
		expect(r.kind).toBe("stopped");
		expect(targets).toEqual([ROUTE]);
		expect(wakes(db).map((w) => w.state)).toEqual(["stopped"]);
	});

	it("the time limit ends timed_out, distinct from the caller's stop", async () => {
		const db = seed();
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			deadline: Date.now() + 100,
			requestStop: async () => true,
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		const r = await run;
		expect(r.kind).toBe("timed_out");
		expect(wakes(db)).toHaveLength(1);
	});
});

describe("route host gone (R-ET72, the message sweep's rule)", () => {
	const STALE_MS = 60;

	it("a task whose route host is stale ends interrupted after one watching period, no second send", async () => {
		const db = seed();
		hostSeen(db, ROUTE, new Date(Date.now() - 10 * STALE_MS).toISOString());
		const watch = new ExternalWakeRouteWatch(db, SITE, STALE_MS);
		const started = Date.now();
		const run = runExternalTurn({ ...base(db, assembler(db).assemble), routeWatch: watch });
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		const r = await run;
		expect(r.kind).toBe("interrupted");
		expect(Date.now() - started).toBeGreaterThanOrEqual(STALE_MS);
		expect(wakes(db)).toHaveLength(1);
		expect(
			db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM messages WHERE role = 'alert'").get()
				?.c,
		).toBe(1);
	});

	it("an aux run keeps waiting while this host's view of the hub is stale", async () => {
		const db = seed();
		hostSeen(db, ROUTE, new Date(Date.now() - 10 * STALE_MS).toISOString());
		hostSeen(db, HUB, new Date(Date.now() - 10 * STALE_MS).toISOString(), "hub");
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at) VALUES ('cluster_hub', 'hub', ?)",
			[new Date().toISOString()],
		);
		const release = new AbortController();
		const watch = new ExternalWakeRouteWatch(db, SITE, STALE_MS);
		const run = runExternalTurn({
			...base(db, assembler(db).assemble, "aux"),
			routeWatch: watch,
			releaseSignal: release.signal,
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		const waitedFrom = Date.now();
		await waitFor(() => Date.now() - waitedFrom > 5 * STALE_MS, { timeoutMs: 2000 });
		expect(wakes(db).map((w) => w.state)).toEqual(["accepted"]);
		release.abort();
		expect((await run).kind).toBe("released");
	});
});

describe("ExternalWakeRouteWatch", () => {
	const STALE = 300;
	const at = (ms: number) => new Date(ms).toISOString();

	it("judges a stale route host only on an on-time pass after one full threshold", () => {
		const db = seed();
		const t0 = 1_000_000;
		hostSeen(db, ROUTE, at(t0 - 10 * STALE));
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		expect(w.leaderLive(ROUTE, t0)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 100)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 200)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 300)).toBe(false);
	});

	it("restarts the watching period after a late pass", () => {
		const db = seed();
		const t0 = 1_000_000;
		hostSeen(db, ROUTE, at(t0 - 10 * STALE));
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		w.leaderLive(ROUTE, t0);
		// Late: more than 1.5 intervals (150 ms) after the last pass.
		expect(w.leaderLive(ROUTE, t0 + 400)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 500)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 600)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 700)).toBe(false);
	});
	it("never judges while the named hub's row is stale, and a fresh route host is live", () => {
		const db = seed();
		const t0 = 1_000_000;
		hostSeen(db, ROUTE, at(t0 - 10 * STALE));
		hostSeen(db, HUB, at(t0 - 10 * STALE), "hub");
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at) VALUES ('cluster_hub', 'hub', 'x')",
		);
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		for (let t = t0; t <= t0 + 1000; t += 100) expect(w.leaderLive(ROUTE, t)).toBe(true);
		hostSeen(db, HUB, at(t0 + 1000), "hub");
		hostSeen(db, ROUTE, at(t0 + 1000));
		for (let t = t0 + 1100; t <= t0 + 1500; t += 100) expect(w.leaderLive(ROUTE, t)).toBe(true);
	});

	it("uses the message sweep's shipped threshold and interval by default", () => {
		const db = seed();
		const w = new ExternalWakeRouteWatch(db, SITE);
		expect(w.staleMs).toBe(5 * 60 * 1000);
		expect(w.intervalMs).toBe(100_000);
	});
});

const ROUTE_ID = `${ROUTE}:antigravity:gemini-4-neon`;

/** An assembler whose nth call (1-based) runs `hook` after assembling. */
function hooked(db: Database, hook: (n: number) => void) {
	const a = assembler(db);
	return {
		calls: a.calls,
		assemble: () => {
			const input = a.assemble();
			hook(a.calls());
			return input;
		},
	};
}

describe("runExternalTurn: signals around a rebuild (S2 review item 1)", () => {
	for (const signal of ["stop", "release"] as const) {
		const expected = signal === "stop" ? "stopped" : "released";
		it(`${signal} while the stale answer is pending: ${expected}, one wake, no rebuild`, async () => {
			const db = seed();
			const c = new AbortController();
			const a = assembler(db);
			const s = script(db, ["stale", "result"], (ans) => {
				if (ans === "stale" && signal === "stop") c.abort();
			});
			// Release: fire it in the statement that settles the wake `stale`, so the wait
			// returns the stale answer and the release is seen before the rebuild.
			const runDb =
				signal === "stop"
					? db
					: (new Proxy(db, {
							get(t, p) {
								const v = Reflect.get(t, p, t);
								if (p === "run")
									return (...args: unknown[]) => {
										const out = (v as (...a: unknown[]) => unknown).apply(t, args);
										if (Array.isArray(args[1]) && args[1].includes("stale")) c.abort();
										return out;
									};
								return typeof v === "function" ? v.bind(t) : v;
							},
						}) as Database);
			try {
				const r = await runExternalTurn({
					...base(runDb, a.assemble),
					...(signal === "stop" ? { stopSignal: c.signal } : { releaseSignal: c.signal }),
				});
				expect(r.kind).toBe(expected);
				expect(wakes(db)).toHaveLength(1);
				expect(a.calls()).toBe(1);
				if (signal === "release") {
					// A release marks nothing: the stale record stays for the restart to resume.
					expect(r.take).toBeNull();
					expect(readExternalWakeSend(db, wakes(db)[0].wake_id)?.outcome_taken_at).toBeNull();
				}
			} finally {
				s.stop();
			}
		});

		it(`${signal} during the second assembly: ${expected}, one wake`, async () => {
			const db = seed();
			const c = new AbortController();
			const a = hooked(db, (n) => {
				if (n === 2) c.abort();
			});
			const s = script(db, ["stale", "result"]);
			try {
				const r = await runExternalTurn({
					...base(db, a.assemble),
					...(signal === "stop" ? { stopSignal: c.signal } : { releaseSignal: c.signal }),
				});
				expect(r.kind).toBe(expected);
				expect(wakes(db)).toHaveLength(1);
				// The signal ends the stale wake's run: its ID, not null.
				expect(r.wakeId).toBe(wakes(db)[0]?.wake_id ?? "missing");
				if (signal === "release") {
					expect(r.take).toBeNull();
					expect(readExternalWakeSend(db, wakes(db)[0].wake_id)?.outcome_taken_at).toBeNull();
				}
			} finally {
				s.stop();
			}
		});
	}

	it("the deadline passing during the second assembly: timed_out, one wake", async () => {
		const db = seed();
		const deadline = Date.now() + 300;
		const a = hooked(db, (n) => {
			if (n === 2) while (Date.now() <= deadline) {}
		});
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn({ ...base(db, a.assemble), deadline });
			expect(r.kind).toBe("timed_out");
			expect(wakes(db)).toHaveLength(1);
			expect(r.wakeId).toBe(wakes(db)[0]?.wake_id ?? "missing");
		} finally {
			s.stop();
		}
	});

	it("a message turn ignores the stop and the deadline before a rebuild", async () => {
		const db = seed();
		const c = new AbortController();
		c.abort();
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn({
				...base(db, assembler(db).assemble, "message"),
				stopSignal: c.signal,
				deadline: Date.now() - 1,
			});
			expect(r.kind).toBe("result");
			expect(wakes(db)).toHaveLength(2);
		} finally {
			s.stop();
		}
	});

	it("release and stop together: released, nothing sent", async () => {
		const db = seed();
		const stop = new AbortController();
		const release = new AbortController();
		stop.abort();
		release.abort();
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			releaseSignal: release.signal,
		});
		expect(r).toEqual({ kind: "released", wakeId: null, take: null });
		expect(wakes(db)).toHaveLength(0);
	});

	it("stop and deadline together: timed_out, nothing sent", async () => {
		const db = seed();
		const stop = new AbortController();
		stop.abort();
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			deadline: Date.now() - 1,
		});
		expect(r).toEqual({ kind: "timed_out", wakeId: null, take: null });
		expect(wakes(db)).toHaveLength(0);
	});

	it("release and stop together during the wait: released, record untouched", async () => {
		const db = seed();
		const stop = new AbortController();
		const release = new AbortController();
		let asked = 0;
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			releaseSignal: release.signal,
			requestStop: async () => {
				asked++;
				return true;
			},
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		release.abort();
		stop.abort();
		expect((await run).kind).toBe("released");
		expect(wakes(db).map((w) => w.state)).toEqual(["accepted"]);
		expect(asked).toBe(0);
	});
});

describe("runExternalTurn: build refusals (S2 review item 2)", () => {
	it("history_changed once: assembles again and sends that one wake", async () => {
		const db = seed();
		const a = hooked(db, (n) => {
			if (n === 1) db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		});
		const s = script(db, ["result"]);
		try {
			const r = await runExternalTurn(base(db, a.assemble));
			expect(r.kind).toBe("result");
			expect(a.calls()).toBe(2);
			expect(wakes(db)).toHaveLength(1);
		} finally {
			s.stop();
		}
	});

	it("repeated_changed once: assembles again and sends that one wake", async () => {
		const db = seed();
		const at = new Date(NOW - 86_400_000).toISOString();
		db.run(
			"INSERT INTO semantic_memory (id, key, value, tier, source, created_at, modified_at, deleted) VALUES ('mem-pin', 'pin-key', 'PINNED-BODY', 'pinned', 'test', ?, ?, 0)",
			[at, at],
		);
		const a = hooked(db, (n) => {
			if (n === 1)
				db.run("UPDATE semantic_memory SET value = 'NEW', modified_at = ? WHERE id = 'mem-pin'", [
					new Date(NOW - 1000).toISOString(),
				]);
		});
		const lines: string[] = [];
		const s = script(db, ["result"]);
		try {
			const r = await runExternalTurn({
				...base(db, a.assemble),
				logger: { warn: (m, ctx) => lines.push(`${m} ${JSON.stringify(ctx)}`) },
			});
			expect(r.kind).toBe("result");
			expect(a.calls()).toBe(2);
			expect(wakes(db)).toHaveLength(1);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain("repeated_changed");
		} finally {
			s.stop();
		}
	});

	it("stale then history_changed share one rebuild: redirect, one wake", async () => {
		const db = seed();
		const a = hooked(db, (n) => {
			if (n === 2) db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		});
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn(base(db, a.assemble));
			expect(r).toMatchObject({
				kind: "redirect",
				wakeId: null,
				routeId: ROUTE_ID,
				reason: "build_refused",
				buildRefusal: "history_changed",
			});
			expect(a.calls()).toBe(2);
			expect(wakes(db)).toHaveLength(1);
		} finally {
			s.stop();
		}
	});

	it("history_changed then stale share one rebuild: failed stale, one wake", async () => {
		const db = seed();
		const a = hooked(db, (n) => {
			if (n === 1) db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
		});
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn(base(db, a.assemble));
			expect(r).toMatchObject({ kind: "failed", reason: "stale" });
			expect(a.calls()).toBe(2);
			expect(wakes(db)).toHaveLength(1);
		} finally {
			s.stop();
		}
	});

	it("a signal fired during the rebuild after history_changed: stopped, nothing sent", async () => {
		const db = seed();
		const stop = new AbortController();
		const a = hooked(db, (n) => {
			if (n === 1) db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
			if (n === 2) stop.abort();
		});
		const r = await runExternalTurn({ ...base(db, a.assemble), stopSignal: stop.signal });
		expect(r).toEqual({ kind: "stopped", wakeId: null, take: null });
		expect(wakes(db)).toHaveLength(0);
	});

	it("logs a build refusal with IDs only, never the wake's text", async () => {
		const db = seed();
		const lines: string[] = [];
		await runExternalTurn({
			...base(db, assembler(db).assemble),
			maxPayloadBytes: 10,
			logger: { warn: (m, ctx) => lines.push(`${m} ${JSON.stringify(ctx)}`) },
		});
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("too_large");
		expect(lines[0]).toContain(ROUTE_ID);
		expect(lines[0]).not.toContain("hello");
	});

	it("a build refusal after a redirect fails with the reason", async () => {
		const db = seed();
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			maxPayloadBytes: 10,
			redirected: true,
			redirectedFrom: null,
		});
		expect(r).toEqual({
			kind: "failed",
			wakeId: null,
			routeId: ROUTE_ID,
			reason: "build_refused",
			buildRefusal: "too_large",
			take: null,
		});
	});
});

describe("runExternalTurn: guards (S2 review items 3, 4)", () => {
	it("the version gate after a redirect fails with version_gate, writing nothing", async () => {
		const db = seed();
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			gate: { hubSiteId: null, minVersion: null },
			redirected: true,
			redirectedFrom: null,
		});
		expect(r).toEqual({
			kind: "failed",
			wakeId: null,
			routeId: ROUTE_ID,
			reason: "version_gate",
			take: null,
		});
		expect(wakes(db)).toHaveLength(0);
	});

	it("a message turn given an owner records none", async () => {
		const db = seed();
		const s = script(db, ["result"]);
		try {
			const r = await runExternalTurn({
				...base(db, assembler(db).assemble, "message"),
				ownerId: "someone",
			});
			expect(r.kind).toBe("result");
			if (r.kind !== "result") return;
			expect(readExternalWakeSend(db, r.wakeId)?.owner_id).toBeNull();
		} finally {
			s.stop();
		}
	});

	it("a wake dead-lettered while queued ends withdrawn: redirect, dead_lettered", async () => {
		const db = seed();
		const run = runExternalTurn(base(db, assembler(db).assemble));
		await waitFor(() => wakes(db).length === 1);
		const wakeId = wakes(db)[0]?.wake_id ?? "";
		expect(withdrawExternalWake(db, wakeId, "test")).not.toBeNull();
		expect(wakes(db).map((w) => w.state)).toEqual(["withdrawn"]);
		expect(await run).toEqual({
			kind: "redirect",
			wakeId,
			routeId: ROUTE_ID,
			reason: "dead_lettered",
			take: wakeId,
		});
	});

	it("a wake dead-lettered while sending ends uncertain: interrupted, no redirect", async () => {
		const db = seed();
		const run = runExternalTurn(base(db, assembler(db).assemble));
		await waitFor(() => wakes(db).length === 1);
		const wakeId = wakes(db)[0]?.wake_id ?? "";
		db.run("UPDATE external_wake_sends SET state = 'sending'");
		withdrawExternalWake(db, wakeId, "test");
		expect(wakes(db).map((w) => w.state)).toEqual(["uncertain"]);
		expect(await run).toEqual({ kind: "interrupted", wakeId, take: wakeId });
		expect(wakes(db)).toHaveLength(1);
	});

	it("an unconfirmed stop ends interrupted, with no redirect", async () => {
		const db = seed();
		const stop = new AbortController();
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			requestStop: async () => false,
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		stop.abort();
		const r = await run;
		expect(r.kind).toBe("interrupted");
		expect(wakes(db).map((w) => w.state)).toEqual(["interrupted"]);
	});

	it("a result arriving after interrupted is dropped", async () => {
		const db = seed();
		const s = script(db, ["uncertain"]);
		try {
			const r = await runExternalTurn(base(db, assembler(db).assemble));
			expect(r.kind).toBe("interrupted");
			const wakeId = r.kind === "interrupted" ? r.wakeId : "";
			insertDurableWork(db, {
				id: "late",
				target_site_id: SITE,
				kind: "result",
				payload: JSON.stringify({
					wake_id: wakeId,
					turn_id: "t",
					status: "ok",
					final_message_id: "m1",
				}),
				idempotency_key: "response:late",
				ref_id: wakeId,
				source_site: ROUTE,
			});
			consumeExternalWakeAnswers(db, SITE, logger, wakeId);
			expect(wakes(db).map((w) => w.state)).toEqual(["interrupted"]);
		} finally {
			s.stop();
		}
	});
});

describe("ExternalWakeRouteWatch edges (S2 review item 4)", () => {
	const STALE = 300;
	const at = (ms: number) => new Date(ms).toISOString();

	it("no route host is live until the watch may judge, then not live", () => {
		const db = seed();
		const t0 = 1_000_000;
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		expect(w.leaderLive(null, t0)).toBe(true);
		expect(w.leaderLive(null, t0 + 100)).toBe(true);
		expect(w.leaderLive(null, t0 + 200)).toBe(true);
		expect(w.leaderLive(null, t0 + 300)).toBe(false);
	});

	it("when this host is the hub, its own stale row never blocks judging", () => {
		const db = seed();
		const t0 = 1_000_000;
		hostSeen(db, ROUTE, at(t0 - 10 * STALE));
		hostSeen(db, SITE, at(t0 - 10 * STALE), "hub");
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at) VALUES ('cluster_hub', 'hub', 'x')",
		);
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		for (const t of [t0, t0 + 100, t0 + 200]) expect(w.leaderLive(ROUTE, t)).toBe(true);
		expect(w.leaderLive(ROUTE, t0 + 300)).toBe(false);
	});

	it("the hub's view turning fresh before the route host starts a full new watching period", () => {
		const db = seed();
		const t0 = 1_000_000;
		hostSeen(db, ROUTE, at(t0 - 10 * STALE));
		hostSeen(db, HUB, at(t0 - 10 * STALE), "hub");
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at) VALUES ('cluster_hub', 'hub', 'x')",
		);
		const w = new ExternalWakeRouteWatch(db, SITE, STALE);
		for (let t = t0; t <= t0 + 1000; t += 100) expect(w.leaderLive(ROUTE, t)).toBe(true);
		// The hub's row is fresh from here on; the route host's stays stale.
		for (const t of [t0 + 1100, t0 + 1200, t0 + 1300]) {
			hostSeen(db, HUB, at(t), "hub");
			expect(w.leaderLive(ROUTE, t)).toBe(true);
		}
		hostSeen(db, HUB, at(t0 + 1400), "hub");
		expect(w.leaderLive(ROUTE, t0 + 1400)).toBe(false);
	});
});

describe("runExternalTurn adopts restart support (piece 13 step 9 S5a)", () => {
	const OWNER = "task-owner";
	/** A run that queued its wake and was released (this host went down): the record stays. */
	async function leftOver(
		db: Database,
		extra: Partial<Parameters<typeof runExternalTurn>[0]> = {},
	): Promise<string> {
		const release = new AbortController();
		const before = wakes(db).length;
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			releaseSignal: release.signal,
			...extra,
		});
		await waitFor(() => wakes(db).length > before);
		release.abort();
		expect((await run).kind).toBe("released");
		return wakes(db)[wakes(db).length - 1].wake_id;
	}
	const stateOf = (db: Database, id: string) => readExternalWakeSend(db, id)?.state;

	it("stores the run's deadline on a task wake and none on a message wake", async () => {
		const db = seed();
		const deadline = Date.now() + 60_000;
		const id = await leftOver(db, { deadline });
		expect(readExternalWakeSend(db, id)?.run_deadline_at).toBe(new Date(deadline).toISOString());
		const msg = await leftOver(db, { kind: "message", ownerId: null, deadline });
		expect(readExternalWakeSend(db, msg)?.run_deadline_at).toBeNull();
	});

	it("a task waits through the only_if_unstarted probe: a confirmed void ends interrupted", async () => {
		const db = seed();
		const release = new AbortController();
		let asked = 0;
		const run = runExternalTurn({
			...base(db, assembler(db).assemble),
			releaseSignal: release.signal,
			probe: async () => {
				asked++;
				return "void";
			},
			probeCheckMs: 5,
			probeEveryMs: 10,
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted', expires_at = ?", [
			new Date(Date.now() - 1000).toISOString(),
		]);
		// Fail-safe only: without the probe the wait never ends on its own.
		const guard = setTimeout(() => release.abort(), 3000);
		const r = await run;
		clearTimeout(guard);
		expect(r.kind).toBe("interrupted");
		expect(asked).toBeGreaterThanOrEqual(1);
		expect(wakes(db)).toHaveLength(1);
	});

	const RESUMED: Array<[Answer, string]> = [
		["result", "result"],
		["result_unsynced", "interrupted"],
		["refused", "redirect"],
		["stale", "result"],
		["erased", "erased"],
		["failed", "failed"],
		["uncertain", "interrupted"],
	];
	for (const [a, kind] of RESUMED) {
		it(`resumes an untaken wake answered ${a} as a fresh one would: ${kind}`, async () => {
			const db = seed();
			const old = await leftOver(db);
			answer(db, old, a);
			const b = assembler(db);
			const s = script(db, ["result"]);
			try {
				const r = await runExternalTurn(base(db, b.assemble));
				expect(r.kind).toBe(kind);
				expect(b.calls()).toBe(a === "stale" ? 1 : 0);
				expect(wakes(db)).toHaveLength(a === "stale" ? 2 : 1);
				expect(r.take).toBe(a === "stale" ? wakes(db)[1].wake_id : old);
				if (r.take) expect(markExternalWakeOutcomeTaken(db, r.take)).toBe(true);
				// Taken, and the stale one retired by the rebuild's queue: nothing to resume.
				expect(findRunExternalWake(db, "task", OWNER)).toBeNull();
			} finally {
				s.stop();
			}
		});
	}

	it("a resumed stale rebuilds once: a second stale fails, never a third wake", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "stale");
		const b = assembler(db);
		const s = script(db, ["stale", "result"]);
		try {
			const r = await runExternalTurn(base(db, b.assemble));
			expect(r).toMatchObject({ kind: "failed", reason: "stale" });
			expect(b.calls()).toBe(1);
			expect(wakes(db)).toHaveLength(2);
		} finally {
			s.stop();
		}
	});

	it("a resumed refusal redirects, and the redirected attempt builds instead of resuming it", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "refused");
		const first = await runExternalTurn(base(db, assembler(db).assemble));
		expect(first).toMatchObject({ kind: "redirect", reason: "refused", take: old });
		const b = assembler(db);
		const s = script(db, ["result"]);
		try {
			const second = await runExternalTurn({
				...base(db, b.assemble),
				redirected: true,
				redirectedFrom: first.take,
			});
			expect(second.kind).toBe("result");
			expect(b.calls()).toBe(1);
			expect(wakes(db)).toHaveLength(2);
			// The new queue retired the refused record: the run marks only its own.
			expect(stateOf(db, old)).toBe("refused");
			expect(markExternalWakeOutcomeTaken(db, old)).toBe(false);
		} finally {
			s.stop();
		}
	});

	it("a crash after a stale settled and before the rebuild queued resumes into one rebuild", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "stale");
		// The run crashes while assembling the rebuild: nothing queued.
		await expect(
			runExternalTurn(
				base(db, () => {
					throw new Error("crash");
				}),
			),
		).rejects.toThrow("crash");
		expect(wakes(db)).toHaveLength(1);
		const b = assembler(db);
		const s = script(db, ["result"]);
		try {
			const r = await runExternalTurn(base(db, b.assemble));
			expect(r.kind).toBe("result");
			expect(b.calls()).toBe(1);
			expect(wakes(db)).toHaveLength(2);
		} finally {
			s.stop();
		}
	});

	it("a crash after the rebuild queued resumes the rebuild, not the stale record", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "stale");
		const rebuilt = await leftOver(db);
		expect(rebuilt).not.toBe(old);
		const b = assembler(db);
		answer(db, rebuilt, "result");
		const r = await runExternalTurn(base(db, b.assemble));
		expect(r).toMatchObject({ kind: "result", take: rebuilt });
		expect(b.calls()).toBe(0);
		expect(wakes(db)).toHaveLength(2);
	});

	it("a stop that fired before the resume asks the route host once and ends stopped", async () => {
		const db = seed();
		const old = await leftOver(db);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		const stop = new AbortController();
		stop.abort();
		let asked = 0;
		const b = assembler(db);
		const r = await runExternalTurn({
			...base(db, b.assemble),
			stopSignal: stop.signal,
			requestStop: async () => {
				asked++;
				return true;
			},
		});
		expect(r).toMatchObject({ kind: "stopped", wakeId: old, take: old });
		expect(asked).toBe(1);
		expect(b.calls()).toBe(0);
		expect(wakes(db)).toHaveLength(1);
	});

	it("a settled answer wins over a stop that fired before the resume", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "result");
		const stop = new AbortController();
		stop.abort();
		let asked = 0;
		const r = await runExternalTurn({
			...base(db, assembler(db).assemble),
			stopSignal: stop.signal,
			requestStop: async () => {
				asked++;
				return true;
			},
		});
		expect(r).toMatchObject({ kind: "result", take: old });
		expect(asked).toBe(0);
	});

	it("a release before the resume leaves the record untouched and marks nothing", async () => {
		const db = seed();
		const old = await leftOver(db);
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		const release = new AbortController();
		release.abort();
		let asked = 0;
		const b = assembler(db);
		const r = await runExternalTurn({
			...base(db, b.assemble),
			releaseSignal: release.signal,
			requestStop: async () => {
				asked++;
				return true;
			},
		});
		expect(r).toEqual({ kind: "released", wakeId: old, take: null });
		expect(asked).toBe(0);
		expect(b.calls()).toBe(0);
		expect(stateOf(db, old)).toBe("accepted");
	});

	it("a stored limit that passed while down stops the resumed wake: timed_out, no send", async () => {
		const db = seed();
		const limit = Date.now() + 150;
		const old = await leftOver(db, { deadline: limit });
		db.run("UPDATE external_wake_sends SET state = 'accepted'");
		await waitFor(() => Date.now() > limit + 10);
		const b = assembler(db);
		const r = await runExternalTurn({ ...base(db, b.assemble), requestStop: async () => true });
		expect(r).toMatchObject({ kind: "timed_out", take: old });
		expect(b.calls()).toBe(0);
		expect(wakes(db)).toHaveLength(1);
	});

	it("a resumed stale past its stored limit ends timed_out without rebuilding", async () => {
		const db = seed();
		const limit = Date.now() + 150;
		const old = await leftOver(db, { deadline: limit });
		answer(db, old, "stale");
		await waitFor(() => Date.now() > limit + 10);
		const b = assembler(db);
		const r = await runExternalTurn(base(db, b.assemble));
		expect(r).toMatchObject({ kind: "timed_out", wakeId: old, take: old });
		expect(b.calls()).toBe(0);
		expect(wakes(db)).toHaveLength(1);
	});

	it("a release with a resumed stale settled marks nothing and keeps the stale record untaken", async () => {
		const db = seed();
		const old = await leftOver(db);
		answer(db, old, "stale");
		const release = new AbortController();
		release.abort();
		const b = assembler(db);
		const r = await runExternalTurn({ ...base(db, b.assemble), releaseSignal: release.signal });
		// The settled stale wins the wait; the release is then seen before the rebuild.
		expect(r).toEqual({ kind: "released", wakeId: old, take: null });
		expect(b.calls()).toBe(0);
		expect(readExternalWakeSend(db, old)?.outcome_taken_at).toBeNull();
		expect(findRunExternalWake(db, "task", OWNER)?.wake_id).toBe(old);
	});

	it("a resumed refusal names the stored route; a record from before route_id names none", async () => {
		const db = seed();
		const old = await leftOver(db);
		expect(readExternalWakeSend(db, old)?.route_id).toBe(ROUTE_ID);
		answer(db, old, "refused");
		const r = await runExternalTurn(base(db, assembler(db).assemble));
		expect(r).toMatchObject({ kind: "redirect", routeId: ROUTE_ID, take: old });
		const db2 = seed();
		const legacy = await leftOver(db2);
		db2.run("UPDATE external_wake_sends SET route_id = NULL");
		answer(db2, legacy, "failed");
		const f = await runExternalTurn(base(db2, assembler(db2).assemble));
		expect(f).toMatchObject({ kind: "failed", reason: "failed", routeId: null, take: legacy });
	});

	for (const kind of ["task", "aux"] as const) {
		it(`a redirected ${kind} attempt without redirectedFrom throws before queueing`, async () => {
			const db = seed();
			const old = await leftOver(db, { kind, ownerId: `${kind}-owner` });
			answer(db, old, "refused");
			const b = assembler(db);
			await expect(
				runExternalTurn({ ...base(db, b.assemble, kind), redirected: true }),
			).rejects.toThrow("redirectedFrom");
			expect(b.calls()).toBe(0);
			expect(wakes(db)).toHaveLength(1);
			expect(readExternalWakeSend(db, old)?.outcome_taken_at).toBeNull();
		});
	}

	it("a message turn never asks the only_if_unstarted probe", async () => {
		const db = seed();
		const release = new AbortController();
		let asked = 0;
		const run = runExternalTurn({
			...base(db, assembler(db).assemble, "message"),
			releaseSignal: release.signal,
			probe: async () => {
				asked++;
				return "void";
			},
			probeCheckMs: 5,
			probeEveryMs: 10,
		});
		await waitFor(() => wakes(db).length === 1);
		db.run("UPDATE external_wake_sends SET state = 'accepted', expires_at = ?", [
			new Date(Date.now() - 1000).toISOString(),
		]);
		await new Promise((r) => setTimeout(r, 150));
		release.abort();
		await run;
		expect(asked).toBe(0);
	});

	it("take names the wake to mark on fresh outcomes, null when nothing was queued", async () => {
		const db = seed();
		const gated = await runExternalTurn({
			...base(db, assembler(db).assemble),
			gate: { hubSiteId: null, minVersion: null },
		});
		expect(gated).toMatchObject({ kind: "redirect", take: null });
		const big = await runExternalTurn({ ...base(db, assembler(db).assemble), maxPayloadBytes: 10 });
		expect(big).toMatchObject({ kind: "redirect", take: null });
		// Stale, then the rebuild is refused: the stale record is the one to mark.
		const a = assembler(db);
		let n = 0;
		const s = script(db, ["stale"]);
		try {
			const r = await runExternalTurn(
				base(db, () => {
					const input = a.assemble();
					if (++n === 2) db.run("UPDATE messages SET content = 'edited' WHERE id = 'm1'");
					return input;
				}),
			);
			expect(r).toMatchObject({ kind: "redirect", buildRefusal: "history_changed" });
			expect(r.take).toBe(wakes(db)[0].wake_id);
		} finally {
			s.stop();
		}
	});

	it("no order of restart, answer, stop and rebuild sends a turn twice", async () => {
		for (const a of ANSWERS) {
			for (const stopFirst of [false, true]) {
				const db = seed();
				const old = await leftOver(db);
				answer(db, old, a);
				// A second restart before anything else happened.
				const release = new AbortController();
				release.abort();
				await runExternalTurn({
					...base(db, assembler(db).assemble),
					releaseSignal: release.signal,
				});
				const stop = new AbortController();
				if (stopFirst) stop.abort();
				const s = script(db, ["stale", "result"]);
				try {
					await runExternalTurn({
						...base(db, assembler(db).assemble),
						stopSignal: stop.signal,
						requestStop: async () => true,
					});
					const expected = a === "stale" && !stopFirst ? 2 : 1;
					expect({ a, stopFirst, sent: wakes(db).length }).toEqual({
						a,
						stopFirst,
						sent: expected,
					});
				} finally {
					s.stop();
				}
			}
		}
	});
});

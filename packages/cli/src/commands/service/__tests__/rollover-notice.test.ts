import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonRolloverOutcome } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	checkRolloverNotice,
	createRolloverNoticeWatcher,
	daemonRolloverHandoffPath,
	formatRolloverNotice,
	type RolloverDelivery,
	type RolloverHandoff,
	type RolloverNotice,
	type RolloverNoticeDeps,
	readHandoffFile,
	writeHandoffFile,
} from "../rollover-notice";

const STARTED = "2026-12-10T08:00:00.000Z";

function handoff(overrides: Partial<RolloverHandoff> = {}): RolloverHandoff {
	return {
		id: "h-1",
		thread_id: "thread-1",
		user_id: "user-1",
		previous_version: "0.0.299",
		previous_commit: "old1234",
		target_version: "0.0.300",
		target_commit: "new5678",
		started_at: STARTED,
		handled_at: null,
		disposition: null,
		disposition_reason: null,
		...overrides,
	};
}

function outcome(overrides: Partial<DaemonRolloverOutcome> = {}): DaemonRolloverOutcome {
	return {
		version: "0.0.300",
		ok: true,
		error: null,
		finished_at: "2026-12-10T08:05:00.000Z",
		...overrides,
	};
}

interface Harness {
	deps: RolloverNoticeDeps;
	stored: { handoff: RolloverHandoff | null; outcome: DaemonRolloverOutcome | null };
	delivered: RolloverNotice[];
	logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }>;
	timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
	clock: { now: number };
	/** Runs the next pending timer. */
	fire: () => void;
}

function harness(
	initial: { handoff?: RolloverHandoff | null; outcome?: DaemonRolloverOutcome | null } = {},
	deliver: (notice: RolloverNotice) => RolloverDelivery = () => ({ delivered: true }),
): Harness {
	const h: Harness = {
		stored: { handoff: initial.handoff ?? null, outcome: initial.outcome ?? null },
		delivered: [],
		logs: [],
		timers: [],
		clock: { now: Date.parse("2026-12-10T08:06:00.000Z") },
		fire: () => {
			const next = h.timers.find((t) => !t.cleared);
			if (!next) throw new Error("no pending timer");
			next.cleared = true;
			next.fn();
		},
		deps: undefined as unknown as RolloverNoticeDeps,
	};
	h.deps = {
		readHandoff: () => h.stored.handoff,
		writeHandoff: (next) => {
			h.stored.handoff = next;
		},
		readOutcome: () => h.stored.outcome,
		deliver: (notice) => {
			h.delivered.push(notice);
			return deliver(notice);
		},
		commit: () => "new5678",
		now: () => new Date(h.clock.now),
		log: (level, message, meta) => h.logs.push({ level, message, meta }),
		setTimer: (fn, ms) => {
			const timer = { fn, ms, cleared: false };
			h.timers.push(timer);
			return timer;
		},
		clearTimer: (handle) => {
			(handle as { cleared: boolean }).cleared = true;
		},
	};
	return h;
}

describe("rollover completion notice (#577)", () => {
	describe("checkRolloverNotice", () => {
		it("is idle with no handoff, and with an already-handled one", () => {
			expect(checkRolloverNotice(harness().deps)).toBe("idle");
			const handled = harness({
				handoff: handoff({ handled_at: STARTED, disposition: "delivered" }),
				outcome: outcome(),
			});
			expect(checkRolloverNotice(handled.deps)).toBe("idle");
			expect(handled.delivered).toEqual([]);
		});

		it("stays pending until the outcome is written", () => {
			const h = harness({ handoff: handoff() });
			expect(checkRolloverNotice(h.deps)).toBe("pending");
			expect(h.delivered).toEqual([]);
			expect(h.stored.handoff?.handled_at).toBeNull();
		});

		it("ignores an outcome older than the handoff", () => {
			const h = harness({
				handoff: handoff(),
				outcome: outcome({ finished_at: "2026-12-09T00:00:00.000Z" }),
			});
			expect(checkRolloverNotice(h.deps)).toBe("pending");
			expect(h.delivered).toEqual([]);
		});

		it("delivers a success once with version, commit, ok, and finished_at, then marks it handled", () => {
			const h = harness({ handoff: handoff(), outcome: outcome() });
			expect(checkRolloverNotice(h.deps)).toBe("handled");
			expect(h.delivered).toHaveLength(1);
			const notice = h.delivered[0] as RolloverNotice;
			expect(notice.commit).toBe("new5678");
			expect(notice.outcome).toEqual(outcome());
			expect(notice.text).toContain("finished: ok");
			expect(notice.text).toContain("0.0.300");
			expect(notice.text).toContain("new5678");
			expect(notice.text).toContain("2026-12-10T08:05:00.000Z");
			expect(h.stored.handoff).toMatchObject({
				handled_at: "2026-12-10T08:06:00.000Z",
				disposition: "delivered",
				disposition_reason: null,
			});

			// A later restart reads the handled handoff and stays quiet.
			expect(checkRolloverNotice(h.deps)).toBe("idle");
			expect(h.delivered).toHaveLength(1);
		});

		it("delivers a rollback with the error", () => {
			const h = harness({
				handoff: handoff(),
				outcome: outcome({ ok: false, error: "the new daemon exited" }),
			});
			expect(checkRolloverNotice(h.deps)).toBe("handled");
			const text = h.delivered[0]?.text ?? "";
			expect(text).toContain("rolled back");
			expect(text).toContain("Error: the new daemon exited");
		});

		it("drops the notice when the thread is ineligible and never retries", () => {
			const h = harness({ handoff: handoff(), outcome: outcome() }, () => ({
				delivered: false,
				reason: "thread thread-1 not found or deleted",
			}));
			expect(checkRolloverNotice(h.deps)).toBe("handled");
			expect(h.stored.handoff).toMatchObject({
				disposition: "discarded",
				disposition_reason: "thread thread-1 not found or deleted",
			});
			expect(checkRolloverNotice(h.deps)).toBe("idle");
			expect(h.delivered).toHaveLength(1);
			expect(h.logs.some((l) => l.level === "warn")).toBe(true);
		});

		it("treats a throwing delivery as a discard", () => {
			const h = harness({ handoff: handoff(), outcome: outcome() }, () => {
				throw new Error("db closed");
			});
			expect(checkRolloverNotice(h.deps)).toBe("handled");
			expect(h.stored.handoff?.disposition).toBe("discarded");
			expect(h.stored.handoff?.disposition_reason).toContain("db closed");
		});

		it("expires a handoff whose outcome never arrives", () => {
			const h = harness({ handoff: handoff() });
			h.clock.now = Date.parse(STARTED) + 60_000;
			expect(checkRolloverNotice(h.deps, 60_000)).toBe("handled");
			expect(h.stored.handoff?.disposition).toBe("expired");
			expect(h.delivered).toEqual([]);
		});

		it("accepts an undated outcome, since the rollover clears the old one first", () => {
			const h = harness({ handoff: handoff(), outcome: outcome({ finished_at: "" }) });
			expect(checkRolloverNotice(h.deps)).toBe("handled");
			expect(h.delivered[0]?.text).toContain("Finished at unknown");
		});
	});

	describe("watcher", () => {
		it("polls until the post-boot outcome lands, then stops", () => {
			const h = harness({ handoff: handoff() });
			const watcher = createRolloverNoticeWatcher(h.deps, { pollIntervalMs: 50 });
			watcher.start();
			expect(h.timers).toHaveLength(1);
			expect(h.timers[0]?.ms).toBe(50);
			// start() while a poll is pending does not stack another timer.
			watcher.start();
			expect(h.timers).toHaveLength(1);

			h.fire();
			expect(h.timers).toHaveLength(2);
			h.stored.outcome = outcome();
			h.fire();
			expect(h.delivered).toHaveLength(1);
			expect(h.timers.every((t) => t.cleared)).toBe(true);
		});

		it("does nothing at boot without a handoff, and can be started again later", () => {
			const h = harness();
			const watcher = createRolloverNoticeWatcher(h.deps);
			watcher.start();
			expect(h.timers).toEqual([]);
			h.stored.handoff = handoff();
			h.stored.outcome = outcome({ ok: false, error: "preflight failed" });
			watcher.start();
			expect(h.delivered).toHaveLength(1);
		});

		it("stop() cancels a pending poll", () => {
			const h = harness({ handoff: handoff() });
			const watcher = createRolloverNoticeWatcher(h.deps);
			watcher.start();
			watcher.stop();
			expect(h.timers[0]?.cleared).toBe(true);
		});

		it("keeps polling after a check throws", () => {
			const h = harness({ handoff: handoff() });
			h.deps.readOutcome = () => {
				throw new Error("EIO");
			};
			createRolloverNoticeWatcher(h.deps).start();
			expect(h.timers).toHaveLength(1);
			expect(h.logs.some((l) => l.message.includes("check failed"))).toBe(true);
		});
	});

	describe("handoff file", () => {
		let dir: string;
		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "bound-rollover-notice-"));
		});
		afterEach(() => cleanupTmpDirSync(dir));

		it("round-trips through an atomic write", () => {
			const path = daemonRolloverHandoffPath(dir);
			expect(readHandoffFile(path)).toBeNull();
			writeHandoffFile(path, handoff({ disposition: "expired", handled_at: STARTED }));
			expect(existsSync(`${path}.tmp`)).toBe(false);
			expect(readHandoffFile(path)).toEqual(
				handoff({ disposition: "expired", handled_at: STARTED }),
			);
		});

		it("rejects malformed and incomplete files", () => {
			const path = daemonRolloverHandoffPath(dir);
			writeFileSync(path, "{not json");
			expect(readHandoffFile(path)).toBeNull();
			writeFileSync(path, JSON.stringify({ id: "x", started_at: STARTED }));
			expect(readHandoffFile(path)).toBeNull();
			writeFileSync(path, "null");
			expect(readHandoffFile(path)).toBeNull();
			writeFileSync(
				path,
				JSON.stringify({ id: "x", thread_id: "t", started_at: STARTED, disposition: "bogus" }),
			);
			expect(readHandoffFile(path)).toMatchObject({
				user_id: null,
				previous_commit: "unknown",
				disposition: null,
			});
		});
	});

	it("names the target build without a commit when --version printed none", () => {
		const text = formatRolloverNotice(handoff({ target_commit: null }), outcome(), "c");
		expect(text).toContain("bound 0.0.300 is installed");
	});
});

describe("rollover notice client grace (#606)", () => {
	it("waits for a boundless client to reattach within the grace window", () => {
		const h = harness({ handoff: handoff(), outcome: outcome() });
		let attached = false;
		const deps = { ...h.deps, awaitingClient: () => !attached };
		// 60s after the 08:05 outcome: still inside the default grace window.
		h.clock.now = Date.parse("2026-12-10T08:05:30.000Z");
		expect(checkRolloverNotice(deps)).toBe("pending");
		expect(h.delivered).toEqual([]);
		attached = true;
		expect(checkRolloverNotice(deps)).toBe("handled");
		expect(h.delivered).toHaveLength(1);
		expect(h.stored.handoff?.disposition).toBe("delivered");
	});

	it("delivers anyway once the grace window passes with no client", () => {
		const h = harness({ handoff: handoff(), outcome: outcome() });
		const deps = { ...h.deps, awaitingClient: () => true };
		h.clock.now = Date.parse("2026-12-10T08:05:10.000Z");
		expect(checkRolloverNotice(deps, undefined, 5_000)).toBe("handled");
		expect(h.delivered).toHaveLength(1);
		expect(h.logs.some((l) => l.message.includes("no client reattached"))).toBe(true);
	});

	it("the watcher keeps polling through the grace window", () => {
		const h = harness({ handoff: handoff(), outcome: outcome() });
		let attached = false;
		h.clock.now = Date.parse("2026-12-10T08:05:01.000Z");
		const watcher = createRolloverNoticeWatcher(
			{ ...h.deps, awaitingClient: () => !attached },
			{ pollIntervalMs: 50 },
		);
		watcher.start();
		expect(h.delivered).toEqual([]);
		attached = true;
		h.fire();
		expect(h.delivered).toHaveLength(1);
		watcher.stop();
	});
});

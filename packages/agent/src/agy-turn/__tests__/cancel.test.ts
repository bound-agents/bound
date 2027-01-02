/**
 * Cancelling an external turn and killing what it started
 * (2026-12-29-antigravity-external-turns.md R-ET160 to R-ET164).
 */
import { describe, expect, it } from "bun:test";
import {
	AGY_CANCEL_INTERVAL_MS,
	AGY_CANCEL_KILL_AFTER_MS,
	AGY_RESTART_RETRY_MAX_MS,
	AGY_RESTART_RETRY_MS,
	AgyKillGate,
	AgyNamespaceTaintedError,
	cancelAgyTurn,
} from "../cancel";
import { FakeTimers, flush } from "./fake-timers";

function deferred() {
	let resolve!: () => void;
	let reject!: (e: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("cancelAgyTurn (R-ET160)", () => {
	function setup() {
		const timers = new FakeTimers();
		const prompt = deferred();
		const cancels: number[] = [];
		const kills: number[] = [];
		let outcome: string | null = null;
		const run = cancelAgyTurn({
			timers,
			resolved: prompt.promise,
			sendCancel: () => {
				cancels.push(timers.t);
			},
			killHarness: async () => {
				kills.push(timers.t);
			},
		}).then((o) => {
			outcome = o;
		});
		return { timers, prompt, cancels, kills, run, outcome: () => outcome };
	}

	it("sends session/cancel every 250 ms until the prompt resolves", async () => {
		const { timers, prompt, cancels, kills, run, outcome } = setup();
		await timers.advance(900);
		prompt.resolve();
		await run;
		await timers.advance(10_000);
		expect(cancels).toEqual([0, 250, 500, 750]);
		expect(kills).toEqual([]);
		expect(outcome()).toBe("resolved");
		expect(timers.count).toBe(0);
		expect(AGY_CANCEL_INTERVAL_MS).toBe(250);
	});

	it("kills the harness when the prompt has not resolved after 5 seconds, and sends no more", async () => {
		const { timers, cancels, kills, run, outcome } = setup();
		await timers.advance(AGY_CANCEL_KILL_AFTER_MS - 1);
		expect(kills).toEqual([]);
		await timers.advance(1);
		await run;
		expect(kills).toEqual([5_000]);
		expect(cancels).toHaveLength(20);
		expect(cancels.at(-1)).toBe(4_750);
		await timers.advance(5_000);
		expect(cancels).toHaveLength(20);
		expect(outcome()).toBe("killed");
		expect(AGY_CANCEL_KILL_AFTER_MS).toBe(5_000);
	});

	it("counts a prompt that rejects, as when the harness exits, as resolved", async () => {
		const { timers, prompt, kills, run, outcome } = setup();
		await timers.advance(300);
		prompt.reject(new Error("exited"));
		await run;
		expect(kills).toEqual([]);
		expect(outcome()).toBe("resolved");
	});

	it("keeps its cadence when a cancel fails to send", async () => {
		const timers = new FakeTimers();
		let sent = 0;
		const run = cancelAgyTurn({
			timers,
			resolved: new Promise(() => {}),
			sendCancel: () => {
				sent++;
				if (sent % 2) throw new Error("closed pipe");
				return Promise.reject(new Error("closed pipe"));
			},
			killHarness: async () => {},
		});
		await timers.advance(AGY_CANCEL_KILL_AFTER_MS);
		expect(await run).toBe("killed");
		expect(sent).toBe(20);
	});
});

describe("AgyKillGate (R-ET161 to R-ET164)", () => {
	function setup(opts: { openPrompts?: number; restartFails?: boolean } = {}) {
		let open = opts.openPrompts ?? 0;
		let restartFails = opts.restartFails ?? false;
		const restarts: number[] = [];
		const gate = new AgyKillGate({
			openPrompts: () => open,
			restartGuest: async () => {
				restarts.push(restarts.length + 1);
				if (restartFails) throw new Error("restart failed");
			},
		});
		const procs = (gone: boolean | "kill-throws" | "confirm-throws") => {
			const calls: string[] = [];
			return {
				calls,
				kill: async () => {
					calls.push("kill");
					if (gone === "kill-throws") throw new Error("kill failed");
				},
				confirmGone: async () => {
					calls.push("confirm");
					if (gone === "confirm-throws") throw new Error("probe failed");
					return gone === true;
				},
			};
		};
		return {
			gate,
			procs,
			restarts,
			setOpen: (n: number) => {
				open = n;
			},
			setRestartFails: (v: boolean) => {
				restartFails = v;
			},
		};
	}

	it("kills nothing when a turn completes: its commands keep running (R-ET162)", async () => {
		const { gate, procs } = setup();
		const p = procs(true);
		expect(await gate.endTurn("run-a", "completed", p)).toEqual({ killed: false, confirmed: true });
		expect(p.calls).toEqual([]);
		expect(() => gate.assertMayStart("run-a")).not.toThrow();
	});

	for (const end of ["cancelled", "failed"] as const) {
		it(`kills every process of a ${end} turn and confirms they are gone (R-ET161)`, async () => {
			const { gate, procs, restarts } = setup();
			const p = procs(true);
			expect(await gate.endTurn("run-a", end, p)).toEqual({ killed: true, confirmed: true });
			expect(p.calls).toEqual(["kill", "confirm"]);
			expect(gate.isTainted("run-a")).toBe(false);
			expect(gate.guestRestartPending).toBe(false);
			expect(restarts).toEqual([]);
		});
	}

	for (const gone of [false, "kill-throws", "confirm-throws"] as const) {
		it(`starts no harness for the thread when the kill is unconfirmed (${gone}) (R-ET164)`, async () => {
			const { gate, procs } = setup({ openPrompts: 1 });
			expect(await gate.endTurn("run-a", "failed", procs(gone))).toEqual({
				killed: true,
				confirmed: false,
			});
			expect(gate.isTainted("run-a")).toBe(true);
			expect(() => gate.assertMayStart("run-a")).toThrow(AgyNamespaceTaintedError);
			expect(() => gate.assertMayStart("run-b")).not.toThrow();
			expect(gate.guestRestartPending).toBe(true);
		});
	}

	it("restarts the guest only once no prompt is open in it, then lifts the taint", async () => {
		const { gate, procs, restarts, setOpen } = setup({ openPrompts: 2 });
		await gate.endTurn("run-a", "cancelled", procs(false));
		expect(restarts).toEqual([]);
		setOpen(1);
		await gate.promptClosed();
		expect(restarts).toEqual([]);
		setOpen(0);
		await gate.promptClosed();
		expect(restarts).toEqual([1]);
		expect(gate.isTainted("run-a")).toBe(false);
		expect(gate.guestRestartPending).toBe(false);
		await gate.promptClosed();
		expect(restarts).toEqual([1]);
	});

	it("restarts at once when no prompt is open", async () => {
		const { gate, procs, restarts } = setup({ openPrompts: 0 });
		await gate.endTurn("run-a", "cancelled", procs(false));
		expect(restarts).toEqual([1]);
		expect(gate.isTainted("run-a")).toBe(false);
	});

	it("keeps the taint after a failed restart and tries again", async () => {
		const { gate, procs, restarts, setRestartFails } = setup({ restartFails: true });
		await gate.endTurn("run-a", "cancelled", procs(false));
		expect(restarts).toEqual([1]);
		expect(gate.isTainted("run-a")).toBe(true);
		expect(gate.guestRestartPending).toBe(true);
		setRestartFails(false);
		await gate.promptClosed();
		expect(restarts).toEqual([1, 2]);
		expect(gate.isTainted("run-a")).toBe(false);
	});

	it("retries a failed restart on a backoff timer when no prompt opens or closes (R-ET164)", async () => {
		const timers = new FakeTimers();
		let failures = 2;
		const at: number[] = [];
		const gate = new AgyKillGate({
			timers,
			openPrompts: () => 0,
			restartGuest: async () => {
				at.push(timers.t);
				if (failures-- > 0) throw new Error("restart failed");
			},
		});
		await gate.endTurn("run-a", "failed", { kill: async () => {}, confirmGone: async () => false });
		expect(at).toEqual([0]);
		expect(() => gate.assertMayStart("run-a")).toThrow(AgyNamespaceTaintedError);
		await timers.advance(AGY_RESTART_RETRY_MS - 1);
		expect(at).toEqual([0]);
		await timers.advance(1);
		expect(at).toEqual([0, 1_000]);
		expect(gate.isTainted("run-a")).toBe(true);
		await timers.advance(2_000);
		expect(at).toEqual([0, 1_000, 3_000]);
		expect(() => gate.assertMayStart("run-a")).not.toThrow();
		expect(gate.guestRestartPending).toBe(false);
		expect(timers.count).toBe(0);
		await timers.advance(60_000);
		expect(at).toHaveLength(3);
		expect(AGY_RESTART_RETRY_MS).toBe(1_000);
		expect(AGY_RESTART_RETRY_MAX_MS).toBe(30_000);
	});

	it("doubles the retry delay up to 30 seconds and dispose clears the armed retry", async () => {
		const timers = new FakeTimers();
		const at: number[] = [];
		const gate = new AgyKillGate({
			timers,
			openPrompts: () => 0,
			restartGuest: async () => {
				at.push(timers.t);
				throw new Error("restart failed");
			},
		});
		await gate.endTurn("run-a", "failed", { kill: async () => {}, confirmGone: async () => false });
		await timers.advance(1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 30_000 + 30_000);
		const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0));
		expect(gaps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
		expect(timers.count).toBe(1);
		gate.dispose();
		expect(timers.count).toBe(0);
		await timers.advance(120_000);
		expect(at).toHaveLength(8);
	});

	it("keeps a taint that arrives during a restart for the next restart", async () => {
		let release!: () => void;
		let open = 0;
		let restarts = 0;
		const gate = new AgyKillGate({
			openPrompts: () => open,
			restartGuest: () => {
				restarts++;
				return restarts === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
			},
		});
		const bad = { kill: async () => {}, confirmGone: async () => false };
		const first = gate.endTurn("run-a", "failed", bad);
		await flush();
		open = 1;
		await gate.endTurn("run-b", "failed", bad);
		release();
		await first;
		expect(gate.isTainted("run-a")).toBe(false);
		expect(gate.isTainted("run-b")).toBe(true);
		expect(gate.guestRestartPending).toBe(true);
		open = 0;
		await gate.promptClosed();
		expect(restarts).toBe(2);
		expect(gate.isTainted("run-b")).toBe(false);
	});
});

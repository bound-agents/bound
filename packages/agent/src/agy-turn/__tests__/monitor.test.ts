/**
 * Heartbeat and silence of an external turn
 * (2026-12-29-antigravity-external-turns.md R-ET151 to R-ET154).
 */
import { describe, expect, it } from "bun:test";
import { DEFAULT_SILENCE_TIMEOUT_MS } from "@bound/loop";
import {
	AGY_HEARTBEAT_MS,
	type AgyTurnHeartbeat,
	AgyTurnMonitor,
	type AgyTurnMonitorOptions,
	type AgyTurnWorkKind,
} from "../monitor";
import { FakeTimers } from "./fake-timers";

const LIMIT = 60_000;

function setup(over: Partial<AgyTurnMonitorOptions> = {}) {
	const timers = new FakeTimers();
	const beats: Array<AgyTurnHeartbeat & { at: number }> = [];
	const silences: Array<{ at: number; silentMs: number }> = [];
	const monitor = new AgyTurnMonitor({
		timers,
		silenceLimitMs: LIMIT,
		onHeartbeat: (beat) => beats.push({ ...beat, at: timers.t }),
		onSilence: (silentMs) => silences.push({ at: timers.t, silentMs }),
		...over,
	});
	return { timers, beats, silences, monitor };
}

describe("AgyTurnMonitor heartbeat (R-ET151, R-ET152)", () => {
	it("beats every 30 seconds while a prompt is open", async () => {
		const { timers, beats, monitor } = setup({ silenceLimitMs: 10 * 60_000 });
		await timers.advance(AGY_HEARTBEAT_MS * 2);
		expect(beats).toEqual([]);
		monitor.promptOpened();
		await timers.advance(AGY_HEARTBEAT_MS - 1);
		expect(beats).toHaveLength(0);
		await timers.advance(1);
		expect(beats).toHaveLength(1);
		await timers.advance(AGY_HEARTBEAT_MS * 2);
		expect(beats.map((b) => b.at - AGY_HEARTBEAT_MS * 2)).toEqual([
			AGY_HEARTBEAT_MS,
			AGY_HEARTBEAT_MS * 2,
			AGY_HEARTBEAT_MS * 3,
		]);
		expect(AGY_HEARTBEAT_MS).toBe(30_000);
	});

	it("reports the time since the harness's last message and the running work", async () => {
		const { timers, beats, monitor } = setup({ silenceLimitMs: 10 * 60_000 });
		monitor.promptOpened();
		await timers.advance(10_000);
		monitor.message();
		monitor.workStarted("tool", "t1");
		await timers.advance(20_000);
		expect(beats).toEqual([{ at: 30_000, sinceLastMessageMs: 20_000, running: 1 }]);
		expect(monitor.sinceLastMessageMs()).toBe(20_000);
	});

	it("stops beating once no prompt is open, and resumes with the next", async () => {
		const { timers, beats, monitor } = setup({ silenceLimitMs: 10 * 60_000 });
		monitor.promptOpened();
		monitor.promptOpened();
		await timers.advance(AGY_HEARTBEAT_MS);
		monitor.promptResolved();
		await timers.advance(AGY_HEARTBEAT_MS);
		expect(beats).toHaveLength(2);
		monitor.promptResolved();
		await timers.advance(AGY_HEARTBEAT_MS * 3);
		expect(beats).toHaveLength(2);
		monitor.promptOpened();
		await timers.advance(AGY_HEARTBEAT_MS);
		expect(beats).toHaveLength(3);
	});

	it("stops beating when the harness ends", async () => {
		const { timers, beats, monitor } = setup({ silenceLimitMs: 10 * 60_000 });
		monitor.promptOpened();
		monitor.harnessEnded();
		await timers.advance(AGY_HEARTBEAT_MS * 3);
		expect(beats).toEqual([]);
		expect(timers.count).toBe(0);
	});
});

describe("AgyTurnMonitor silence (R-ET153, R-ET154)", () => {
	it("fails the route at the silence limit after the last message", async () => {
		const { timers, silences, monitor } = setup();
		monitor.promptOpened();
		await timers.advance(20_000);
		monitor.message();
		await timers.advance(LIMIT - 1);
		expect(silences).toEqual([]);
		await timers.advance(1);
		expect(silences).toEqual([{ at: 20_000 + LIMIT, silentMs: LIMIT }]);
		expect(monitor.failed).toBe(true);
	});

	it("uses a native turn's silence limit by default", async () => {
		const { timers, silences, monitor } = setup({ silenceLimitMs: undefined });
		monitor.promptOpened();
		await timers.advance(DEFAULT_SILENCE_TIMEOUT_MS - 1);
		expect(silences).toEqual([]);
		await timers.advance(1);
		expect(silences).toHaveLength(1);
	});

	for (const kind of ["tool", "background", "timer"] as AgyTurnWorkKind[]) {
		it(`does not fail while a ${kind} runs, and counts silence again from its end`, async () => {
			const { timers, silences, monitor } = setup();
			monitor.promptOpened();
			await timers.advance(10_000);
			monitor.workStarted(kind, "w1");
			await timers.advance(LIMIT * 5);
			expect(silences).toEqual([]);
			monitor.workEnded(kind, "w1");
			await timers.advance(LIMIT - 1);
			expect(silences).toEqual([]);
			await timers.advance(1);
			expect(silences).toHaveLength(1);
		});
	}

	it("waits for every running piece of work, not the first to end", async () => {
		const { timers, silences, monitor } = setup();
		monitor.promptOpened();
		monitor.workStarted("tool", "a");
		monitor.workStarted("background", "b");
		monitor.workEnded("tool", "a");
		await timers.advance(LIMIT * 3);
		expect(silences).toEqual([]);
		monitor.workEnded("background", "b");
		await timers.advance(LIMIT);
		expect(silences).toHaveLength(1);
	});

	it("ignores the end of work it never saw start", async () => {
		const { timers, silences, monitor } = setup();
		monitor.promptOpened();
		await timers.advance(LIMIT / 2);
		monitor.workEnded("tool", "ghost");
		await timers.advance(LIMIT / 2);
		expect(silences).toHaveLength(1);
	});

	it("keeps no silence limit while no prompt is open", async () => {
		const { timers, silences } = setup();
		await timers.advance(LIMIT * 3);
		expect(silences).toEqual([]);
	});

	it("fails once, then beats no more", async () => {
		const { timers, beats, silences, monitor } = setup({ silenceLimitMs: AGY_HEARTBEAT_MS + 1 });
		monitor.promptOpened();
		await timers.advance(AGY_HEARTBEAT_MS * 5);
		expect(silences).toHaveLength(1);
		expect(beats).toHaveLength(1);
		monitor.message();
		await timers.advance(AGY_HEARTBEAT_MS * 5);
		expect(silences).toHaveLength(1);
		expect(beats).toHaveLength(1);
	});
});

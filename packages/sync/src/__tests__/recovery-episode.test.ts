import { expect, test } from "bun:test";
import { RECOVERY_EPISODE_MS, startRecoveryEpisode } from "../recovery-episode.js";

async function fixture() {
	let now = 0;
	let passes = 0;
	let current = true;
	const statuses: string[] = [];
	const timers = new Set<{ at: number; run: () => void }>();
	const episode = startRecoveryEpisode({
		current: () => current,
		runPass: () => passes++,
		finish: (status) => statuses.push(status),
		now: () => now,
		schedule(run, ms) {
			const timer = { at: now + ms, run };
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
	});
	await Promise.resolve();
	return {
		episode,
		statuses,
		timers,
		get passes() {
			return passes;
		},
		advance(ms: number) {
			const through = now + ms;
			for (;;) {
				const timer = [...timers].sort((a, b) => a.at - b.at)[0];
				if (!timer || timer.at > through) break;
				now = timer.at;
				timers.delete(timer);
				timer.run();
			}
			now = through;
		},
		invalidate() {
			current = false;
			episode.stop();
		},
	};
}

test("three mismatches end the episode and cancel all timers", async () => {
	const f = await fixture();
	expect(f.passes).toBe(1);
	f.episode.result("proof-digest-mismatch");
	f.advance(999);
	expect(f.passes).toBe(1);
	f.advance(1);
	expect(f.passes).toBe(2);
	f.episode.result("proof-digest-mismatch");
	f.advance(2_000);
	expect(f.passes).toBe(3);
	f.episode.result("proof-digest-mismatch");
	expect(f.statuses).toEqual(["proof-digest-mismatch"]);
	expect(f.timers.size).toBe(0);
});

test("aggregate proof deadline excludes other peers' admission waits", async () => {
	const f = await fixture();
	f.episode.proving();
	f.advance(RECOVERY_EPISODE_MS - 100);
	f.episode.admissionWaiting(true);
	f.advance(10 * RECOVERY_EPISODE_MS);
	expect(f.statuses).toEqual([]);
	f.episode.admissionWaiting(false);
	f.advance(99);
	expect(f.statuses).toEqual([]);
	f.advance(1);
	expect(f.statuses).toEqual(["proof-timeout"]);
	expect(f.timers.size).toBe(0);
});

test("disconnect between passes prevents a new pass and clears the deadline", async () => {
	const f = await fixture();
	f.episode.result("proof-digest-mismatch");
	f.invalidate();
	f.advance(RECOVERY_EPISODE_MS);
	expect(f.passes).toBe(1);
	expect(f.statuses).toEqual([]);
	expect(f.timers.size).toBe(0);
});

test("non-mismatch failures never retry and acceptance cannot be inferred", async () => {
	for (const status of [
		"proof-refused",
		"proof-blocked",
		"proof-local-deadline",
		"row-too-large",
		"accepted",
	] as const) {
		const f = await fixture();
		f.episode.result(status);
		f.advance(RECOVERY_EPISODE_MS);
		expect(f.passes).toBe(1);
		expect(f.statuses).toEqual([status]);
		expect(f.timers.size).toBe(0);
	}
});

test("one transfer pass can make steady page progress beyond fifteen minutes, then stalls finitely", async () => {
	const f = await fixture();
	for (let page = 0; page < 40; page++) {
		f.advance(30_000);
		f.episode.progress();
	}
	expect(f.passes).toBe(1);
	expect(f.statuses).toEqual([]);
	f.advance(RECOVERY_EPISODE_MS);
	expect(f.statuses).toEqual(["timeout"]);
	expect(f.timers.size).toBe(0);
});

test("old hub sequence refusal preserves the preceding proof mismatch", async () => {
	const f = await fixture();
	f.episode.result("proof-digest-mismatch");
	f.advance(1_000);
	f.episode.result("invalid-sequence");
	expect(f.statuses).toEqual(["proof-digest-mismatch"]);
	expect(f.timers.size).toBe(0);
});

test("busy admission has a generous cumulative bound despite repeated polling", async () => {
	const f = await fixture();
	for (let hour = 0; hour < 25; hour++) {
		f.episode.admissionWaiting(true);
		f.advance(60 * 60_000);
		f.episode.admissionWaiting(false);
	}
	expect(f.statuses).toEqual(["proof-timeout"]);
	expect(f.timers.size).toBe(0);
});

for (const kind of ["empty incomplete", "one-row"] as const) {
	test(`endless ${kind} applied pages exhaust the cumulative transfer budget`, async () => {
		const f = await fixture();
		for (let minute = 0; minute < 7 * 24 * 60 + 1; minute++) {
			f.advance(60_000);
			f.episode.progress();
		}
		expect(f.statuses).toEqual(["timeout"]);
		expect(f.timers.size).toBe(0);
	});
}

test("a long honest empty-page run still completes", async () => {
	const f = await fixture();
	for (let page = 0; page < 100_000; page++) {
		f.advance(1_000);
		f.episode.progress();
	}
	expect(f.statuses).toEqual([]);
	f.episode.proving();
	f.episode.result("accepted");
	expect(f.statuses).toEqual(["accepted"]);
});

test("busy poll round trips are refunded to active time and charged to admission", async () => {
	const f = await fixture();
	f.episode.proving();
	for (let poll = 0; poll < 100; poll++) {
		f.episode.admissionWaiting(false);
		f.episode.requesting();
		f.advance(10_000);
		f.episode.admissionWaiting(true);
		f.advance(2_000);
	}
	expect(f.statuses).toEqual([]);
	f.episode.admissionWaiting(false);
	f.advance(RECOVERY_EPISODE_MS - 1);
	expect(f.statuses).toEqual([]);
	f.advance(1);
	expect(f.statuses).toEqual(["proof-timeout"]);
});

test("invalid sequence after an applied page in a repeated pass keeps its own diagnosis", async () => {
	const f = await fixture();
	f.episode.result("proof-digest-mismatch");
	f.advance(1_000);
	f.episode.progress();
	f.episode.result("invalid-sequence");
	expect(f.statuses).toEqual(["invalid-sequence"]);
});

test("cumulative work is not refreshed by proof or a new pass", async () => {
	const f = await fixture();
	for (let minute = 0; minute < 7 * 24 * 60 - 2; minute++) {
		f.advance(60_000);
		f.episode.progress();
	}
	f.episode.proving();
	f.episode.result("proof-digest-mismatch");
	f.advance(1_000);
	f.advance(119_000);
	expect(f.statuses).toEqual(["timeout"]);
});

test("busy round trips exhaust admission even when active time is fully restored", async () => {
	const f = await fixture();
	for (let poll = 0; poll < 7_200; poll++) {
		f.episode.admissionWaiting(false);
		f.episode.requesting();
		f.advance(10_000);
		f.episode.admissionWaiting(true);
		f.advance(2_000);
	}
	expect(f.statuses).toEqual(["proof-timeout"]);
	expect(f.timers.size).toBe(0);
});

test("invalid sequence in the initial pass never impersonates a mismatch", async () => {
	const f = await fixture();
	f.episode.result("invalid-sequence");
	expect(f.statuses).toEqual(["invalid-sequence"]);
});

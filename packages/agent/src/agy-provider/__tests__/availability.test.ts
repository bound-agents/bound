import { describe, expect, it } from "bun:test";
import { AGY_RELEASE } from "@bound/llm";
import { AGY_QUOTA_POLL_MS, AgyQuotaPoller, verifyAgyBinary } from "../availability";

const ARM = AGY_RELEASE.arches["linux-arm64"].binarySha512;
const res = (stdout: string, exitCode = 0) => ({ stdout, stderr: "", exitCode });

function execWith(uname: string, sha: string, shaExit = 0, unameExit = 0) {
	const seen: string[] = [];
	return {
		seen,
		exec: async (command: string) => {
			seen.push(command);
			if (command.startsWith("uname")) {
				return unameExit === 0
					? res(`${uname}\n`)
					: { stdout: "", stderr: "uname: not found\n", exitCode: unameExit };
			}
			return res(`${sha}  /opt/agy/antigravity\n`, shaExit);
		},
	};
}

describe("binary check before the provider is available (R-ET26)", () => {
	it("is available when the digest matches the declared one for the guest's arch", async () => {
		const e = execWith("aarch64", ARM);
		expect(await verifyAgyBinary(e.exec)).toEqual({ available: true });
		expect(e.seen.some((c) => c.includes("sha512sum") && c.includes("/opt/agy/antigravity"))).toBe(
			true,
		);
	});
	it("is unavailable with a reason on a mismatch, a missing binary, or an unknown arch", async () => {
		const bad = await verifyAgyBinary(execWith("aarch64", "0".repeat(128)).exec);
		expect(bad).toMatchObject({ available: false });
		if (!bad.available) expect(bad.reason).toContain("does not match");
		const missing = await verifyAgyBinary(execWith("aarch64", ARM, 1).exec);
		expect(missing.available).toBe(false);
		if (!missing.available) expect(missing.reason).toContain("could not be read");
		const arch = await verifyAgyBinary(execWith("riscv64", ARM).exec);
		expect(arch.available).toBe(false);
		const x64 = await verifyAgyBinary(execWith("x86_64", ARM).exec);
		expect(x64.available).toBe(false);
	});
	it("a failing uname says so, not that the arch is undeclared", async () => {
		const r = await verifyAgyBinary(execWith("", ARM, 0, 127).exec);
		expect(r).toEqual({
			available: false,
			reason: "could not read the guest's architecture (uname exit 127): uname: not found",
			transient: true,
		});
	});
	it("a failing exec is unavailable and transient, not a throw", async () => {
		const r = await verifyAgyBinary(async () => {
			throw new Error("guest gone");
		});
		expect(r).toEqual({
			available: false,
			reason: "could not check the agy binary: guest gone",
			transient: true,
		});
	});
	it("a digest mismatch is not transient", async () => {
		const bad = await verifyAgyBinary(execWith("aarch64", "0".repeat(128)).exec);
		expect(bad).not.toHaveProperty("transient");
	});
});

class Timers {
	t = 0;
	next = 1;
	pending = new Map<number, { at: number; fn: () => void }>();
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number) => {
		const id = this.next++;
		this.pending.set(id, { at: this.t + ms, fn });
		return id;
	};
	clearTimeout = (h: unknown) => {
		this.pending.delete(h as number);
	};
	async advance(ms: number) {
		for (let i = 0; i < 20; i++) await Promise.resolve();
		const end = this.t + ms;
		for (;;) {
			const due = [...this.pending.entries()]
				.filter(([, p]) => p.at <= end)
				.sort((a, b) => a[1].at - b[1].at)[0];
			if (!due) break;
			this.pending.delete(due[0]);
			this.t = due[1].at;
			due[1].fn();
			for (let i = 0; i < 20; i++) await Promise.resolve();
		}
		this.t = end;
		for (let i = 0; i < 20; i++) await Promise.resolve();
	}
}

const USAGE = (fiveHour: number) =>
	JSON.stringify({
		command: {
			data: {
				groups: [
					{
						name: "Gemini Models",
						description: "Models within this group: Gemini Neon",
						buckets: [
							{
								id: "g5",
								window: "5h",
								remaining_fraction: fiveHour,
								reset_time: "1970-01-01T01:00:00Z",
							},
						],
					},
				],
			},
		},
	});
const MODELS = [
	{
		modelId: "gemini-4-neon-high",
		name: "Gemini Neon (High)",
		family: "Gemini Neon",
		level: "High",
	},
];

function setup(opts: { inUse?: () => boolean; usage?: () => Promise<string> } = {}) {
	const timers = new Timers();
	const reads: number[] = [];
	const limited: [string, number][] = [];
	let answer = USAGE(0);
	const poller = new AgyQuotaPoller({
		timers,
		inUse: opts.inUse ?? (() => true),
		models: () => MODELS,
		readUsage:
			opts.usage ??
			(async () => {
				reads.push(timers.t);
				return answer;
			}),
		reportRateLimited: (id, until) => limited.push([id, until]),
	});
	return { timers, reads, limited, poller, set: (s: string) => (answer = s) };
}

describe("quota polling (R-ET28, R-ET29)", () => {
	it("reads at least every 5 minutes while routes are in use", async () => {
		expect(AGY_QUOTA_POLL_MS).toBe(5 * 60_000);
		const s = setup();
		s.poller.start();
		await s.timers.advance(AGY_QUOTA_POLL_MS * 2);
		expect(s.reads).toEqual([0, AGY_QUOTA_POLL_MS, AGY_QUOTA_POLL_MS * 2]);
		s.poller.stop();
		await s.timers.advance(AGY_QUOTA_POLL_MS * 2);
		expect(s.reads).toHaveLength(3);
		// A failure after stop reads once but does not resume the period.
		s.poller.onFailure();
		await s.timers.advance(AGY_QUOTA_POLL_MS * 3);
		expect(s.reads).toHaveLength(4);
	});
	it("reports a spent model as rate limited until its reset", async () => {
		const s = setup();
		await s.poller.poll();
		expect(s.limited).toEqual([["gemini-4-neon-high", 3_600_000]]);
		s.set(USAGE(0.5));
		await s.poller.poll();
		expect(s.limited).toHaveLength(1);
	});
	it("a failure reads at once, and overlapping triggers share one read", async () => {
		const s = setup();
		s.poller.start();
		await s.timers.advance(60_000);
		s.poller.onFailure();
		s.poller.onFailure();
		await s.timers.advance(0);
		expect(s.reads).toEqual([0, 60_000]);
		// The next periodic read is 5 minutes after the last one.
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(s.reads).toEqual([0, 60_000, 60_000 + AGY_QUOTA_POLL_MS]);
		s.poller.stop();
	});
	it("a failure during a periodic read reads once more right after it", async () => {
		const s = setup();
		let finish!: (v: string) => void;
		const answers: (() => Promise<string>)[] = [
			() => new Promise<string>((r) => (finish = r)),
			async () => USAGE(0),
		];
		let n = 0;
		const poller = new AgyQuotaPoller({
			timers: s.timers,
			inUse: () => true,
			models: () => MODELS,
			readUsage: () => {
				const next = answers[n++] ?? (async () => USAGE(0.5));
				return next();
			},
			reportRateLimited: (id, until) => s.limited.push([id, until]),
		});
		const first = poller.poll();
		poller.onFailure();
		poller.onFailure();
		expect(n).toBe(1);
		finish(USAGE(0.5));
		await first;
		await s.timers.advance(0);
		expect(n).toBe(2);
		expect(s.limited).toEqual([["gemini-4-neon-high", 3_600_000]]);
		await s.timers.advance(0);
		expect(n).toBe(2);
		poller.stop();
	});
	it("skips periodic reads while no route is in use, but a failure still reads", async () => {
		let used = false;
		const s = setup({ inUse: () => used });
		s.poller.start();
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(s.reads).toEqual([]);
		s.poller.onFailure();
		await s.timers.advance(0);
		expect(s.reads).toHaveLength(1);
		used = true;
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(s.reads).toHaveLength(2);
		s.poller.stop();
	});
	it("starts periodic reads once routes come into use, with no failure in between", async () => {
		let used = false;
		const s = setup({ inUse: () => used });
		s.poller.start();
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(s.reads).toEqual([]);
		used = true;
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(s.reads).toEqual([AGY_QUOTA_POLL_MS * 2]);
		s.poller.stop();
	});
	it("an unreadable reading reports nothing and keeps polling", async () => {
		let n = 0;
		const s = setup({
			usage: async () => {
				n++;
				if (n === 1) throw new Error("agy failed");
				return "not json";
			},
		});
		s.poller.start();
		await s.timers.advance(AGY_QUOTA_POLL_MS);
		expect(n).toBe(2);
		expect(s.limited).toEqual([]);
		s.poller.stop();
	});
});

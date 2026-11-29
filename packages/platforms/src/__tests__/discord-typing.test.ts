import { afterEach, describe, expect, it } from "bun:test";
import type { Logger } from "@bound/shared";
import { createTypingTracker, type TypingTracker } from "../connectors/discord-typing";

const debugLines: Array<{ msg: string; ctx: unknown }> = [];
const logger: Logger = {
	debug: (msg: string, ctx?: unknown) => {
		debugLines.push({ msg, ctx });
	},
	info: () => {},
	warn: () => {},
	error: () => {},
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeClient(opts: { reject?: Set<string>; missing?: Set<string> } = {}) {
	const pulses: string[] = [];
	return {
		pulses,
		channels: {
			fetch: async (channelId: string) => {
				if (opts.missing?.has(channelId)) return null;
				return {
					sendTyping: async () => {
						pulses.push(channelId);
						if (opts.reject?.has(channelId)) throw new Error("Missing Permissions");
					},
				};
			},
		},
	};
}

describe("createTypingTracker", () => {
	let tracker: TypingTracker | null = null;

	afterEach(() => {
		tracker?.stopAll();
		tracker = null;
		debugLines.length = 0;
	});

	it("pulses immediately on start, then on every refresh", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 20, capMs: 10_000 });
		tracker.start("ch-1");
		await sleep(1);
		expect(client.pulses).toEqual(["ch-1"]);
		expect(tracker.isActive("ch-1")).toBe(true);

		await sleep(70);
		expect(client.pulses.length).toBeGreaterThanOrEqual(3);
		expect(client.pulses.every((c) => c === "ch-1")).toBe(true);
	});

	it("start is idempotent: one lease, one immediate pulse", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 1_000, capMs: 10_000 });
		tracker.start("ch-1");
		tracker.start("ch-1");
		tracker.start("ch-1");
		await sleep(5);
		expect(client.pulses).toEqual(["ch-1"]);
	});

	it("stop ends refreshes", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 15, capMs: 10_000 });
		tracker.start("ch-1");
		await sleep(1);
		tracker.stop("ch-1");
		expect(tracker.isActive("ch-1")).toBe(false);
		const count = client.pulses.length;
		await sleep(50);
		expect(client.pulses.length).toBe(count);
		// Stopping an unknown channel is a no-op.
		tracker.stop("ch-unknown");
	});

	it("the cap ends a lease no idle ever stopped", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 10, capMs: 40 });
		tracker.start("ch-1");
		await sleep(70);
		expect(tracker.isActive("ch-1")).toBe(false);
		const count = client.pulses.length;
		await sleep(30);
		expect(client.pulses.length).toBe(count);
	});

	it("a repeated start extends the cap deadline", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 1_000, capMs: 50 });
		tracker.start("ch-1");
		await sleep(30);
		tracker.start("ch-1");
		await sleep(30);
		// 60 ms since the first start, but only 30 ms since the extension.
		expect(tracker.isActive("ch-1")).toBe(true);
		await sleep(40);
		expect(tracker.isActive("ch-1")).toBe(false);
	});

	it("a rejected pulse logs at debug and ends the lease", async () => {
		const client = fakeClient({ reject: new Set(["ch-denied"]) });
		tracker = createTypingTracker(client, logger, { refreshMs: 10, capMs: 10_000 });
		tracker.start("ch-denied");
		await sleep(5);
		expect(tracker.isActive("ch-denied")).toBe(false);
		expect(debugLines.some((l) => l.msg.includes("sendTyping failed"))).toBe(true);
		await sleep(30);
		expect(client.pulses).toEqual(["ch-denied"]);
	});

	it("a channel without sendTyping ends the lease", async () => {
		const client = fakeClient({ missing: new Set(["ch-gone"]) });
		tracker = createTypingTracker(client, logger, { refreshMs: 10, capMs: 10_000 });
		tracker.start("ch-gone");
		await sleep(5);
		expect(tracker.isActive("ch-gone")).toBe(false);
	});

	it("a stale failing pulse does not end a newer lease", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let calls = 0;
		const client = {
			channels: {
				fetch: async () => ({
					sendTyping: async () => {
						calls++;
						if (calls === 1) {
							await gate;
							throw new Error("late failure");
						}
					},
				}),
			},
		};
		tracker = createTypingTracker(client, logger, { refreshMs: 1_000, capMs: 10_000 });
		tracker.start("ch-1");
		tracker.stop("ch-1");
		tracker.start("ch-1");
		release();
		await sleep(5);
		expect(tracker.isActive("ch-1")).toBe(true);
	});

	it("stopAll ends every lease; leases are per channel", async () => {
		const client = fakeClient();
		tracker = createTypingTracker(client, logger, { refreshMs: 1_000 });
		tracker.start("ch-1");
		tracker.start("ch-2");
		await sleep(2);
		expect(client.pulses.sort()).toEqual(["ch-1", "ch-2"]);
		tracker.stop("ch-1");
		expect(tracker.isActive("ch-1")).toBe(false);
		expect(tracker.isActive("ch-2")).toBe(true);
		tracker.stopAll();
		expect(tracker.isActive("ch-2")).toBe(false);
	});
});

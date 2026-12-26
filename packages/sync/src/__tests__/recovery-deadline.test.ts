import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { verifyRecoverySnapshot } from "../recovery-state.js";
import { verifyRecoveryState } from "../recovery-verification.js";
import { completeRecoveryJob, extendRecoveryDeadline } from "../recovery-verification-worker.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

const fixture = fileURLToPath(new URL("./fixtures/recovery-deadline-worker.ts", import.meta.url));
const claimFixture = fileURLToPath(
	new URL("./fixtures/recovery-watchdog-claim.ts", import.meta.url),
);
const WAL_RELEASED = { busy: 0, log: 0, checkpointed: 0 };

function fixtureCommand(mode: string, ready: string) {
	return { cmd: [process.execPath, fixture, mode, ready], env: process.env };
}

async function waitForFile(path: string) {
	const until = performance.now() + 15_000;
	while (!existsSync(path) && performance.now() < until) await Bun.sleep(5);
	expect(existsSync(path)).toBe(true);
}

/** Finds the verifier's timers by callback. Their delays depend on how long spawn took. */
function watchTimers() {
	const real = globalThis.setTimeout;
	const callbacks = new Map<string, () => void>();
	const hook = spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
		callbacks.set(callback.name, callback as () => void);
		return real(callback, ms, ...args);
	});
	return { callbacks, [Symbol.dispose]: () => hook.mockRestore() };
}

for (const [mode, blocked] of [
	["healthy", true],
	["slow", false],
	["sqlite", false],
	["sqlite", true],
] as const) {
	test(`deadline ownership: ${mode}, parent blocked=${blocked}`, async () => {
		using wal = recoveryWalFixture();
		using db = wal.open("deadline");
		const ready = `${db.filename}.ready`;
		const expected = verifyRecoverySnapshot(db.filename, {});
		const controller = new AbortController();
		using timers = watchTimers();
		const spawn = Bun.spawn;
		const hook = spyOn(Bun, "spawn").mockImplementation(
			(options: Parameters<typeof Bun.spawn>[0]) => {
				const ipc = options.ipc;
				return spawn({
					...options,
					ipc: (reply, child) => {
						ipc?.(reply, child);
						if (blocked && typeof reply === "string" && reply.includes('"kind":"budget"')) {
							// Twice the budget, so the watchdog has reported even on a loaded host.
							Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000);
							// Force the backstop ahead of exit/stdout delivery, independent of
							// the runtime's ready-callback order after parent resume.
							const expire = timers.callbacks.get("expire");
							expect(expire).toBeDefined();
							expire?.();
						}
					},
				});
			},
		);
		const outcome = verifyRecoveryState(
			db.filename,
			{ timeoutMs: 2_000, signal: controller.signal },
			fixtureCommand(mode, ready),
		).then(
			(proof) => ({ proof }),
			(error) => ({ error }),
		);
		try {
			await waitForFile(ready);
			const result = await outcome;
			if (mode === "healthy") expect(result).toEqual({ proof: expected });
			else expect(result).toMatchObject({ error: { code: "deadline-exceeded" } });
			expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual(WAL_RELEASED);
			hook.mockRestore();
			expect(await verifyRecoveryState(db.filename)).toEqual(expected);
		} finally {
			hook.mockRestore();
			controller.abort();
			await outcome;
		}
	}, 30_000);
}

/** Runs one attempt for a peer with a gap, as the daemon does, and returns what it stored. */
async function attempt(mode: string, timeoutMs?: number, onReady?: () => void) {
	using wal = recoveryWalFixture();
	using db = wal.open("attempt");
	db.run("INSERT INTO sync_recovery_obligations VALUES ('spoke', 'a', 'b')");
	const ready = `${db.filename}.ready`;
	const outcome = verifyRecoveryState(
		db.filename,
		{ timeoutMs, peerSiteId: "spoke", isPeerCurrent: () => true },
		fixtureCommand(mode, ready),
	).then(
		() => "proof",
		(error) => error.code as string,
	);
	if (onReady) {
		await waitForFile(ready);
		onReady();
	}
	const code = await outcome;
	expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual(WAL_RELEASED);
	expect(db.query("SELECT * FROM sync_recovery_obligations").all()).toHaveLength(1);
	const stored = db
		.query<{ reason: string }, []>("SELECT reason FROM sync_recovery_verification_failures")
		.all()
		.map((row) => row.reason);
	return { code, stored };
}

test("a verifier stuck before page metadata reports its own timeout to an idle parent", async () => {
	expect(await attempt("no-metadata")).toEqual({
		code: "deadline-exceeded",
		stored: ["deadline-exceeded"],
	});
}, 40_000);

test("slow process startup does not turn a real overrun into parent-stalled", async () => {
	expect(await attempt("slow-start", 2_000)).toEqual({
		code: "deadline-exceeded",
		stored: ["deadline-exceeded"],
	});
}, 30_000);

test("slow process startup does not consume a healthy verifier's budget", async () => {
	expect(await attempt("slow-start-healthy", 2_000)).toEqual({ code: "proof", stored: [] });
}, 30_000);

test("a worker that never becomes ready has its own bound and stays retryable", async () => {
	using timers = watchTimers();
	expect(
		await attempt("never-ready", undefined, () => timers.callbacks.get("expireStartup")?.()),
	).toEqual({ code: "startup-timeout", stored: ["read-failed"] });
}, 30_000);

test.each([
	["wall-step", "a forward wall-clock step"],
	["suspend", "a suspended process"],
])(
	"%s: %s is retryable and never stored as a verifier timeout",
	async (mode) => {
		expect(await attempt(mode, 60_000)).toEqual({ code: "clock-expired", stored: [] });
	},
	30_000,
);

const SLOTS = 4 * BigInt64Array.BYTES_PER_ELEMENT;

// Slots: monotonic deadline, wall deadline, last watchdog tick, whether the process was suspended.
test.each([
	["in time", [1_000n, 5_000n, 990n, 0n], 999, 4_999, undefined],
	["monotonic overrun", [1_000n, 5_000n, 990n, 0n], 1_000, 4_999, "deadline-exceeded"],
	["both clocks overrun", [1_000n, 5_000n, 990n, 0n], 1_000, 5_000, "deadline-exceeded"],
	["wall step only", [1_000n, 5_000n, 990n, 0n], 999, 5_000, "clock-expired"],
	["resumed before a tick", [1_000n, 5_000n, 500n, 0n], 2_500, 6_500, "clock-expired"],
	["suspended earlier", [1_000n, 5_000n, 990n, 1n], 1_000, 5_000, "clock-expired"],
] as const)("worker completion: %s", (_name, slots, monotonic, wall, expired) => {
	const deadline = new BigInt64Array(new SharedArrayBuffer(SLOTS));
	deadline.set(slots);
	const reply = { kind: "read-failed" } as const;
	expect(completeRecoveryJob(deadline, reply, () => ({ monotonic, wall }))).toEqual(
		expired ? { kind: expired } : reply,
	);
	expect(deadline[0]).toBe(0n);
});

test("only one side can claim the final result", () => {
	const deadline = new BigInt64Array(new SharedArrayBuffer(SLOTS));
	const reply = { kind: "read-failed" } as const;
	const clock = { monotonic: 999, wall: 4_999 };
	deadline.set([1_000n, 5_000n, 990n, 0n]);
	expect(completeRecoveryJob(deadline, reply, () => clock)).toEqual(reply);
	expect(completeRecoveryJob(deadline, reply, () => clock)).toBeUndefined();
	// The watchdog claims between this side's read of the deadline and its own claim.
	deadline.set([1_000n, 5_000n, 990n, 0n]);
	expect(
		completeRecoveryJob(deadline, reply, () => {
			deadline[0] = -1n;
			return clock;
		}),
	).toBeUndefined();
	expect(deadline[0]).toBe(-1n);
});

test("extending the budget cannot overwrite a watchdog claim", () => {
	const deadline = new BigInt64Array(new SharedArrayBuffer(SLOTS));
	deadline.set([1_000n, 5_000n, 990n, 0n]);
	expect(extendRecoveryDeadline(deadline, 2_000, 6_000)).toBe(true);
	expect([...deadline]).toEqual([2_000n, 6_000n, 990n, 0n]);
	// The watchdog claims after the extension has read the live deadline.
	const store = Atomics.store;
	using _claim = spyOn(Atomics, "store").mockImplementation(((
		...args: Parameters<typeof Atomics.store>
	) => {
		deadline[0] = -1n;
		return store(...args);
	}) as typeof Atomics.store);
	expect(extendRecoveryDeadline(deadline, 3_000, 7_000)).toBe(false);
	expect(deadline[0]).toBe(-1n);
	expect(extendRecoveryDeadline(deadline, 3_000, 7_000)).toBe(false);
	expect(completeRecoveryJob(deadline, { kind: "read-failed" })).toBeUndefined();
});

test("a failing final-result pipe settles the attempt as a crash", async () => {
	using wal = recoveryWalFixture();
	using db = wal.open("pipe");
	const spawn = Bun.spawn;
	using _hook = spyOn(Bun, "spawn").mockImplementation(
		(options: Parameters<typeof Bun.spawn>[0]) => {
			const child = spawn(options);
			// Both the read and the later cancel reject on an errored stream.
			const broken = new ReadableStream({
				start: (stream) => stream.error(new Error("pipe failed")),
			});
			Object.defineProperty(child, "stdout", { get: () => broken });
			return child;
		},
	);
	const outcome = await verifyRecoveryState(
		db.filename,
		{},
		{
			cmd: [process.execPath, "-e", ""],
			env: process.env,
		},
	).catch((error) => error);
	expect(outcome).toMatchObject({ code: "worker-crashed" });
	// An unhandled rejection from the cleanup surfaces on a later turn.
	await new Promise((resolve) => setImmediate(resolve));
});

test("the watchdog does not report over a result that claimed the deadline first", async () => {
	const child = Bun.spawn({
		cmd: [process.execPath, claimFixture],
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	try {
		expect(await new Response(child.stdout).text()).toBe("survived");
		expect(await child.exited).toBe(0);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
}, 30_000);

test("a parent-only stop is retryable and cannot store an operator-reset timeout", async () => {
	using wal = recoveryWalFixture();
	using db = wal.open("backstop");
	db.run("INSERT INTO sync_recovery_obligations VALUES ('spoke', 'a', 'b')");
	const worker = fileURLToPath(new URL("./fixtures/recovery-worker.ts", import.meta.url));
	const outcome = await verifyRecoveryState(
		db.filename,
		{
			timeoutMs: 500,
			peerSiteId: "spoke",
			isPeerCurrent: () => true,
		},
		{ cmd: [process.execPath, worker, "block"], env: process.env },
	).catch((error) => error);
	expect(outcome).toMatchObject({ code: "parent-stalled" });
	expect(db.query("SELECT * FROM sync_recovery_verification_failures").all()).toEqual([]);
	expect(db.query("SELECT * FROM sync_recovery_obligations").all()).toHaveLength(1);
	expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual(WAL_RELEASED);
}, 25_000);

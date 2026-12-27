/**
 * A platform intake turn reports its thread's activity like any other run
 * (#985): it shows the thread as busy while its loop works, every exit ends it,
 * and with a scheduled run on the same thread only the last to end reports idle.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	type ExecutorRunPolicy,
	insertRow,
	startThreadRun,
	ThreadExecutor,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const SITE = "intake-site";
const THREAD = "platform-thread";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface LoopConfig {
	abortSignal?: AbortSignal;
}
type Run = (config: LoopConfig, run: number) => Promise<Record<string, unknown>>;

describe("platform intake thread status (#985)", () => {
	let db: Database;
	let bus: TypedEventEmitter;
	let executor: ThreadExecutor;
	let processor: RelayProcessor;
	let statuses: string[];
	let runs: number;
	let onRun: Run;

	const addThread = (id: string, agentId: string | null = null): void => {
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id,
				user_id: "u",
				interface: "discord",
				host_origin: "h",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
				agent_id: agentId,
			},
			SITE,
		);
	};

	const useExecutor = (policy?: ExecutorRunPolicy): void => {
		executor = new ThreadExecutor(db, logger);
		processor.setThreadExecutor(executor, policy);
	};

	const intake = (threadId = THREAD): Promise<void> =>
		(
			processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
		).runLocalThreadLoop({
			threadId,
			messageId: randomUUID(),
			userId: "platform:discord",
			platform: "discord",
		});

	/** A run that stays live until `finish` is called. */
	const heldRun = (): (() => void) => {
		let finish = () => {};
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		onRun = async () => {
			await held;
			return { yielded: false };
		};
		return () => finish();
	};

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		bus = new TypedEventEmitter();
		statuses = [];
		runs = 0;
		onRun = async () => ({ yielded: false });
		bus.on("status:forward", ({ thread_id, status }) => {
			if (thread_id === THREAD) statuses.push(status);
		});
		addThread(THREAD);
		processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
			logger,
			bus,
			{ siteId: SITE, hostName: "h", config: { modelBackends: { backends: [] } } } as never,
			undefined,
			new Map(),
			((config: LoopConfig) => ({ run: () => onRun(config, ++runs) })) as never,
		);
		useExecutor();
	});

	afterEach(() => {
		executor.stop();
		db.close();
	});

	it("shows the thread as busy while the turn works, then idle", async () => {
		const finish = heldRun();
		const done = intake();
		await waitFor(() => runs === 1);
		expect(statuses).toEqual(["thinking"]);
		finish();
		await done;
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("stays busy when a scheduled run ends first", async () => {
		const finish = heldRun();
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		const done = intake();
		await waitFor(() => runs === 1);
		scheduled.end();
		expect(statuses).not.toContain("idle");
		finish();
		await done;
		expect(statuses).toEqual(["thinking", "thinking", "idle"]);
	});

	it("leaves the idle to a scheduled run that ends last", async () => {
		const finish = heldRun();
		const done = intake();
		await waitFor(() => runs === 1);
		const scheduled = startThreadRun(db, bus, THREAD);
		scheduled.thinking();
		finish();
		await done;
		expect(statuses).toEqual(["thinking", "thinking"]);
		scheduled.end();
		expect(statuses).toEqual(["thinking", "thinking", "idle"]);
	});

	it("goes idle when the loop throws or returns an error", async () => {
		onRun = async () => {
			throw new Error("loop failed");
		};
		await intake();
		onRun = async () => ({ yielded: false, error: "loop failed" });
		await intake();
		expect(statuses).toEqual(["thinking", "idle", "thinking", "idle"]);
	});

	it("stays busy across a yield, and says so again for the next batch", async () => {
		onRun = async (_config, run) => ({ yielded: run === 1 });
		await intake();
		expect(runs).toBe(2);
		expect(statuses).toEqual(["thinking", "thinking", "idle"]);
	});

	it("goes idle when nothing is left to claim after a yield", async () => {
		onRun = async () => {
			db.run("DELETE FROM durable_work");
			return { yielded: true };
		};
		await intake();
		expect(runs).toBe(1);
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("goes idle when a drain stops a yielded turn from being claimed again", async () => {
		onRun = async () => {
			executor.beginDrain();
			return { yielded: true };
		};
		await intake();
		expect(runs).toBe(1);
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("goes idle when a yielded turn cannot release its claims and the executor stops", async () => {
		db.run(
			"CREATE TRIGGER refuse_release BEFORE UPDATE ON durable_work WHEN NEW.claim_state = 'pending' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		onRun = async () => ({ yielded: true });
		await intake();
		executor.stop();
		expect(runs).toBe(1);
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("goes idle after a timeout, and again after the retry", async () => {
		useExecutor({ runTimeoutMs: 25 });
		onRun = async ({ abortSignal }, run) => {
			if (run === 1) {
				await new Promise<void>((resolve) =>
					abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
				);
			}
			return { yielded: false };
		};
		await intake();
		await waitFor(() => runs === 2 && !executor.isActive(THREAD));
		await waitFor(() => statuses.length >= 4);
		expect(statuses).toEqual(["thinking", "idle", "thinking", "idle"]);
	});

	it("goes idle when the inactivity watchdog aborts the loop", async () => {
		processor.setIntakeInactivityTimeoutMs(20);
		onRun = async ({ abortSignal }) => {
			await new Promise<void>((resolve) =>
				abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			throw abortSignal?.reason;
		};
		await intake();
		expect(statuses).toEqual(["thinking", "idle"]);
	});

	it("reports nothing for a start that is refused", async () => {
		addThread("aux-thread", "agent-1");
		const seen: string[] = [];
		bus.on("status:forward", ({ thread_id }) => seen.push(thread_id));
		await intake("aux-thread");
		await intake("missing-thread");
		executor.beginDrain();
		await intake();
		expect(runs).toBe(0);
		expect(seen).toEqual([]);
	});

	it("does not end a live turn when a second message finds the thread locked", async () => {
		const finish = heldRun();
		const first = intake();
		await waitFor(() => runs === 1);
		await intake();
		expect(statuses).toEqual(["thinking"]);
		finish();
		await first;
		expect(statuses.at(-1)).toBe("idle");
	});

	it("reports the run without an executor too", async () => {
		processor.setThreadExecutor(null as never);
		await intake();
		onRun = async () => {
			throw new Error("loop failed");
		};
		await expect(intake()).rejects.toThrow("loop failed");
		expect(statuses).toEqual(["thinking", "idle", "thinking", "idle"]);
	});
});

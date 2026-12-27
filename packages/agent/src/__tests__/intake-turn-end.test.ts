/**
 * #1002: a platform intake turn can take a client's prompt, so it reports how it ended
 * as an ordinary turn does. Each case drives the relay processor's intake run through a
 * real `ThreadExecutor`; only the loop is a fake.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	applyMetricsSchema,
	applySchema,
	enqueueMessage,
	enqueueNotification,
	findTurnState,
	hasPending,
	insertRow,
	ThreadExecutor,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { RelayProcessor } from "../relay-processor";

const SITE = "intake-site";
const THREAD = "platform-thread";
const PROMPT = { client_id: "editor", client_seq: 1 };
const logger = { debug() {}, info() {}, warn() {}, error() {} };

type Run = (run: number) => Promise<Record<string, unknown>>;

describe("how a platform intake turn ends (#1002)", () => {
	let db: Database;
	let executor: ThreadExecutor;
	let processor: RelayProcessor;
	let frames: string[];
	let runs: number;
	let onRun: Run;

	const sendPrompt = () => enqueueMessage(db, "prompt", THREAD, PROMPT);
	const intake = (): Promise<void> =>
		(
			processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
		).runLocalThreadLoop({
			threadId: THREAD,
			messageId: randomUUID(),
			userId: "platform:discord",
			platform: "discord",
		});

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		frames = [];
		runs = 0;
		const eventBus = new TypedEventEmitter();
		eventBus.on("turn:started", () => frames.push("started"));
		eventBus.on("turn:ended", ({ outcome, error }) => {
			frames.push(error === undefined ? outcome : `${outcome}: ${error}`);
		});
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: THREAD,
				user_id: "u",
				interface: "discord",
				host_origin: "h",
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			},
			SITE,
		);
		processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
			logger,
			eventBus,
			{ siteId: SITE, hostName: "h", config: { modelBackends: { backends: [] } } } as never,
			undefined,
			new Map(),
			(() => ({ run: () => onRun(++runs) })) as never,
		);
		executor = new ThreadExecutor(db, logger, { eventBus });
		processor.setThreadExecutor(executor);
	});

	afterEach(() => {
		executor.stop();
		db.close();
	});

	const fail = (error: unknown) => async () => {
		throw error;
	};
	const endings: Array<[string, () => Promise<Record<string, unknown>>, string]> = [
		["completes", async () => ({ outcome: "completed" }), "completed"],
		[
			"is refused by a safety filter",
			async () => ({ outcome: "completed", refusal: "filtered" }),
			"failed: filtered",
		],
		[
			"returns an error",
			async () => ({ outcome: "model-failed", error: "no such model" }),
			"failed: no such model",
		],
		[
			"returns an error without a text",
			async () => ({ outcome: "model-failed", error: "" }),
			"failed: The turn failed without an error message.",
		],
		["throws", fail(new Error("loop broke")), "failed: loop broke"],
		["throws an error without a text", fail(new TypeError("")), "failed: TypeError"],
		[
			"stalls",
			async () => ({ outcome: "aborted", abortReason: "no agent activity" }),
			"failed: no agent activity",
		],
		["is parked on a usage limit", async () => ({ outcome: "parked" }), "parked"],
		["is stopped", async () => ({ outcome: "aborted" }), "cancelled"],
	];

	for (const [name, end, expected] of endings) {
		it(`reports a prompt it took when it ${name}`, async () => {
			sendPrompt();
			onRun = end;
			await intake();
			expect(frames).toEqual(["started", expected]);
			expect(runs).toBe(1);
			expect(hasPending(db, THREAD)).toBe(false);
		});

		it(`reports a prompt it yielded to when it then ${name}`, async () => {
			onRun = async (run) => {
				if (run > 1) return end();
				sendPrompt();
				return { outcome: "yielded", yielded: true };
			};
			await intake();
			expect(frames).toEqual(["started", expected]);
			expect(runs).toBe(2);
			expect(hasPending(db, THREAD)).toBe(false);
		});
	}

	it("reports a cancelled run as cancelled, whatever it returns", async () => {
		sendPrompt();
		onRun = async () => {
			executor.cancel(THREAD);
			throw new Error("aborted");
		};
		await intake();
		expect(frames).toEqual(["started", "cancelled"]);
	});

	it("leaves a yielded turn open for a wake that comes after an empty claim", async () => {
		// The second claim finds nothing, and a wake arrives before the executor looks again.
		const execute = executor.execute.bind(executor);
		let calls = 0;
		executor.execute = ((threadId, runFn, ...rest) =>
			execute(
				threadId,
				async (...args) => {
					const result = await runFn(...args);
					if (++calls === 2)
						enqueueNotification(db, THREAD, { type: "proactive", content: "late" });
					return result;
				},
				...rest,
			)) as typeof execute;
		sendPrompt();
		onRun = async (run) => {
			if (run > 1) return { outcome: "model-failed", error: "no such model" };
			db.run("UPDATE durable_work SET claim_state = 'consumed'");
			return { outcome: "yielded", yielded: true };
		};
		await intake();
		expect(runs).toBe(2);
		expect(frames.filter((frame) => frame !== "started")).toEqual(["failed: no such model"]);
		expect(findTurnState(db, THREAD, PROMPT)).toMatchObject({ outcome: "failed" });
	});
});

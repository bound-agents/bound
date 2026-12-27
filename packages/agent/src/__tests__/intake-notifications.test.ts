/**
 * Platform intake claims every executor row on its thread, notifications
 * included, so it must write their text into the thread before it runs the loop
 * and acknowledges them (#957). Each test drives a real `intake` durable row
 * through the relay processor's durable lane.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ExecutorTimers } from "@bound/core";
import {
	acknowledgeClientToolCall,
	applyMetricsSchema,
	applySchema,
	enqueueClientToolCall,
	enqueueNotification,
	enqueueToolResult,
	hasPending,
	holdBackgroundWakes,
	insertMessage,
	insertRow,
	readMessageMetadata,
	resetProcessingDurableDispatchForThread,
	resolveDeferredToolResult,
	ThreadExecutor,
} from "@bound/core";
import { type LLMBackend, ModelRouter } from "@bound/llm";
import { TypedEventEmitter } from "@bound/shared";
import { formatNotification } from "../notification-injection";
import { redactThread } from "../redaction";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const SITE = "intake-site";
const HOST = "intake-host";
const THREAD = "platform-thread";
const logger = { debug() {}, info() {}, warn() {}, error() {} };

interface LoopConfig {
	noTools?: boolean;
	maxOutputTokens?: number;
	shouldYield?: () => boolean;
}
type Run = (config: LoopConfig, run: number) => Promise<Record<string, unknown>>;

describe("platform intake delivers queued notifications (#957)", () => {
	let db: Database;
	let executor: ThreadExecutor;
	let processor: RelayProcessor;
	let broadcasts: string[];
	/** Developer rows each run could see when it started. */
	let seen: string[][];
	let configs: LoopConfig[];
	let onRun: Run;

	const developerRows = (): string[] =>
		(
			db
				.query(
					"SELECT content FROM messages WHERE thread_id = ? AND role = 'developer' AND deleted = 0 ORDER BY created_at, rowid",
				)
				.all(THREAD) as Array<{ content: string }>
		).map((row) => row.content);

	const states = (eventType: string): string[] =>
		(
			db
				.query(
					"SELECT claim_state FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = ? ORDER BY created_at, rowid",
				)
				.all(eventType) as Array<{ claim_state: string }>
		).map((row) => row.claim_state);

	const reply = (): string =>
		insertMessage(
			db,
			{ threadId: THREAD, role: "assistant", content: "reply", hostOrigin: HOST },
			SITE,
		);
	const replies = (): number =>
		(
			db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'assistant'").get() as {
				n: number;
			}
		).n;

	const answer: Run = async () => {
		reply();
		return { yielded: false, messagesCreated: 1 };
	};

	/** A processor with its own executor, as after a daemon start. */
	function boot(timers?: ExecutorTimers): void {
		const eventBus = new TypedEventEmitter();
		eventBus.on("message:broadcast", ({ message }) => broadcasts.push(message.content));
		executor = new ThreadExecutor(db, logger, { timers });
		processor = new RelayProcessor(
			db,
			SITE,
			new Map(),
			new ModelRouter(new Map([["m", { capabilities: () => ({}) } as LLMBackend]]), "m"),
			logger,
			eventBus,
			{ siteId: SITE, hostName: HOST, config: { modelBackends: { backends: [] } } } as never,
			undefined,
			new Map(),
			((config: LoopConfig) => ({
				run: () => {
					seen.push(developerRows());
					configs.push(config);
					return onRun(config, seen.length);
				},
			})) as never,
		);
		processor.setThreadExecutor(executor);
	}

	/** Deliver one platform message through a durable `intake` row. */
	async function intake(): Promise<string> {
		const messageId = insertMessage(
			db,
			{ threadId: THREAD, role: "user", content: "hello", hostOrigin: HOST },
			SITE,
		);
		const now = new Date().toISOString();
		db.run(
			`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, claim_state, attempt_count, created_at, source_site)
			 VALUES (?, ?, 'intake', ?, ?, 'pending', 0, ?, ?)`,
			[
				randomUUID(),
				SITE,
				JSON.stringify({
					platform: "discord",
					platform_event_id: messageId,
					thread_id: THREAD,
					message_id: messageId,
					content: "[]",
				}),
				`intake:discord:${messageId}`,
				now,
				SITE,
			],
		);
		await (
			processor as unknown as { processPendingDurableWork: () => Promise<void> }
		).processPendingDurableWork();
		return messageId;
	}

	const settled = () =>
		waitFor(() => seen.length > 0 && !executor.isActive(THREAD) && !hasPending(db, THREAD));

	const proactive = (content: string) => ({
		type: "proactive",
		content,
		sender: "agent",
		source_thread: "source-thread",
	});

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		broadcasts = [];
		seen = [];
		configs = [];
		onRun = answer;
		const now = new Date().toISOString();
		insertRow(
			db,
			"threads",
			{
				id: THREAD,
				user_id: "u",
				interface: "discord",
				host_origin: HOST,
				created_at: now,
				last_message_at: now,
				modified_at: now,
				deleted: 0,
			} as never,
			SITE,
		);
		insertRow(
			db,
			"hosts",
			{
				site_id: SITE,
				host_name: HOST,
				platforms: JSON.stringify(["discord"]),
				online_at: now,
				modified_at: now,
				deleted: 0,
			} as never,
			SITE,
		);
		boot();
	});

	afterEach(() => db.close());

	it("retries a failed acknowledgement without answering the message again (#963)", async () => {
		const retries: Array<() => void> = [];
		boot({ setTimeout: (callback) => retries.push(callback), clearTimeout() {} });
		db.run(
			"CREATE TRIGGER refuse BEFORE UPDATE ON durable_work WHEN NEW.kind = 'dispatch_message' AND NEW.claim_state = 'consumed' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		await intake();
		await waitFor(() => retries.length === 1);
		retries[0]?.();
		await waitFor(() => retries.length === 2);
		expect(replies()).toBe(1);
		expect(states("user_message")).toEqual(["processing"]);

		db.run("DROP TRIGGER refuse");
		retries[1]?.();
		await waitFor(() => states("user_message")[0] === "consumed");
		expect(replies()).toBe(1);
		expect(retries).toHaveLength(2);
	});

	it("delivers a pending notification once, before the loop, and answers the message once", async () => {
		const payload = proactive("the build is red");
		enqueueNotification(db, THREAD, payload);

		await intake();
		await settled();

		const text = formatNotification(payload);
		expect(text).toContain("source-thread");
		expect(developerRows()).toEqual([text]);
		expect(seen).toEqual([[text]]);
		expect(broadcasts).toEqual([text]);
		expect(replies()).toBe(1);
		expect(states("notification")).toEqual(["consumed"]);
		expect(states("user_message")).toEqual(["consumed"]);
	});

	it("delivers several notifications of different kinds in order", async () => {
		const payloads = [
			{ type: "task_complete", task_name: "nightly", result: "done" },
			proactive("second"),
			{ type: "background_result", aux_thread: "aux-1", content: "the aux report" },
		];
		for (const payload of payloads) enqueueNotification(db, THREAD, payload);

		await intake();
		await settled();

		expect(developerRows()).toEqual(payloads.map(formatNotification));
		expect(seen).toHaveLength(1);
		expect(replies()).toBe(1);
	});

	it("keeps one row per notification when the run yields to a later one", async () => {
		enqueueNotification(db, THREAD, proactive("A"));
		onRun = async (config, run) => {
			if (run > 1) return answer(config, run);
			enqueueNotification(db, THREAD, proactive("B"));
			return { yielded: config.shouldYield?.() };
		};

		await intake();
		await settled();

		const [a, b] = [formatNotification(proactive("A")), formatNotification(proactive("B"))];
		expect(seen).toEqual([[a], [a, b]]);
		expect(developerRows()).toEqual([a, b]);
		expect(replies()).toBe(1);
	});

	it("does not repeat the text after a crash between injection and acknowledgement", async () => {
		enqueueNotification(db, THREAD, proactive("survives"));
		let release = () => {};
		const hung = new Promise<void>((resolve) => {
			release = resolve;
		});
		onRun = async (config, run) => {
			if (run > 1) return answer(config, run);
			await hung;
			return { yielded: false };
		};
		const messageId = await intake();
		await waitFor(() => seen.length === 1);
		const crashed = executor;

		// Boot recovery returns the abandoned claims to pending.
		resetProcessingDurableDispatchForThread(db, THREAD);
		boot();
		await (
			processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
		).runLocalThreadLoop({
			threadId: THREAD,
			messageId,
			userId: "platform:discord",
			platform: "discord",
		});
		await settled();
		release();
		await waitFor(() => !crashed.isActive(THREAD));

		expect(developerRows()).toEqual([formatNotification(proactive("survives"))]);
		expect(seen).toHaveLength(2);
		expect(replies()).toBe(1);
	});

	for (const [name, fail] of [
		[
			"throws",
			async () => {
				throw new Error("loop failed");
			},
		],
		["returns an error", async () => ({ yielded: false, error: "loop failed" })],
	] as Array<[string, Run]>) {
		it(`keeps the text for the next turn when the loop ${name}`, async () => {
			enqueueNotification(db, THREAD, proactive("keep me"));
			onRun = fail;
			await intake();
			await settled();
			onRun = answer;
			await intake();
			await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));

			const text = formatNotification(proactive("keep me"));
			expect(seen).toEqual([[text], [text]]);
			expect(developerRows()).toEqual([text]);
			expect(replies()).toBe(1);
		});
	}

	it("does not acknowledge a notification it could not write", async () => {
		enqueueNotification(db, THREAD, proactive("not yet"));
		db.run(
			"CREATE TRIGGER no_developer BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		await intake();
		await waitFor(() => seen.length === 1 && !executor.isActive(THREAD));

		// The platform message is still answered, and the claim waits for recovery.
		expect(replies()).toBe(1);
		expect(states("user_message")).toEqual(["consumed"]);
		expect(states("notification")).toEqual(["processing"]);

		db.run("DROP TRIGGER no_developer");
		resetProcessingDurableDispatchForThread(db, THREAD);
		await intake();
		await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));
		expect(developerRows()).toEqual([formatNotification(proactive("not yet"))]);
		expect(states("notification")).toEqual(["consumed"]);
	});

	for (const [name, first] of [
		["succeeds", async () => ({ yielded: false })],
		[
			"throws",
			async () => {
				throw new Error("loop failed");
			},
		],
	] as Array<[string, Run]>) {
		it(`retries an unwritten notification at the next turn when the loop ${name} (#960)`, async () => {
			enqueueNotification(db, THREAD, proactive("not yet"));
			db.run(
				"CREATE TRIGGER no_developer BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);
			onRun = first;
			await intake();
			await settled();
			await Bun.sleep(20);
			expect(seen).toEqual([[]]);
			expect(states("user_message")).toEqual(["consumed"]);

			db.run("DROP TRIGGER no_developer");
			onRun = answer;
			await intake();
			await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));
			const text = formatNotification(proactive("not yet"));
			expect(seen).toEqual([[], [text]]);
			expect(broadcasts).toEqual([text]);
			expect(states("notification")).toEqual(["consumed"]);
		});
	}

	it("keeps an unwritten notification when the turn boundary read throws (#960)", async () => {
		enqueueNotification(db, THREAD, proactive("A"));
		enqueueNotification(db, THREAD, proactive("B"));
		db.run(
			"CREATE TRIGGER no_b BEFORE INSERT ON messages WHEN NEW.role = 'developer' AND NEW.content LIKE '%B' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		let armed = false;
		let faults = 0;
		const query = db.query.bind(db);
		db.query = ((sql: string) => {
			if (armed && sql.startsWith('select * from "messages" where "id" =')) {
				armed = false;
				faults++;
				throw new Error("disk I/O error");
			}
			return query(sql);
		}) as typeof db.query;
		const error = logger.error;
		logger.error = ((message: string) => {
			if (message.startsWith("[notify] Failed to inject")) armed = true;
		}) as typeof error;
		try {
			await intake();
			await waitFor(() => faults === 1 && !executor.isActive(THREAD));
		} finally {
			logger.error = error;
		}
		expect(states("notification")).toEqual(["consumed", "processing"]);

		db.run("DROP TRIGGER no_b");
		await intake();
		await waitFor(() => states("user_message").length === 2 && !executor.isActive(THREAD));
		expect(developerRows()).toEqual(["A", "B"].map((c) => formatNotification(proactive(c))));
		expect(states("notification")).toEqual(["consumed", "consumed"]);
	});

	it("answers a synchronous notify request whose metadata could not be updated (#960)", async () => {
		enqueueNotification(db, THREAD, {
			type: "introspect",
			correlation_id: "corr-2",
			source_thread: "caller",
			content: "are you there?",
		});
		db.run(
			"CREATE TRIGGER no_metadata BEFORE UPDATE ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		await intake();
		await settled();
		db.run("DROP TRIGGER no_metadata");
		resetProcessingDurableDispatchForThread(db, THREAD);
		await intake();
		await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));

		const stamps = db
			.query(
				"SELECT json_extract(metadata, '$.introspect_response_id') AS id FROM messages WHERE role = 'assistant' AND metadata IS NOT NULL",
			)
			.all();
		expect(stamps).toEqual([{ id: "corr-2" }]);
		expect(developerRows()).toHaveLength(1);
	});

	it("stamps the reply to a synchronous notify request", async () => {
		enqueueNotification(db, THREAD, {
			type: "introspect",
			correlation_id: "corr-1",
			source_thread: "caller",
			content: "are you there?",
		});
		let replyId = "";
		onRun = async () => {
			replyId = reply();
			return { yielded: false };
		};
		await intake();
		await settled();

		expect(readMessageMetadata(db, replyId)?.introspect_response_id).toBe("corr-1");
	});

	it("runs a turn woken only by a cache-warm poke without tools", async () => {
		onRun = async (config, run) => {
			if (run === 1) enqueueNotification(db, THREAD, { type: "cache_warm_poke" });
			return answer(config, run);
		};
		await intake();
		await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));

		expect(configs.map((config) => config.noTools === true)).toEqual([false, true]);
		expect(configs[1]?.maxOutputTokens).toBe(16);
	});

	describe("when a notification cannot be written (#962)", () => {
		const refuse = (when: string) =>
			db.run(
				`CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'developer' AND ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
			);
		const notPoke = "NEW.content NOT LIKE '[cache-warm-poke]%'";
		const idle = async (runs: number) => {
			await waitFor(
				() => seen.length >= runs && !executor.isActive(THREAD) && !hasPending(db, THREAD),
			);
			await Bun.sleep(20);
		};

		it("does not run a turn that has nothing new to read, and retries at the next turn", async () => {
			refuse("1");
			onRun = async (config, run) => {
				if (run === 1) enqueueNotification(db, THREAD, proactive("late"));
				return answer(config, run);
			};
			await intake();
			await idle(1);
			expect(seen).toEqual([[]]);
			expect(states("notification")).toEqual(["processing"]);

			db.run("DROP TRIGGER refuse");
			await intake();
			await idle(2);
			expect(seen).toEqual([[], [formatNotification(proactive("late"))]]);
			expect(states("notification")).toEqual(["consumed"]);
		});

		for (const when of ["before", "with"] as const) {
			it(`keeps a poke without tools when the notification was claimed ${when} it`, async () => {
				refuse(notPoke);
				if (when === "before") enqueueNotification(db, THREAD, proactive("kept"));
				onRun = async (config, run) => {
					if (run === 1) {
						if (when === "with") enqueueNotification(db, THREAD, proactive("kept"));
						enqueueNotification(db, THREAD, { type: "cache_warm_poke" });
					}
					return answer(config, run);
				};
				await intake();
				await idle(2);
				expect(configs.map((config) => config.noTools === true)).toEqual([false, true]);
				expect(states("notification")).toEqual(["processing", "consumed"]);

				db.run("DROP TRIGGER refuse");
				await intake();
				await idle(3);
				expect(seen[2]).toContain(formatNotification(proactive("kept")));
				expect(configs[2]?.noTools === true).toBe(false);
			});
		}

		it("drops a cache-warm poke it could not write", async () => {
			refuse("1");
			enqueueNotification(db, THREAD, { type: "cache_warm_poke" });
			await intake();
			await idle(1);
			expect(states("notification")).toEqual(["consumed"]);

			db.run("DROP TRIGGER refuse");
			await intake();
			await idle(2);
			expect(seen).toEqual([[], []]);
		});

		it("retries a notification redacted while it was kept without its text (#958)", async () => {
			refuse("1");
			enqueueNotification(db, THREAD, proactive("the secret"));
			await intake();
			await idle(1);
			expect(redactThread(db, THREAD, SITE).ok).toBe(true);

			db.run("DROP TRIGGER refuse");
			await intake();
			await idle(2);
			expect(developerRows()).toEqual([formatNotification(proactive("[redacted]"))]);
			expect(broadcasts.join()).not.toContain("the secret");
			expect(states("notification")).toEqual(["consumed"]);
		});
	});

	describe("when a tool result is claimed while another client call is outstanding (#966)", () => {
		let call: string;
		/** During the first run, queue a held result and a notification that takes it along. */
		const queueDuringFirstRun = (after: () => void) => {
			onRun = async (config, run) => {
				if (run === 1) {
					const payload = { call_id: "b", tool_name: "t", arguments: {} };
					call = enqueueClientToolCall(db, THREAD, payload, "conn");
					enqueueToolResult(db, THREAD, "a");
					enqueueNotification(db, THREAD, proactive("steer"));
					after();
				}
				return answer(config, run);
			};
		};
		const refuse = () =>
			db.run(
				"CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.role = 'developer' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
			);

		it("stays held when the notification that took it cannot be written", async () => {
			queueDuringFirstRun(refuse);
			await intake();
			await settled();
			await Bun.sleep(20);
			expect(seen).toHaveLength(1);
			expect(states("tool_result")).toEqual(["pending"]);
			expect(states("notification")).toEqual(["processing"]);

			db.run("DROP TRIGGER refuse");
			acknowledgeClientToolCall(db, call);
			await intake();
			await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));
			expect(seen[1]).toEqual([formatNotification(proactive("steer"))]);
			expect(states("tool_result")).toEqual(["consumed"]);
			expect(states("notification")).toEqual(["consumed"]);
		});

		for (const lookup of ["stored notification", "outstanding call"] as const) {
			it(`is claimed again after a backoff when the ${lookup} cannot be looked up`, async () => {
				const query = db.query.bind(db);
				let faults = 0;
				queueDuringFirstRun(() => {
					if (lookup === "outstanding call") refuse();
					let claimed = false;
					db.query = ((sql: string) => {
						if (sql.includes("rowid AS position")) claimed = true;
						const hit =
							lookup === "outstanding call"
								? sql.includes("$.inline_owned")
								: sql.startsWith('select * from "messages" where "id" =');
						if (claimed && hit && faults === 0) {
							faults++;
							throw new Error("disk I/O error");
						}
						return query(sql);
					}) as typeof db.query;
				});
				await intake();
				await waitFor(() => seen.length > 0 && !executor.isActive(THREAD));
				expect(seen).toHaveLength(1);
				expect(faults).toBe(1);
				expect(states("tool_result")).toEqual(["pending"]);

				if (lookup === "outstanding call") {
					db.run("DROP TRIGGER refuse");
					acknowledgeClientToolCall(db, call);
				}
				await waitFor(() => seen.length === 2 && !executor.isActive(THREAD));
				expect(seen[1]).toEqual([formatNotification(proactive("steer"))]);
				expect(states("tool_result")).toEqual(["consumed"]);
				expect(states("notification")).toEqual(["consumed"]);
			});
		}
	});

	it("starts no loop on an aux thread, and takes nothing queued there (#968)", async () => {
		db.run("UPDATE threads SET agent_id = 'aux-agent' WHERE id = ?", [THREAD]);
		enqueueNotification(db, THREAD, proactive("for the aux"));
		await intake();
		await Bun.sleep(20);

		expect(seen).toEqual([]);
		expect(executor.isActive(THREAD)).toBe(false);
		expect(states("notification")).toEqual(["pending"]);
		expect(states("user_message")).toEqual([]);
		expect(db.query("SELECT claim_state FROM durable_work WHERE kind = 'intake'").all()).toEqual([
			{ claim_state: "consumed" },
		]);
	});

	it("leaves a held background result alone while a scheduled run is live (#955)", async () => {
		const release = holdBackgroundWakes(db, THREAD);
		resolveDeferredToolResult(
			db,
			THREAD,
			"call-1",
			"the aux report",
			false,
			SITE,
			undefined,
			undefined,
			{
				owner: { auxThread: "aux-1", since: new Date(0).toISOString() },
			},
		);
		await intake();
		await settled();
		expect(developerRows()).toEqual([]);
		expect(states("notification")).toEqual(["pending"]);

		release();
		await intake();
		await settled();
		expect(developerRows()).toHaveLength(1);
		expect(developerRows()[0]).toContain("the aux report");
		expect(states("notification")).toEqual(["consumed"]);
	});
});

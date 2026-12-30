/**
 * #1070: the startup summary catch-up must wait for the default model to be
 * callable. A self-configuring namespace default is a placeholder until its
 * lineup lands; extracting against it fails every queued thread in
 * milliseconds ("namespace backend is not directly invokable").
 *
 * The lineup landing is simulated with the same router primitives the CLI
 * registrar calls (`addDynamicBackend` → `redirectDefault` → `removeBackend`),
 * so no provider network is touched.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AppContext } from "@bound/core";
import { applySchema, createDatabase } from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { createModelRouter } from "@bound/llm";
import { startStartupSummaryRecovery, toRouterConfig } from "../commands/start/inference";

const SITE = "recovery-site";

interface LogEntry {
	level: string;
	msg: string;
}

class SummaryLLM implements LLMBackend {
	calls = 0;
	async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		yield { type: "text" as const, content: "a recovered summary" };
		yield {
			type: "done" as const,
			usage: {
				input_tokens: 1,
				output_tokens: 1,
				cache_write_tokens: null,
				cache_read_tokens: null,
				estimated: false,
			},
		};
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
		};
	}
}

let db: Database;
let logs: LogEntry[];

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	logs = [];
});

afterEach(() => {
	try {
		db.close();
	} catch {}
});

function appContext(shared: { backends: unknown[]; default: string }): AppContext {
	const mk = (level: string) => (msg: string) => logs.push({ level, msg });
	return {
		db,
		siteId: SITE,
		hostName: "recovery-host",
		logger: { info: mk("info"), warn: mk("warn"), error: mk("error"), debug: () => {} },
		config: { modelBackends: shared },
	} as unknown as AppContext;
}

function seedThread(id: string): void {
	const at = "2026-12-30T08:00:00.000Z";
	db.run(
		`INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, summary)
		 VALUES (?, 'u', 'web', ?, ?, ?, ?, 0, NULL)`,
		[id, SITE, at, at, at],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'user', 'please do the thing', ?, ?, 0)`,
		[`${id}-u`, id, at, SITE],
	);
	db.run(
		`INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted)
		 VALUES (?, ?, 'assistant', 'done', ?, ?, 0)`,
		[`${id}-a`, id, "2026-12-30T08:00:01.000Z", SITE],
	);
}

function summaryOf(id: string): string | null {
	return (
		db.query("SELECT summary FROM threads WHERE id = ?").get(id) as { summary: string | null }
	).summary;
}

/** A router whose default is an unready umans namespace placeholder. */
function namespaceRouter() {
	const shared = {
		backends: [{ id: "umans", provider: "umans", api_key: "sk-test" }],
		default: "umans",
	};
	const router = createModelRouter(toRouterConfig(shared as never));
	return { router, shared };
}

/** What the registrar does when the lineup lands. */
function landLineup(router: ReturnType<typeof createModelRouter>, llm: LLMBackend): void {
	router.addDynamicBackend("umans-coder", llm, llm.capabilities(), 4096);
	router.clearNotReady("umans-coder");
	router.redirectDefault("umans", "umans-coder");
	router.removeBackend("umans");
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A provider whose stream never yields. */
class HangingLLM extends SummaryLLM {
	override async *chat(_params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls++;
		await new Promise<never>(() => {});
		yield { type: "text" as const, content: "" };
	}
}

describe("startup summary catch-up waits for the default model (#1070)", () => {
	it("writes the summaries once a late namespace lineup lands", async () => {
		seedThread("t1");
		seedThread("t2");
		const { router, shared } = namespaceRouter();
		expect(router.isNotReady("umans")).toBe(true);

		const recovery = startStartupSummaryRecovery(appContext(shared), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		await tick(40);
		// Nothing ran against the placeholder while it was unready.
		expect(logs.filter((l) => l.msg.includes("Summary extraction failed"))).toEqual([]);
		expect(summaryOf("t1")).toBeNull();

		const llm = new SummaryLLM();
		landLineup(router, llm);
		await recovery.done;

		expect(summaryOf("t1")).toBe("a recovered summary");
		expect(summaryOf("t2")).toBe("a recovered summary");
		expect(logs.filter((l) => l.level === "warn")).toEqual([]);
		expect(logs.some((l) => l.msg.includes("Queued summary extraction for 2 thread"))).toBe(true);
	});

	it("selects the backlog when the catch-up runs, not at startup", async () => {
		const { router, shared } = namespaceRouter();
		const recovery = startStartupSummaryRecovery(appContext(shared), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		// A thread that becomes eligible during the wait is still caught up.
		seedThread("late");
		landLineup(router, new SummaryLLM());
		await recovery.done;
		expect(summaryOf("late")).toBe("a recovered summary");
	});

	it("gives up after a bounded wait with one log line when the default never becomes callable", async () => {
		for (let i = 0; i < 5; i++) seedThread(`t${i}`);
		const { router, shared } = namespaceRouter();
		const recovery = startStartupSummaryRecovery(appContext(shared), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 50,
		});
		await recovery.done;
		const warns = logs.filter((l) => l.level === "warn");
		expect(warns).toHaveLength(1);
		expect(warns[0]?.msg).toContain("umans");
		expect(logs.some((l) => l.msg.includes("Summary extraction failed"))).toBe(false);
		expect(summaryOf("t0")).toBeNull();
	});

	it("stops cleanly when shut down during the wait", async () => {
		seedThread("t1");
		const { router, shared } = namespaceRouter();
		const recovery = startStartupSummaryRecovery(appContext(shared), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 60_000,
		});
		await tick(15);
		recovery.stop();
		db.close();
		// Resolves promptly rather than waiting out the 60s bound.
		await recovery.done;
		// A lineup landing after shutdown does not start work on the closed DB.
		const llm = new SummaryLLM();
		landLineup(router, llm);
		await tick(30);
		expect(llm.calls).toBe(0);
		expect(logs.filter((l) => l.level === "warn" || l.level === "error")).toEqual([]);
	});

	it("does not wait for a model call in progress when stopped", async () => {
		seedThread("t1");
		seedThread("t2");
		const { router, shared } = namespaceRouter();
		const llm = new HangingLLM();
		landLineup(router, llm);
		const recovery = startStartupSummaryRecovery(appContext(shared), router);
		for (let i = 0; i < 200 && llm.calls === 0; i++) await tick(5);
		expect(llm.calls).toBe(1);

		recovery.stop();
		const outcome = await Promise.race([
			recovery.done.then(() => "stopped"),
			tick(1_000).then(() => "still waiting"),
		]);
		expect(outcome).toBe("stopped");
		expect(recovery.isActive()).toBe(false);
	});

	it("ends with one warning when the thread lookup fails after the wait", async () => {
		seedThread("t1");
		const { router, shared } = namespaceRouter();
		const recovery = startStartupSummaryRecovery(appContext(shared), router, {
			pollIntervalMs: 5,
			readyTimeoutMs: 5_000,
		});
		const query = db.query.bind(db);
		db.query = ((sql: string) => {
			if (sql.includes("summary_coverage")) throw new Error("database is locked");
			return query(sql);
		}) as typeof db.query;
		const llm = new SummaryLLM();
		landLineup(router, llm);

		const outcome = await Promise.race([
			recovery.done.then(() => "ended"),
			tick(1_000).then(() => "still waiting"),
		]);
		expect(outcome).toBe("ended");
		expect(llm.calls).toBe(0);
		expect(logs.filter((l) => l.level === "warn")).toHaveLength(1);
	});

	it("runs at once, in the same tick, when the default is already callable", async () => {
		seedThread("t1");
		const { router, shared } = namespaceRouter();
		const llm = new SummaryLLM();
		landLineup(router, llm);
		const recovery = startStartupSummaryRecovery(appContext(shared), router);
		expect(logs.some((l) => l.msg.includes("Queued summary extraction for 1 thread"))).toBe(true);
		await recovery.done;
		expect(summaryOf("t1")).toBe("a recovered summary");
	});
});

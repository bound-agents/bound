/**
 * #882 B7/B10: every call of a run builds the varying tail from the same inputs,
 * so cold, warm, inner-loop refresh, no-history and budget-pressure tails differ
 * only where the call type says they should.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	InMemoryTurnStateStore,
} from "@bound/core";
import { type ChatParams, type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import { MainAgentLoop } from "../agent-loop";
import { type AssemblyClock, assembleContext, frozenClock } from "../context-assembly";

const SITE = "site-local";
const HOST = "host-local";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let db: Database;
let now: number;
let threadId: string;
let siblingId: string;
let userId: string;
let taskId: string;

const iso = (offsetMs = 0): string => new Date(now + offsetMs).toISOString();

function insertThread(id: string, title: string, summary: string | null = null): void {
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', ?, 0, ?, ?, ?, ?, ?, ?, 0)",
		[id, userId, SITE, title, summary, summary ? iso() : null, iso(-DAY), iso(), iso()],
	);
}

function insertUserMessage(thread: string, content: string, offsetMs = 0): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'user', ?, ?, ?, 'local', 0)",
		[randomUUID(), thread, content, iso(offsetMs), iso(offsetMs)],
	);
}

function insertMemory(key: string, value: string, offsetMs: number, tier = "default"): void {
	db.run(
		"INSERT INTO semantic_memory (id, key, value, created_at, modified_at, last_accessed_at, deleted, tier) VALUES (?, ?, ?, ?, ?, ?, 0, ?)",
		[randomUUID(), key, value, iso(offsetMs), iso(offsetMs), iso(offsetMs), tier],
	);
}

function insertAdvisory(title: string, offsetMs = -5 * MINUTE): void {
	db.run(
		"INSERT INTO advisories (id, type, status, title, detail, proposed_at, resolved_at, created_by, modified_at, deleted) VALUES (?, 'general', 'approved', ?, 'd', ?, ?, ?, ?, 0)",
		[randomUUID(), title, iso(offsetMs), iso(offsetMs), SITE, iso(offsetMs)],
	);
}

function insertTask(type: string, payload: string | null = null): void {
	db.run(
		"INSERT INTO tasks (id, type, status, trigger_spec, payload, thread_id, claimed_at, last_run_at, created_at, modified_at, deleted) VALUES (?, ?, 'running', 'x', ?, ?, ?, ?, ?, ?, 0)",
		[taskId, type, payload, threadId, iso(-MINUTE), iso(-3 * DAY), iso(-9 * DAY), iso()],
	);
}

/** Everything a tail can lose: acks, stale children, old-but-new-to-the-task memory, local pointers. */
function seed(at: number): void {
	now = at;
	db.run(
		"INSERT INTO users (id, display_name, first_seen_at, modified_at, deleted) VALUES (?, 'U', ?, ?, 0)",
		[userId, iso(), iso()],
	);
	db.run(
		"INSERT INTO hosts (site_id, host_name, online_at, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
		[SITE, HOST, iso(), iso()],
	);
	insertThread(threadId, "Current", "We studied the quetzal migration.");
	insertThread(siblingId, "Sibling");
	insertUserMessage(siblingId, "sibling message");
	insertUserMessage(threadId, "please explain the zeppelin", -MINUTE / 2);
	db.run(
		"INSERT INTO client_sessions (id, connection_id, thread_id, site_id, created_at, modified_at, deleted) VALUES ('s1', 'c1', ?, ?, ?, ?, 0)",
		[siblingId, SITE, iso(), iso()],
	);
	for (let i = 0; i < 5; i++) {
		insertMemory(`_internal.file_thread./work/f${i}.ts`, siblingId, -60 * DAY);
	}
	// Newer than the task's last run, older than the 24 h floor of the thread baseline.
	for (let i = 0; i < 12; i++) insertMemory(`since-task:${i}`, "plain", -2 * DAY - i * MINUTE);
	insertMemory("topic:zeppelin", "zeppelin mooring masts", -60 * DAY);
	insertMemory("topic:quetzal", "quetzal plumage", -60 * DAY);
	insertMemory("_summary:parent", "parent summary", -10 * DAY, "summary");
	insertMemory("child:stale", "changed child", -2 * DAY, "detail");
	db.run(
		"INSERT INTO memory_edges (id, source_key, target_key, relation, weight, created_at, modified_at, deleted) VALUES ('e1', '_summary:parent', 'child:stale', 'summarizes', 1.0, ?, ?, 0)",
		[iso(-10 * DAY), iso(-10 * DAY)],
	);
	db.run(
		"INSERT INTO skills (id, name, description, skill_root, modified_at, deleted) VALUES ('k1', 'indexed-skill', 'd', '/skills/x', ?, 0)",
		[iso()],
	);
	insertAdvisory("Acknowledged advisory");
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	threadId = randomUUID();
	siblingId = randomUUID();
	userId = randomUUID();
	taskId = randomUUID();
	seed(Date.now());
});

afterEach(() => db.close());

const usage = {
	input_tokens: 10,
	output_tokens: 5,
	cache_write_tokens: null,
	cache_read_tokens: null,
	estimated: false,
};

/** Replies with one tool call, then text, recording the messages of every call. */
class ToolThenTextBackend implements LLMBackend {
	readonly calls: ChatParams["messages"][] = [];
	constructor(
		private readonly maxContext = 200_000,
		private readonly duringFirstCall?: () => void,
	) {}

	async *chat(params: ChatParams): AsyncGenerator<StreamChunk> {
		this.calls.push([...params.messages]);
		if (this.calls.length === 1) {
			this.duringFirstCall?.();
			yield { type: "tool_use_start", id: "t1", name: "bash" };
			yield { type: "tool_use_args", id: "t1", partial_json: '{"command":"echo 1"}' };
			yield { type: "tool_use_end", id: "t1" };
		} else {
			yield { type: "text", content: "ok" };
		}
		yield { type: "done", usage };
	}

	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			vision: false,
			max_context: this.maxContext,
		};
	}

	/** The one varying tail of each inference call (summary calls carry none). */
	tails(): string[] {
		return this.calls.flatMap((messages) => {
			const tails = messages
				.filter((m) => m.role === "developer")
				.map((m) => String(m.content))
				.filter((text) => text.includes("<live-state"));
			expect(tails.length).toBeLessThanOrEqual(1);
			return tails;
		});
	}
}

const store = () => new InMemoryTurnStateStore();

function makeCtx(turnStateStore = store()): AppContext {
	return {
		db,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		eventBus: { on: () => {}, off: () => {}, emit: () => {} },
		hostName: HOST,
		siteId: SITE,
		turnStateStore,
	} as unknown as AppContext;
}

async function runLoop(
	config: Partial<ConstructorParameters<typeof MainAgentLoop>[3]>,
	options: {
		ctx?: AppContext;
		maxContext?: number;
		clock?: AssemblyClock;
		duringFirstCall?: () => void;
	} = {},
): Promise<{ tails: string[]; paths: Array<string | undefined> }> {
	const backend = new ToolThenTextBackend(options.maxContext, options.duringFirstCall);
	const paths: Array<string | undefined> = [];
	class ObservedLoop extends MainAgentLoop {
		constructor(...args: ConstructorParameters<typeof MainAgentLoop>) {
			super(...args);
			if (options.clock) this.assemblyClock = options.clock;
		}
		protected override async prepareTurn(
			...args: Parameters<MainAgentLoop["prepareTurn"]>
		): Promise<void> {
			paths.push(args[1].assembled.debug.cachePath);
			await super.prepareTurn(...args);
		}
	}
	await new ObservedLoop(
		options.ctx ?? makeCtx(),
		{ exec: async () => ({ stdout: "out", stderr: "", exitCode: 0 }) },
		new ModelRouter(new Map([["m", backend as LLMBackend]]), "m"),
		{ threadId, userId, ...config },
	).run();
	return { tails: backend.tails(), paths };
}

const ACK = "[Advisory notification] Advisory 'Acknowledged advisory'";
const STALE = '<memory key="child:stale" parent="_summary:parent" stale="true"';
const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe("no-history runs", () => {
	it("sends the first call's tail again on the next call", async () => {
		insertTask("heartbeat");
		const { tails } = await runLoop({
			taskId,
			taskType: "heartbeat",
			noHistory: true,
			runStartedAt: iso(-MINUTE),
			systemPromptAddition: "ADDITION",
		});
		expect(tails.length).toBeGreaterThanOrEqual(2);
		const [first, second] = tails;
		expect(first).toContain(ACK);
		expect(first).toContain(STALE);
		expect(count(first, 'key="since-task:')).toBe(10);
		expect(first).not.toContain("<identity ");
		expect(first).not.toContain("Current Model:");
		expect(first).not.toContain("topic:zeppelin");
		expect(second).toBe(first);
	});

	it("marks local files, live local threads, and nothing else as local", () => {
		insertTask("cron");
		const { tailMessage } = assembleContext({
			db,
			threadId,
			userId,
			taskId,
			noHistory: true,
			siteId: SITE,
			hostName: HOST,
			clock: frozenClock(now),
		});
		const tail = String(tailMessage?.content);
		expect(count(tail, "<file ")).toBe(5);
		expect(count(tail, `host="${HOST}" local="true"/>`)).toBe(5);
		expect(tail).toMatch(new RegExp(`<thread id="${siblingId}"[^>]* local="true">`));
	});

	it("keeps the skill and model indexes out of the prompt", () => {
		insertTask("cron");
		db.run("UPDATE hosts SET models = ? WHERE site_id = ?", [JSON.stringify(["opus"]), SITE]);
		const { systemPrompt } = assembleContext({
			db,
			threadId,
			userId,
			taskId,
			noHistory: true,
			siteId: SITE,
			hostName: HOST,
			clock: frozenClock(now),
		});
		expect(systemPrompt).not.toContain("indexed-skill");
		expect(systemPrompt).not.toContain("<stable-context");
	});
});

describe("history runs", () => {
	it("keeps heartbeat acknowledgements and stale children on refresh and warm calls", async () => {
		insertTask("heartbeat");
		const ctx = makeCtx();
		const config = { taskId, taskType: "heartbeat" };
		const cold = await runLoop(config, { ctx });
		insertUserMessage(threadId, "again", MINUTE);
		const warm = await runLoop(config, { ctx });
		expect(cold.paths[0]).toBe("cold");
		expect(warm.paths[0]).toBe("warm");
		for (const tail of [...cold.tails, ...warm.tails]) {
			expect(tail).toContain(ACK);
			expect(tail).toContain(STALE);
			expect(tail).toContain(`<identity user-id="${userId}" thread-id="${threadId}"/>`);
		}
	});

	for (const [name, key] of [
		["user message", "topic:zeppelin"],
		["thread summary", "topic:quetzal"],
	]) {
		it(`seeds memory from the ${name} on refresh and warm calls`, async () => {
			const ctx = makeCtx();
			const cold = await runLoop({}, { ctx });
			insertUserMessage(threadId, "more zeppelin please", MINUTE);
			const warm = await runLoop({}, { ctx });
			expect(warm.paths[0]).toBe("warm");
			expect(cold.tails.length).toBeGreaterThanOrEqual(2);
			for (const tail of [...cold.tails, ...warm.tails]) expect(tail).toContain(`key="${key}"`);
		});
	}

	it("seeds memory from a user message that arrives mid-run", async () => {
		insertMemory("topic:narwhal", "narwhal tusks", -60 * DAY);
		const { tails } = await runLoop(
			{},
			{ duringFirstCall: () => insertUserMessage(threadId, "now the narwhal", MINUTE) },
		);
		const [first, second] = tails;
		expect(first).toContain('key="topic:zeppelin"');
		expect(first).not.toContain('key="topic:narwhal"');
		expect(second).toContain('key="topic:narwhal"');
	});

	it("reads the latest user message once per build", () => {
		const queries = spyOn(db, "query");
		assembleContext({ db, threadId, userId, siteId: SITE, hostName: HOST });
		const latestUserReads = queries.mock.calls.filter(
			([text]) =>
				text.includes('from "messages"') &&
				text.includes('"role" = ?') &&
				text.includes('"created_at" desc'),
		);
		expect(latestUserReads).toHaveLength(1);
		queries.mockRestore();
	});

	it("keeps the inactive-skill note on refresh and warm calls", async () => {
		insertTask("cron", JSON.stringify({ skill: "gone" }));
		const ctx = makeCtx();
		const cold = await runLoop({ taskId, taskType: "cron" }, { ctx });
		insertUserMessage(threadId, "again", MINUTE);
		const warm = await runLoop({ taskId, taskType: "cron" }, { ctx });
		expect(warm.paths[0]).toBe("warm");
		for (const tail of [...cold.tails, ...warm.tails]) {
			expect(tail).toContain("Referenced skill 'gone' is not active.");
		}
	});

	it("marks a thread local only when its live session is on this host", () => {
		for (const [hostName, local] of [
			[HOST, "true"],
			["elsewhere", "false"],
		]) {
			const { tailMessage } = assembleContext({
				db,
				threadId,
				userId,
				siteId: SITE,
				hostName,
				clock: frozenClock(now),
			});
			expect(String(tailMessage?.content)).toMatch(
				new RegExp(`<thread id="${siblingId}"[^>]* local="${local}">`),
			);
		}
	});
});

describe("budget pressure", () => {
	for (const noHistory of [false, true]) {
		it(`keeps acknowledgements and local pointers (noHistory: ${noHistory})`, () => {
			insertTask("heartbeat");
			const { tailMessage, messages, debug } = assembleContext({
				db,
				threadId,
				userId,
				taskId,
				taskType: "heartbeat",
				noHistory,
				siteId: SITE,
				hostName: HOST,
				contextWindow: 1_500,
				clock: frozenClock(now),
			});
			expect(debug.budgetPressure).toBe(true);
			const tail = String(tailMessage?.content);
			expect(messages.at(-1)).toBe(tailMessage);
			expect(tail).toContain(ACK);
			expect(tail).toContain(STALE);
			expect(count(tail, "<file ")).toBe(3);
			expect(count(tail, `host="${HOST}" local="true"/>`)).toBe(3);
			expect(tail).toMatch(new RegExp(`<thread id="${siblingId}"[^>]* local="true">`));
			expect(tail.includes("<identity ")).toBe(!noHistory);
		});
	}

	it("keeps the reduced caps on the next call", async () => {
		const { tails } = await runLoop({}, { maxContext: 1_900 });
		expect(tails.length).toBeGreaterThanOrEqual(2);
		for (const tail of tails) expect(count(tail, "<file ")).toBe(3);
	});
});

describe("clock", () => {
	const PAST = Date.UTC(2020, 0, 2, 12);

	beforeEach(() => {
		db.close();
		db = new Database(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		seed(PAST);
	});

	it("judges client-session liveness against the assembly clock", () => {
		const { tailMessage } = assembleContext({
			db,
			threadId,
			userId,
			siteId: SITE,
			hostName: HOST,
			clock: frozenClock(PAST),
		});
		expect(String(tailMessage?.content)).toContain(`<session host="${HOST}" live="true"/>`);
	});

	it("dates every call of a run from the loop's clock", async () => {
		insertTask("heartbeat");
		const ctx = makeCtx();
		const config = { taskId, taskType: "heartbeat" };
		const options = { ctx, clock: frozenClock(PAST) };
		const cold = await runLoop(config, options);
		insertUserMessage(threadId, "again", 20 * 365 * DAY);
		const warm = await runLoop(config, options);
		expect(warm.paths[0]).toBe("warm");
		for (const tail of [...cold.tails, ...warm.tails]) {
			expect(tail).toContain(`${ACK} was approved by operator 5m ago`);
		}
	});
});

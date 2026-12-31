import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AppContext } from "@bound/core";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	InMemoryTurnStateStore,
	resolveDeferredToolResult,
	writeMessageMetadata,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { LLMError, ModelRouter } from "@bound/llm";
import { relaySchema, SYSTEM_TASK_OWNER } from "@bound/shared";
import { MainAgentLoop } from "../agent-loop";
import { AuxAgentLoop } from "../aux-agent-loop";
import { redactMessage, redactThread } from "../redaction";
import { hostOperatorUserId, resolveTaskExecutionOwnership } from "../task-ownership";
import type { AgentLoopConfig } from "../types";

const SITE = "test-site-id";
const SECRET = "the vault code is 4417";
const T0 = Date.UTC(2026, 0, 1);

/** Fixed instants well before the wall clock, so replies the loop writes always sort later. */
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

const usage = {
	input_tokens: 10,
	output_tokens: 5,
	cache_write_tokens: 0,
	cache_read_tokens: 0,
	estimated: false,
};

class CapturingBackend implements LLMBackend {
	readonly calls: ChatParams[] = [];
	readonly script: Array<(params: ChatParams) => StreamChunk[] | Promise<StreamChunk[]>> = [];
	refreshAuth?: () => Promise<boolean>;
	countTokens?: (params: ChatParams) => Promise<number | null>;
	constructor(
		private readonly vision = false,
		private readonly maxContext = 200_000,
	) {}
	async *chat(params: ChatParams) {
		// The post-run summarizer shares this backend; only conversation turns are under test.
		if (params.system?.startsWith("You are maintaining a running summary")) {
			yield { type: "text", content: "summary" } as StreamChunk;
			yield { type: "done", usage } as StreamChunk;
			return;
		}
		this.calls.push({ ...params, messages: [...params.messages] });
		const next = this.script.shift();
		yield* next ? await next(params) : ([{ type: "text", content: "ok" }] as StreamChunk[]);
		yield { type: "done", usage } as StreamChunk;
	}
	capabilities() {
		return {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: true,
			vision: this.vision,
			max_context: this.maxContext,
		};
	}
	lastWire(): string {
		const call = this.calls[this.calls.length - 1];
		return JSON.stringify({ system: call?.system, messages: call?.messages });
	}
}

const toolCall = (id: string): StreamChunk[] =>
	[
		{ type: "tool_use_start", id, name: "probe" },
		{ type: "tool_use_args", id, partial_json: "{}" },
		{ type: "tool_use_end", id },
	] as StreamChunk[];

describe("warm state validity (#884)", () => {
	let db: Database;
	let threadId: string;
	let backend: CapturingBackend;
	let router: ModelRouter;
	let store: InMemoryTurnStateStore;
	let paths: Array<{ path: string; reason: string }>;
	let onProbe: () => void;
	let onLog: (message: string) => void;
	let operatorName: string | undefined;

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		threadId = randomUUID();
		db.run(
			"INSERT INTO threads (id,user_id,interface,host_origin,created_at,last_message_at,modified_at) VALUES (?,'u','web','h',?,?,?)",
			[threadId, at(0), at(0), at(0)],
		);
		backend = new CapturingBackend();
		router = new ModelRouter(new Map<string, LLMBackend>([["model-a", backend]]), "model-a");
		store = new InMemoryTurnStateStore();
		paths = [];
		onProbe = () => {};
		onLog = () => {};
		operatorName = undefined;
	});
	afterEach(() => db.close());

	const add = (
		role: string,
		content: string,
		createdAt: string,
		extra: { id?: string; toolName?: string; metadata?: string } = {},
	) => {
		const id = extra.id ?? randomUUID();
		db.run(
			"INSERT INTO messages (id,thread_id,role,content,tool_name,metadata,host_origin,created_at,modified_at,deleted) VALUES (?,?,?,?,?,?,'h',?,?,0)",
			[
				id,
				threadId,
				role,
				content,
				extra.toolName ?? null,
				extra.metadata ?? null,
				createdAt,
				createdAt,
			],
		);
		return id;
	};

	const now = () => new Date().toISOString();

	const run = async (config: Partial<AgentLoopConfig> = {}, Loop = MainAgentLoop) => {
		const ctx = {
			db,
			siteId: SITE,
			hostName: "h",
			turnStateStore: store,
			config: { allowlist: { default_web_user: operatorName } },
			eventBus: { on() {}, off() {}, emit() {} },
			optionalConfig: {
				sync: { ok: true, value: { relay: relaySchema.parse({ first_token_timeout_ms: 100 }) } },
			},
			logger: {
				debug() {},
				warn() {},
				error() {},
				info(message: string, fields?: Record<string, unknown>) {
					onLog(message);
					if (message === "[agent-loop] Cache path selected")
						paths.push({ path: String(fields?.path), reason: String(fields?.reason) });
				},
			},
		} as unknown as AppContext;
		const sandbox = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
		const loop = new Loop(ctx, sandbox, router, {
			threadId,
			userId: "u",
			...config,
		} as AgentLoopConfig);
		return loop.run();
	};

	const probeTools = () => ({
		toolRegistry: new Map([
			[
				"probe",
				{
					kind: "builtin" as const,
					toolDefinition: {
						type: "function" as const,
						function: { name: "probe", description: "p", parameters: { type: "object" } },
					},
					execute: async () => {
						onProbe();
						return "probed";
					},
				},
			],
		]),
	});

	const addPrivateRef = () => {
		db.run(
			"INSERT INTO files (id,path,content,is_binary,size_bytes,created_at,modified_at,created_by) VALUES ('private','mcp-resource/private',?,1,5,?,?,'other')",
			["c2VjcmV0", at(0), at(0)],
		);
		add(
			"user",
			JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "private", media_type: "image/png" },
				},
			]),
			at(1),
		);
		backend = new CapturingBackend(true);
		router = new ModelRouter(new Map([["model-a", backend]]), "model-a");
	};
	const addSystemTask = (id = "system-task") => {
		db.run(
			"INSERT INTO tasks (id,type,status,trigger_spec,thread_id,owner_user_id,created_at,modified_at) VALUES (?,'event','pending','{}',?,?,?,?)",
			[id, threadId, SYSTEM_TASK_OWNER, at(0), at(0)],
		);
	};

	it("drops a system task's private file on the user's next turn (#912)", async () => {
		addPrivateRef();
		addSystemTask();
		// The scheduler accepts an already-bound system task in a human thread.
		expect(
			resolveTaskExecutionOwnership(
				db,
				{ id: "system-task", type: "event", thread_id: threadId, owner_user_id: SYSTEM_TASK_OWNER },
				"operator",
			).ok,
		).toBe(true);
		await run({ taskId: "system-task" });
		expect(backend.lastWire()).toContain("c2VjcmV0");
		add("user", "next", now());
		await run();
		expect(backend.lastWire()).not.toContain("c2VjcmV0");
		expect(paths[1]).toEqual({ path: "cold", reason: "read-scope-change" });
		add("user", "same scope", now());
		await run();
		expect(paths[2]).toEqual({ path: "warm", reason: "warm-eligible" });
	});

	it("adds no cold turns when a single-user operator alternates task and human turns (#912)", async () => {
		operatorName = "operator";
		const userId = hostOperatorUserId({ allowlist: { default_web_user: operatorName } })!;
		db.run("UPDATE threads SET user_id = ? WHERE id = ?", [userId, threadId]);
		addPrivateRef();
		addSystemTask();
		await run({ taskId: "system-task", userId });
		add("user", "operator turn", now());
		await run({ userId });
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(backend.lastWire()).toContain("c2VjcmV0");
	});

	it("keeps equivalent system scopes warm even when the task changes (#912)", async () => {
		addPrivateRef();
		addSystemTask();
		addSystemTask("another-task");
		await run({ taskId: "system-task" });
		add("user", "next", now());
		await run({ taskId: "another-task" });
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(backend.lastWire()).toContain("c2VjcmV0");
	});

	it("passes the real restricted caller when rebuilding mid-run (#912)", async () => {
		addPrivateRef();
		const id = add("user", "edit me", at(2));
		backend.script.push(() => toolCall("call-1"));
		onProbe = () => redactMessage(db, id, SITE);
		await run(probeTools());
		expect(backend.calls).toHaveLength(2);
		expect(JSON.stringify(backend.calls)).not.toContain("c2VjcmV0");
	});

	it("passes the real restricted caller to a relayed run (#912)", async () => {
		addPrivateRef();
		const payloads = await relayToTwoHosts(() => {});
		expect(payloads).toHaveLength(2);
		expect(payloads.join()).not.toContain("c2VjcmV0");
	});

	it("keeps the system caller's access through a mid-run rebuild (#912)", async () => {
		addPrivateRef();
		addSystemTask();
		const id = add("user", "edit me", at(2));
		backend.script.push(() => toolCall("call-1"));
		onProbe = () => redactMessage(db, id, SITE);
		await run({ ...probeTools(), taskId: "system-task" });
		expect(backend.calls).toHaveLength(2);
		for (const call of backend.calls) expect(JSON.stringify(call.messages)).toContain("c2VjcmV0");
	});

	it("passes the system task caller to a relayed run (#912)", async () => {
		addPrivateRef();
		addSystemTask();
		const payloads = await relayToTwoHosts(() => {}, { taskId: "system-task" });
		expect(payloads).toHaveLength(2);
		for (const payload of payloads) {
			expect(payload).toContain("c2VjcmV0");
			expect(JSON.parse(payload).taskId).toBe("system-task");
		}
	});

	it("does not send redacted text from a warm thread", async () => {
		const secretId = add("user", SECRET, at(1));
		await run();
		expect(backend.lastWire()).toContain(SECRET);

		add("user", "second", now());
		await run();
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(backend.lastWire()).toContain(SECRET);

		expect(redactMessage(db, secretId, SITE).ok).toBe(true);
		add("user", "third", now());
		await run();
		expect(backend.lastWire()).not.toContain(SECRET);
		expect(backend.lastWire()).toContain("[redacted]");
		expect(paths[2]).toEqual({ path: "cold", reason: "history-changed" });

		// One rebuild, then warm again.
		add("user", "fourth", now());
		await run();
		expect(paths[3]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(backend.lastWire()).not.toContain(SECRET);
	});

	it("does not send text of a message deleted after it was cached", async () => {
		const id = add("user", SECRET, at(1));
		await run();
		db.run("UPDATE messages SET deleted = 1, modified_at = ? WHERE id = ?", [now(), id]);
		add("user", "next", now());
		await run();
		expect(backend.lastWire()).not.toContain(SECRET);
	});

	it("honors a redaction whose synced modified_at predates the cached assembly", async () => {
		const id = add("user", SECRET, at(1));
		await run();
		db.run("UPDATE messages SET content = '[redacted]', modified_at = ? WHERE id = ?", [at(2), id]);
		add("user", "next", now());
		await run();
		expect(backend.lastWire()).not.toContain(SECRET);
	});

	it("stops sending a message redacted while a run is between model calls", async () => {
		const id = add("user", SECRET, at(1));
		add("user", "use the probe", at(2));
		backend.script.push(() => toolCall("call-1"));
		onProbe = () => redactMessage(db, id, SITE);
		await run(probeTools());
		expect(backend.calls).toHaveLength(2);
		expect(JSON.stringify(backend.calls[0].messages)).toContain(SECRET);
		expect(backend.lastWire()).not.toContain(SECRET);
		expect(backend.lastWire()).toContain("probed");
	});

	it("shows a background result whose placeholder another turn already cached", async () => {
		add("user", "start it", at(1));
		add(
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "bg", name: "probe", input: {} }]),
			at(2),
		);
		add("tool_result", "placeholder: running", at(3), {
			toolName: "bg",
			metadata: '{"background":true}',
		});
		await run();
		expect(backend.lastWire()).toContain("placeholder: running");

		resolveDeferredToolResult(db, threadId, "bg", "the background answer", false, SITE);
		await run();
		expect(backend.lastWire()).toContain("the background answer");
		// #1099: the placeholder the model saw stays; the result follows it as its own message.
		expect(backend.lastWire()).toContain("placeholder: running");
		expect(backend.lastWire()).toContain("this is the call's actual result");
	});

	it("#1099: a background result arriving between turns keeps the sent bytes and the next turn warm", async () => {
		add("user", "start it", at(1));
		add(
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "bg", name: "probe", input: {} }]),
			at(2),
		);
		add("tool_result", "placeholder: running", at(3), {
			toolName: "bg",
			metadata: '{"background":true}',
		});
		await run();
		const firstSent = JSON.stringify(backend.calls[0].messages);
		expect(firstSent).toContain("placeholder: running");

		resolveDeferredToolResult(db, threadId, "bg", "the background answer", false, SITE);
		await run();
		const second = backend.calls[1].messages;
		// What the model already saw is a byte-for-byte prefix of the wake turn's request.
		const prefix = JSON.stringify(second.slice(0, backend.calls[0].messages.length - 1));
		const sentPrefix = JSON.stringify(
			backend.calls[0].messages.slice(0, backend.calls[0].messages.length - 1),
		);
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(prefix).toBe(sentPrefix);
		expect(backend.lastWire()).toContain("the background answer");
	});

	describe("#1099 projected background deliveries", () => {
		const seed = () => {
			add("user", "start it", at(1));
			add(
				"tool_call",
				JSON.stringify([{ type: "tool_use", id: "bg", name: "probe", input: {} }]),
				at(2),
			);
			return add("tool_result", "placeholder: running", at(3), {
				toolName: "bg",
				metadata: '{"background":true}',
			});
		};
		const deliver = () =>
			resolveDeferredToolResult(db, threadId, "bg", "the background answer", false, SITE);
		const stable = (i: number, upTo?: number) =>
			JSON.stringify(
				backend.calls[i].messages
					.slice(0, upTo ?? backend.calls[i].messages.length - 1)
					.filter((m) => m.role !== "cache"),
			);
		const count = (s: string, needle: string) => s.split(needle).length - 1;

		it("cold and warm send equal bytes, and a restart sends the result exactly once", async () => {
			seed();
			await run();
			deliver();
			await run();
			expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
			const warmLen = backend.calls[1].messages.length - 1;
			store = new InMemoryTurnStateStore();
			await run();
			expect(paths[2].path).toBe("cold");
			const cold = backend.calls[2].messages.filter((m) => m.role !== "cache");
			const warm = backend.calls[1].messages.slice(0, warmLen).filter((m) => m.role !== "cache");
			expect(JSON.stringify(cold.slice(0, warm.length))).toBe(JSON.stringify(warm));
			const wire = backend.lastWire();
			expect(count(wire, "the background answer")).toBe(1);
			expect(count(wire, "placeholder: running")).toBe(1);
			expect(stable(2).length).toBeGreaterThan(0);
		});

		it("redaction after delivery, before the next turn, keeps the text out", async () => {
			const id = seed();
			await run();
			deliver();
			expect(redactMessage(db, id, SITE).ok).toBe(true);
			await run();
			expect(paths[1].path).toBe("cold");
			expect(backend.lastWire()).not.toContain("the background answer");
			expect(backend.lastWire()).not.toContain("placeholder: running");
		});

		it("redaction after the delivery was sent keeps the text out of later requests", async () => {
			const id = seed();
			await run();
			deliver();
			await run();
			expect(backend.lastWire()).toContain("the background answer");
			expect(redactMessage(db, id, SITE).ok).toBe(true);
			await run();
			expect(paths[2].path).toBe("cold");
			expect(backend.lastWire()).not.toContain("the background answer");
			expect(backend.lastWire()).not.toContain("placeholder: running");
		});

		it("a purge of the delivered row hides the placeholder and the result", async () => {
			const id = seed();
			await run();
			deliver();
			await run();
			add("purge", JSON.stringify({ target_ids: [id], summary: "probe ran" }), now());
			await run();
			expect(paths[2].path).toBe("cold");
			expect(backend.lastWire()).not.toContain("the background answer");
			expect(backend.lastWire()).not.toContain("placeholder: running");
		});

		for (const [owner, visible] of [
			["u", true],
			["other", false],
		] as const) {
			it(`sends a background image as media, warm and cold, when the file belongs to ${owner}`, async () => {
				db.run(
					"INSERT INTO files (id,path,content,is_binary,size_bytes,created_at,modified_at,created_by) VALUES ('shot','mcp-resource/shot',?,1,5,?,?,?)",
					["c2VjcmV0", at(0), at(0), owner],
				);
				backend = new CapturingBackend(true);
				router = new ModelRouter(new Map([["model-a", backend]]), "model-a");
				seed();
				await run();
				const content = JSON.stringify([
					{
						type: "image",
						source: { type: "file_ref", file_id: "shot", media_type: "image/png" },
					},
				]);
				resolveDeferredToolResult(db, threadId, "bg", content, false, SITE);
				await run();
				store = new InMemoryTurnStateStore();
				await run();
				expect(paths[1].path).toBe("warm");
				expect(paths[2].path).toBe("cold");
				const sent = [1, 2].map((i) =>
					backend.calls[i].messages.find(
						(m) =>
							m.role === "developer" &&
							JSON.stringify(m.content).includes("the call's actual result"),
					),
				);
				for (const message of sent) {
					const blocks = message?.content as Array<{ type: string; source?: { data?: string } }>;
					expect(Array.isArray(blocks)).toBe(true);
					expect(blocks[1].type).toBe(visible ? "image" : "text");
					expect(blocks[1].source?.data).toBe(visible ? "c2VjcmV0" : undefined);
				}
				expect(JSON.stringify(sent[1])).toBe(JSON.stringify(sent[0]));
			});
		}

		it("a delivery while a turn is running is sent once, after the bytes already sent", async () => {
			seed();
			backend.script.push(() => toolCall("call-1"));
			onProbe = deliver;
			await run(probeTools());
			expect(backend.calls).toHaveLength(2);
			const sentLen = backend.calls[0].messages.filter((m) => m.role !== "cache").length - 1;
			const history = (i: number) =>
				JSON.stringify(
					backend.calls[i].messages.filter((m) => m.role !== "cache").slice(0, sentLen),
				);
			expect(history(1)).toBe(history(0));
			expect(count(backend.lastWire(), "the background answer")).toBe(1);
			expect(count(backend.lastWire(), "placeholder: running")).toBe(1);

			add("user", "next", now());
			await run(probeTools());
			expect(history(2)).toBe(history(0));
			expect(count(backend.lastWire(), "the background answer")).toBe(1);
			expect(count(backend.lastWire(), "placeholder: running")).toBe(1);
		});

		it("an old in-place delivered row renders as before", async () => {
			add("user", "start it", at(1));
			add(
				"tool_call",
				JSON.stringify([{ type: "tool_use", id: "bg", name: "probe", input: {} }]),
				at(2),
			);
			add("tool_result", "the old answer", at(3), {
				toolName: "bg",
				metadata: '{"background_delivered":true}',
			});
			await run();
			expect(backend.lastWire()).toContain('"content":"the old answer"');
			expect(backend.lastWire()).not.toContain("this is the call's actual result");
		});
	});

	it("stays warm when a background result lands on a row the delta still has to read", async () => {
		add("user", "hello", at(1));
		await run();
		add(
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "bg", name: "probe", input: {} }]),
			now(),
		);
		add("tool_result", "placeholder: running", now(), { toolName: "bg" });
		resolveDeferredToolResult(db, threadId, "bg", "the background answer", false, SITE);
		await run();
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(backend.lastWire()).toContain("the background answer");
	});

	it("shows an older row that synced in after the thread was cached", async () => {
		add("user", "first", at(1));
		add("user", "newest question", at(10));
		await run();
		add("user", "written earlier on another host", at(5));
		await run();
		const wire = backend.lastWire();
		expect(wire).toContain("written earlier on another host");
		expect(wire.indexOf("written earlier")).toBeLessThan(wire.indexOf("newest question"));
		expect(paths[1]).toEqual({ path: "cold", reason: "history-changed" });
	});

	it("shows a row that shares the cursor's millisecond", async () => {
		add("user", "first", "2999-01-01T00:00:00.000Z");
		await run();
		add("user", "same millisecond", "2999-01-01T00:00:00.000Z");
		await run();
		expect(backend.lastWire()).toContain("same millisecond");
		expect(backend.lastWire().split("same millisecond")).toHaveLength(2);
		expect(paths[1]).toEqual({ path: "cold", reason: "history-changed" });
	});

	it("keeps cached bytes for metadata stamps and for edits in other threads", async () => {
		const id = add("user", "first", at(1));
		await run();
		const prefix = JSON.stringify(backend.calls[0].messages[0]);
		const system = backend.calls[0].system;

		writeMessageMetadata(db, id, { discord_delivery: "x" }, SITE);
		db.run(
			"INSERT INTO messages (id,thread_id,role,content,host_origin,created_at,modified_at,deleted) VALUES ('other','other-thread','user','x','h',?,?,0)",
			[at(1), at(1)],
		);
		redactMessage(db, "other", SITE);
		add("user", "second", now());
		await run();
		expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
		expect(JSON.stringify(backend.calls[1].messages[0])).toBe(prefix);
		expect(backend.calls[1].system).toBe(system);
	});

	it("applies a persona edit on the next turn of a warm thread", async () => {
		const setPersona = (value: string) =>
			db.run(
				"INSERT OR REPLACE INTO cluster_config (key,value,modified_at) VALUES ('persona',?,?)",
				[value, now()],
			);
		setPersona("PERSONA-ONE");
		add("user", "first", at(1));
		await run();
		expect(backend.lastWire()).toContain("PERSONA-ONE");
		setPersona("PERSONA-TWO");
		add("user", "second", now());
		await run();
		expect(backend.lastWire()).toContain("PERSONA-TWO");
		expect(backend.lastWire()).not.toContain("PERSONA-ONE");
		expect(paths[1]).toEqual({ path: "cold", reason: "persona-change" });
	});

	it("does not start a normal turn from a no-history run's context", async () => {
		add("user", "earlier conversation", at(1));
		await run({ noHistory: true });
		expect(backend.lastWire()).not.toContain("earlier conversation");
		add("user", "normal turn", now());
		await run();
		expect(backend.lastWire()).toContain("earlier conversation");
	});

	it("does not let a no-history run replace a normal turn's warm state", async () => {
		add("user", "earlier conversation", at(1));
		await run();
		const stored = store.get(threadId);
		await run({ noHistory: true });
		expect(store.get(threadId)).toBe(stored);
	});

	it("rebuilds the frame when the thread's model changes mid-run", async () => {
		const second = new CapturingBackend(true, 100_000);
		router = new ModelRouter(
			new Map<string, LLMBackend>([
				["model-a", backend],
				["model-b", second],
			]),
			"model-a",
		);
		add(
			"user",
			JSON.stringify([
				{ type: "text", text: "look" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
			]),
			at(1),
		);
		db.run("UPDATE threads SET model_hint = 'model-a' WHERE id = ?", [threadId]);
		// Routing demands vision only for images in the five newest rows.
		for (let i = 2; i < 8; i++) add("user", `text ${i}`, at(i));
		backend.script.push(() => toolCall("call-1"));
		onProbe = () => db.run("UPDATE threads SET model_hint = 'model-b' WHERE id = ?", [threadId]);
		await run({ modelId: "model-a", ...probeTools() });

		expect(backend.calls).toHaveLength(1);
		expect(JSON.stringify(backend.calls[0].messages)).not.toContain("aGVsbG8=");
		expect(second.calls).toHaveLength(1);
		expect(second.lastWire()).toContain("aGVsbG8=");
		expect(second.lastWire()).toContain("probed");
		const debug = db.query("SELECT context_debug FROM turns WHERE model_id = 'model-b'").get() as {
			context_debug: string;
		};
		expect(JSON.parse(debug.context_debug).contextWindow).toBe(100_000);
	});

	/** Relay one run to two silent hosts, calling `between` once the first was asked. Returns both payloads. */
	const relayToTwoHosts = async (
		between: () => void,
		config: Partial<AgentLoopConfig> = {},
	): Promise<string[]> => {
		for (const site of ["peer-1", "peer-2"]) {
			db.run(
				"INSERT INTO hosts (site_id,host_name,models,work_spool_capable,online_at,modified_at,deleted) VALUES (?,?,?,1,?,?,0)",
				[
					site,
					site,
					JSON.stringify([
						{
							id: "m1",
							logical_model: "m1",
							route_id: `${site}:p:m1`,
							capabilities: backend.capabilities(),
						},
					]),
					now(),
					now(),
				],
			);
		}
		let done = false;
		onLog = (message) => {
			if (done || message !== "RELAY_STREAM: request enqueued") return;
			done = true;
			between();
		};
		await run({ modelId: "m1", ...config });
		return (
			db
				.query(
					"SELECT payload FROM durable_work WHERE kind = 'inference' ORDER BY created_at, rowid",
				)
				.all() as Array<{ payload: string }>
		)
			.map((row) => row.payload)
			.filter((payload) => !payload.includes("You are maintaining a running summary"));
	};

	describe("an edit between attempts of one model call", () => {
		let secretId: string;
		const redact = () => {
			expect(redactMessage(db, secretId, SITE).ok).toBe(true);
		};
		const wire = (call: number) => JSON.stringify(backend.calls[call]?.messages);
		const expectRedactedRetry = () => {
			expect(backend.calls).toHaveLength(2);
			expect(wire(0)).toContain(SECRET);
			expect(wire(1)).toContain("[redacted]");
			expect(wire(1)).not.toContain(SECRET);
		};
		const failWith = (error: Error) => () => {
			redact();
			throw error;
		};
		beforeEach(() => {
			secretId = add("user", SECRET, at(1));
		});

		it("is honored by the first attempt of the first call", async () => {
			let done = false;
			await run({
				onActivity: () => {
					if (!done) redact();
					done = true;
				},
			});
			expect(backend.calls).toHaveLength(1);
			expect(wire(0)).toContain("[redacted]");
			expect(wire(0)).not.toContain(SECRET);
		});

		it("is honored when it lands while the provider counts tokens", async () => {
			backend.countTokens = async () => {
				redact();
				return 10;
			};
			await run();
			expect(backend.calls).toHaveLength(1);
			expect(wire(0)).not.toContain(SECRET);
		});

		/** Fires once the run has started, then calls `onRebuild` as each rebuild finishes. */
		const redactThenOnRebuild = (onRebuild: (rebuilds: number) => void) => {
			let rebuilds = 0;
			let started = false;
			onLog = (message) => {
				if (started && message === "[agent-loop] Context assembled") onRebuild(++rebuilds);
			};
			return {
				onActivity: () => {
					if (!started) redact();
					started = true;
				},
			};
		};

		it("causes one more rebuild when another edit lands during the first", async () => {
			const otherId = add("user", "another secret", at(2));
			let total = 0;
			await run(
				redactThenOnRebuild((rebuilds) => {
					total = rebuilds;
					if (rebuilds === 1) redactMessage(db, otherId, SITE);
				}),
			);
			expect(total).toBe(2);
			expect(backend.calls).toHaveLength(1);
			expect(wire(0)).not.toContain(SECRET);
			expect(wire(0)).not.toContain("another secret");
		});

		it("stops rebuilding and sends nothing once the run is cancelled", async () => {
			const controller = new AbortController();
			const busyId = add("user", "busy", at(2));
			let total = 0;
			await run({
				abortSignal: controller.signal,
				...redactThenOnRebuild((rebuilds) => {
					total = rebuilds;
					if (rebuilds === 2) controller.abort();
					// Without the abort check the loop would never end; five is enough to show it.
					if (rebuilds < 5)
						db.run("UPDATE messages SET content = ? WHERE id = ?", [`edit ${rebuilds}`, busyId]);
				}),
			});
			expect(total).toBe(2);
			expect(backend.calls).toHaveLength(0);
		});

		it("is not sent when the run is cancelled while the provider counts tokens", async () => {
			const controller = new AbortController();
			backend.countTokens = async () => {
				redact();
				controller.abort();
				return 10;
			};
			await run({ abortSignal: controller.signal });
			expect(backend.calls).toHaveLength(0);
		});

		it("is honored by a transient-error retry", async () => {
			backend.script.push(failWith(new LLMError("server error", "p", 503)));
			await run();
			expectRedactedRetry();
		});

		it("is honored by a 429 retry", async () => {
			backend.script.push(failWith(new LLMError("slow down", "p", 429, undefined, 1)));
			await run();
			expectRedactedRetry();
		});

		it("is honored by an auth-refresh retry", async () => {
			backend.script.push(() => {
				throw new LLMError("unauthorized", "p", 401);
			});
			backend.refreshAuth = async () => {
				redact();
				return true;
			};
			await run();
			expectRedactedRetry();
		});

		it("is honored by a silence-timeout retry", async () => {
			backend.script.push((params) => {
				redact();
				return new Promise((_resolve, reject) =>
					params.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
				);
			});
			await run({ silenceTimeoutMs: 50 });
			expectRedactedRetry();
		});

		it("is honored by an auxiliary loop's retry", async () => {
			backend.script.push(failWith(new LLMError("slow down", "p", 429, undefined, 1)));
			await run({}, AuxAgentLoop as never);
			expectRedactedRetry();
		});

		it("is honored by the next relay host", async () => {
			const payloads = await relayToTwoHosts(redact);
			expect(payloads.map((payload) => JSON.parse(payload).route_id)).toEqual([
				"peer-1:p:m1",
				"peer-2:p:m1",
			]);
			expect(payloads[0]).toContain(SECRET);
			expect(payloads[1]).toContain("[redacted]");
			expect(payloads[1]).not.toContain(SECRET);
		});
	});

	/** Text the prompt repeats from elsewhere (#909): erasing it edits no row of this thread. */
	describe("redacting text quoted from another thread", () => {
		const addSibling = () => {
			const when = now();
			db.run(
				"INSERT INTO threads (id,user_id,interface,host_origin,created_at,last_message_at,modified_at,summary,summary_through) VALUES ('sib','u','web','h',?,?,?,?,?)",
				[when, when, when, `recap: ${SECRET}`, when],
			);
			db.run(
				"INSERT INTO messages (id,thread_id,role,content,host_origin,created_at,modified_at,deleted) VALUES ('sib-m','sib','user',?,'h',?,?,0)",
				[SECRET, when, when],
			);
		};
		const addPinnedMemory = () =>
			db.run(
				"INSERT INTO semantic_memory (id,key,value,source,tier,created_at,modified_at,deleted) VALUES ('mem','note',?,'sib','pinned',?,?,0)",
				[SECRET, at(1), at(1)],
			);
		const redactSibling = () => expect(redactMessage(db, "sib-m", SITE).ok).toBe(true);
		const places = {
			"a sibling summary in the prompt": { put: addSibling, erase: redactSibling, part: "system" },
			"a sibling summary in the tail": {
				put: () => {
					addSibling();
					// Summarized before and idle since, so sibling news goes to the tail.
					db.run("UPDATE threads SET summary = 'own', summary_through = ? WHERE id = ?", [
						at(0),
						threadId,
					]);
				},
				erase: redactSibling,
				part: "messages",
			},
			"a sibling title in the tail": {
				put: () => {
					addSibling();
					db.run(
						"UPDATE threads SET title = ?, summary = NULL, summary_through = NULL WHERE id = 'sib'",
						[`About ${SECRET}`],
					);
				},
				erase: redactSibling,
				part: "messages",
			},
			"a pinned memory": {
				put: addPinnedMemory,
				erase: () => expect(redactThread(db, "sib", SITE).ok).toBe(true),
				part: "system",
			},
		} as const;
		const part = (call: number, name: "system" | "messages") =>
			JSON.stringify(backend.calls[call]?.[name]);
		const whole = (call: number) =>
			JSON.stringify([backend.calls[call]?.system, backend.calls[call]?.messages]);

		for (const [name, place] of Object.entries(places)) {
			describe(name, () => {
				const runs = {
					"a main run": () => run(probeTools()),
					"an auxiliary run": () => run(probeTools(), AuxAgentLoop as never),
					"a no-history task run": () =>
						run({ ...probeTools(), noHistory: true, taskId: "task", runStartedAt: at(0) }),
					"a no-history run that cannot re-read its rows": () =>
						run({ ...probeTools(), noHistory: true }),
				};
				beforeEach(() => {
					place.put();
					add("user", "the question", at(1));
				});

				for (const [kind, start] of Object.entries(runs)) {
					it(`is not resent by a retry of ${kind}`, async () => {
						backend.script.push(() => {
							place.erase();
							throw new LLMError("server error", "p", 503);
						});
						await start();
						expect(backend.calls).toHaveLength(2);
						expect(part(0, place.part)).toContain(SECRET);
						expect(whole(1)).not.toContain(SECRET);
					});

					it(`is not resent after a tool call in ${kind}, which keeps its result`, async () => {
						backend.script.push(() => toolCall("call-1"));
						onProbe = place.erase;
						await start();
						expect(backend.calls).toHaveLength(2);
						expect(part(0, place.part)).toContain(SECRET);
						expect(whole(1)).not.toContain(SECRET);
						expect(whole(1)).toContain("probed");
					});
				}

				it("is not sent by the next turn of a warm thread", async () => {
					await run();
					expect(part(0, place.part)).toContain(SECRET);
					place.erase();
					add("user", "second", now());
					await run();
					expect(whole(1)).not.toContain(SECRET);
					// The tail is rebuilt every turn, so only quoted prompt text costs a rebuild.
					expect(paths[1]).toEqual(
						place.part === "system"
							? { path: "cold", reason: "source-redacted" }
							: { path: "warm", reason: "warm-eligible" },
					);
					add("user", "third", now());
					await run();
					expect(paths[2]).toEqual({ path: "warm", reason: "warm-eligible" });
				});

				it("is not sent to the next relay host", async () => {
					const payloads = await relayToTwoHosts(place.erase);
					expect(payloads).toHaveLength(2);
					expect(payloads[0]).toContain(SECRET);
					expect(payloads[1]).not.toContain(SECRET);
				});
			});
		}

		it("checks the refreshed tail, not the first one", async () => {
			add("user", "the question", at(1));
			db.run("UPDATE threads SET summary = 'own', summary_through = ? WHERE id = ?", [
				at(0),
				threadId,
			]);
			backend.script.push(() => toolCall("call-1"));
			onProbe = () => {
				addSibling();
				// The run's own rows end the idle period that puts sibling news in the tail.
				db.run("UPDATE threads SET last_message_at = ? WHERE id = ?", [at(0), threadId]);
			};
			// Counting starts after the refresh, so only the refreshed tail can hold the summary.
			const counted: string[] = [];
			backend.countTokens = async (params) => {
				counted.push(JSON.stringify(params.messages));
				if (counted.length === 2) redactSibling();
				return 10;
			};
			await run(probeTools());
			expect(backend.calls).toHaveLength(2);
			expect(counted[0]).not.toContain(SECRET);
			expect(counted[1]).toContain(SECRET);
			expect(whole(1)).not.toContain(SECRET);
		});

		it("keeps a thread warm across an ordinary memory edit", async () => {
			addPinnedMemory();
			add("user", "first", at(1));
			await run();
			db.run("UPDATE semantic_memory SET value = 'edited', modified_at = ? WHERE id = 'mem'", [
				now(),
			]);
			add("user", "second", now());
			await run();
			expect(paths[1]).toEqual({ path: "warm", reason: "warm-eligible" });
			expect(backend.calls[1].system).toBe(backend.calls[0].system);
		});
	});
});

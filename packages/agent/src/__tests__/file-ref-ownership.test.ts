/**
 * #865: `file_ref` blocks resolve only files the thread's user may read, on the
 * cold path, the warm delta, the driver fallback and the relay consumer.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import type { BackendCapabilities, ChatParams, LLMMessage, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { SYSTEM_TASK_OWNER, TypedEventEmitter } from "@bound/shared";
import { createFileRefResolver } from "../agent-loop-utils";
import { assembleContext } from "../context-assembly";
import { RelayProcessor } from "../relay-processor";
import { substituteWarmDelta } from "../warm-reduction";
import { waitFor } from "./helpers";

const NOW = "2026-01-01T00:00:00.000Z";
const BYTES = "QUxJQ0U=";
const VISION = { vision: true, max_context: 100_000 } as BackendCapabilities;
const FILES = [
	["owned", "mcp-resource/owned", "alice"],
	["unowned", "/home/user/uploads/legacy.png", null],
	["capture", "/home/user/.refusal-captures/h/c.txt", null],
	["shared", "/home/user/shared.png", null],
] as const;

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const user of ["alice", "bob", "operator", SYSTEM_TASK_OWNER]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', ?, ?, ?, 0)",
			[`t-${user}`, user, NOW, NOW, NOW],
		);
	}
	for (const [id, path, owner] of FILES) {
		db.run(
			"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 1, 5, ?, ?, 0, ?)",
			[id, path, BYTES, NOW, NOW, owner],
		);
	}
});

afterEach(() => db.close());

const blocks = (id: string) => [
	{ type: "image", source: { type: "file_ref", file_id: id, media_type: "image/png" } },
	{ type: "document", source: { type: "file_ref", file_id: id, media_type: "application/pdf" } },
];

function cold(user: string, id: string): string {
	db.run("DELETE FROM messages");
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin) VALUES ('m', ?, 'user', ?, ?, ?, 'h')",
		[`t-${user}`, JSON.stringify(blocks(id)), NOW, NOW],
	);
	const { messages } = assembleContext({
		db,
		threadId: `t-${user}`,
		userId: user,
		operatorUserId: "operator",
		contextWindow: 100_000,
		targetCapabilities: VISION,
	});
	return JSON.stringify(messages.filter((m) => m.role === "user"));
}

function warm(user: string, id: string): string {
	const { messages } = substituteWarmDelta({
		delta: [{ role: "user", content: blocks(id) } as unknown as LLMMessage],
		carried: [],
		targetCapabilities: VISION,
		db,
		caller: { threadId: `t-${user}`, operatorUserId: "operator" },
	});
	return JSON.stringify(messages);
}

const driver = (user: string, id: string) =>
	String(createFileRefResolver(db, { threadId: `t-${user}`, operatorUserId: "operator" })(id));

/** What the executing host's backend can resolve for a relayed turn of this thread. */
async function relayed(threadId: string, id: string, taskId?: string): Promise<string> {
	let params: ChatParams | undefined;
	const backend = {
		async *chat(p: ChatParams): AsyncGenerator<StreamChunk> {
			params = p;
			yield {
				type: "done",
				usage: {
					input_tokens: 1,
					output_tokens: 1,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		},
		capabilities: () => VISION,
	};
	const log = { debug() {}, info() {}, warn() {}, error() {} };
	const processor = new RelayProcessor(
		db,
		"target",
		new Map(),
		new ModelRouter(new Map([["m", backend as never]]), "m"),
		log,
		new TypedEventEmitter(),
	);
	const at = new Date().toISOString();
	const entry = crypto.randomUUID();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, stream_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, 'target', 'inference', ?, ?, ?, 'pending', 0, ?, ?, 'target', ?)`,
		[
			entry,
			JSON.stringify({
				threadId,
				taskId,
				model: "m",
				segments: [{ kind: "inline", message: { role: "user", content: "hi" } }],
				nowMs: 0,
				timeout_ms: 5000,
			}),
			entry,
			entry,
			at,
			new Date(Date.now() + 60_000).toISOString(),
			at,
		],
	);
	const handle = processor.start(10);
	try {
		await waitFor(() => params !== undefined, { message: "backend not called" });
		return String(params?.resolveFileRef?.(id));
	} finally {
		handle.stop();
	}
}

describe.each([
	["cold assembly", cold],
	["warm delta", warm],
	["driver fallback", driver],
] as const)("file_ref in %s (#865)", (_name, resolve) => {
	it("gives another user's file the same result as a missing one", () => {
		for (const id of ["owned", "unowned", "capture"]) {
			const out = resolve("bob", id);
			expect(out).not.toContain(BYTES);
			expect(out.replaceAll(id, "X")).toBe(resolve("bob", "gone").replaceAll("gone", "X"));
		}
	});

	it("still resolves the user's own and shared files, and everything for the operator", () => {
		expect(resolve("alice", "owned")).toContain(BYTES);
		expect(resolve("bob", "shared")).toContain(BYTES);
		for (const [id] of FILES) {
			expect(resolve("operator", id)).toContain(BYTES);
			expect(resolve(SYSTEM_TASK_OWNER, id)).toContain(BYTES);
		}
	});
});

describe("file_ref on the relay consumer (#865)", () => {
	it("resolves for the relayed thread's user only", async () => {
		expect(await relayed("t-bob", "owned")).toBe("null");
		expect(await relayed("t-alice", "owned")).toBe(BYTES);
		expect(await relayed(`t-${SYSTEM_TASK_OWNER}`, "capture")).toBe(BYTES);
		expect(await relayed("t-unknown", "owned")).toBe("null");
	});

	it("preserves the task caller as well as the thread caller (#912)", async () => {
		db.run(
			"INSERT INTO tasks (id,type,status,trigger_spec,thread_id,owner_user_id,created_at,modified_at) VALUES ('system-task','event','pending','{}','t-bob',?,?,?)",
			[SYSTEM_TASK_OWNER, NOW, NOW],
		);
		expect(await relayed("t-bob", "owned", "system-task")).toBe(BYTES);
		expect(await relayed("t-bob", "owned")).toBe("null");
	});
});

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	acknowledgeClientToolCall,
	applySchema,
	awaitExternalWakeOutcome,
	hasPending,
	insertRow,
	ThreadExecutor,
} from "@bound/core";
import type { ChatParams, LLMBackend, StreamChunk } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { acceptExternalWakeContinuation } from "../external-wake-continuation";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";
import { nameClientResults, waitFor } from "./helpers";

// --- Shared fixtures ------------------------------------------------------

const createMockEventBus = (): TypedEventEmitter => {
	return new (require("@bound/shared").TypedEventEmitter)();
};

const createTrackedEventBus = (): {
	eventBus: TypedEventEmitter;
	emitted: Array<{ event: string; args: unknown }>;
} => {
	const eventBus = createMockEventBus();
	const emitted: Array<{ event: string; args: unknown }> = [];
	const originalEmit = eventBus.emit.bind(eventBus);
	eventBus.emit = ((event: string, ...args: unknown[]) => {
		emitted.push({ event, args: args[0] });
		return originalEmit(event, ...args);
	}) as typeof eventBus.emit;
	return { eventBus, emitted };
};

const createMockLogger = (): Logger => ({
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
});

// A backend that yields a scripted set of chunks, capturing the ChatParams it
// was invoked with so tests can assert alias/clamp behavior.
class ScriptedBackend implements LLMBackend {
	public capturedParams: ChatParams[] = [];
	private gen: () => AsyncGenerator<StreamChunk>;
	private caps: ReturnType<LLMBackend["capabilities"]>;

	constructor(
		gen?: () => AsyncGenerator<StreamChunk>,
		caps?: Partial<ReturnType<LLMBackend["capabilities"]>>,
	) {
		this.gen =
			gen ??
			async function* () {
				yield { type: "text" as const, content: "ok" };
				yield {
					type: "done" as const,
					usage: {
						input_tokens: 3,
						output_tokens: 2,
						cache_write_tokens: null,
						cache_read_tokens: null,
						estimated: false,
					},
				};
			};
		this.caps = {
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 8000,
			...caps,
		};
	}

	async *chat(params: ChatParams) {
		this.capturedParams.push(params);
		yield* this.gen();
	}

	capabilities() {
		return this.caps;
	}
}

function makeRouter(model = "test-model", backend?: LLMBackend): ModelRouter {
	const backends = new Map<string, LLMBackend>();
	backends.set(model, backend ?? new ScriptedBackend());
	return new ModelRouter(backends, model);
}

// Insert a self-loopback durable_work request row (source_site == processor
// site) so its response rides the LOCAL_WORK_TARGET lane and is readable by
// ref_id on the same DB.
const SITE = "target-site";

function insertDurableRequest(
	db: Database,
	entry: {
		id: string;
		kind: string;
		payload: string;
		refId?: string | null;
		streamId?: string | null;
		idempotencyKey?: string | null;
		sourceSite?: string;
		traceContext?: string | null;
		expiresAt?: string;
	},
): void {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, ref_id, stream_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at, trace_context)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
		[
			entry.id,
			SITE,
			entry.kind,
			entry.payload,
			entry.idempotencyKey ?? entry.id,
			entry.refId ?? null,
			entry.streamId ?? null,
			now,
			entry.expiresAt ?? new Date(Date.now() + 60000).toISOString(),
			entry.sourceSite ?? SITE,
			now,
			entry.traceContext ?? null,
		],
	);
}

function readResponse(
	db: Database,
	requestId: string,
	kind: "result" | "error",
): { kind: string; payload: string } | null {
	return db
		.query(
			"SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind = ? ORDER BY created_at ASC LIMIT 1",
		)
		.get(requestId, kind) as { kind: string; payload: string } | null;
}

function countStreamRows(db: Database, streamId: string): { chunks: number; ends: number } {
	const chunks = (
		db
			.query("SELECT COUNT(*) as n FROM durable_work WHERE stream_id = ? AND kind = 'stream_chunk'")
			.get(streamId) as { n: number }
	).n;
	const ends = (
		db
			.query("SELECT COUNT(*) as n FROM durable_work WHERE stream_id = ? AND kind = 'stream_end'")
			.get(streamId) as { n: number }
	).n;
	return { chunks, ends };
}

function insertHost(db: Database, siteId: string, extra: Record<string, unknown> = {}): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: siteId,
			version: "test",
			sync_url: null,
			mcp_servers: null,
			mcp_tools: extra.mcp_tools ?? null,
			models: extra.models ?? null,
			commit_hash: null,
			online_at: now,
			modified_at: now,
			work_spool_capable: 1,
			...extra,
		} as never,
		SITE,
	);
}

// Insert a minimal threads row (invariant #1: writes go through insertRow).
function insertThread(db: Database, id: string, extra: Record<string, unknown> = {}): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			...extra,
		} as never,
		SITE,
	);
}

// --- Test DB lifecycle ----------------------------------------------------

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
	try {
		require("@bound/core").applyMetricsSchema(db);
	} catch {
		// metrics schema optional for most paths
	}
});

afterEach(() => {
	try {
		db.close();
	} catch {
		// already closed
	}
});

// --- selectIntakeHost tiers (via handleIntake routing) --------------------

describe("RelayProcessor - selectIntakeHost tiers", () => {
	it("Tier 2: routes to the host advertising the thread's model_hint", () => {
		insertThread(db, "thread-m", { model_hint: "special-model" });
		insertHost(db, "remote-model-host", { models: JSON.stringify(["special-model"]) });
		insertHost(db, "aaa-other-host", { models: JSON.stringify(["unrelated"]) });

		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const selected = (
			processor as unknown as {
				selectIntakeHost: (t: string, p?: string) => string | null;
			}
		).selectIntakeHost("thread-m");
		expect(selected).toBe("remote-model-host");
	});

	it("Tier 3: routes to the host whose mcp_tools best match the thread's tool usage", () => {
		insertThread(db, "thread-t");
		// thread used two tools
		for (const tool of ["github_create", "github_list"]) {
			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: "thread-t",
					role: "tool",
					content: "x",
					tool_name: tool,
					created_at: new Date().toISOString(),
					modified_at: new Date().toISOString(),
					host_origin: SITE,
				} as never,
				SITE,
			);
		}
		insertHost(db, "aaa-poor-match", { mcp_tools: JSON.stringify(["github_create"]) });
		insertHost(db, "bbb-best-match", {
			mcp_tools: JSON.stringify(["github_create", "github_list"]),
		});

		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const selected = (
			processor as unknown as {
				selectIntakeHost: (t: string, p?: string) => string | null;
			}
		).selectIntakeHost("thread-t");
		expect(selected).toBe("bbb-best-match");
	});

	it("Tier 4: falls back to the first live host when no model/tool match exists", () => {
		insertThread(db, "thread-f");
		insertHost(db, "zzz-last");
		insertHost(db, "aaa-first");

		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const selected = (
			processor as unknown as {
				selectIntakeHost: (t: string, p?: string) => string | null;
			}
		).selectIntakeHost("thread-f");
		expect(selected).toBe("aaa-first");
	});

	describe("liveness (#1001)", () => {
		const stale = new Date(Date.now() - 10 * 60_000).toISOString();
		const offline = { online_at: stale, modified_at: stale };
		const select = (threadId: string, platform?: string) =>
			(
				new RelayProcessor(
					db,
					SITE,
					new Map<string, MCPClient>(),
					makeRouter(),
					createMockLogger(),
					createMockEventBus(),
					null,
				) as unknown as { selectIntakeHost: (t: string, p?: string) => string | null }
			).selectIntakeHost(threadId, platform);

		it("skips an offline host in every tier", () => {
			insertThread(db, "thread-x", { model_hint: "special" });
			insertRow(
				db,
				"messages",
				{
					id: randomUUID(),
					thread_id: "thread-x",
					role: "tool",
					content: "x",
					tool_name: "github_list",
					created_at: new Date().toISOString(),
					modified_at: new Date().toISOString(),
					host_origin: SITE,
				} as never,
				SITE,
			);
			insertHost(db, "aaa-offline", {
				...offline,
				platforms: '["discord"]',
				models: '["special"]',
				mcp_tools: '["github_list"]',
			});
			insertHost(db, "zzz-live");
			expect(select("thread-x", "discord")).toBe("zzz-live");
			expect(select("thread-x")).toBe("zzz-live");
			db.run("UPDATE threads SET model_hint = NULL");
			expect(select("thread-x")).toBe("zzz-live");
			db.run("DELETE FROM messages");
			expect(select("thread-x")).toBe("zzz-live");
		});

		it("counts this host as live whatever its own row says", () => {
			insertThread(db, "thread-self");
			insertHost(db, SITE, { ...offline, platforms: '["discord"]' });
			insertHost(db, "aaa-live");
			expect(select("thread-self", "discord")).toBe(SITE);
		});

		it("falls back to this host when no host is live", () => {
			insertThread(db, "thread-empty");
			expect(select("thread-empty")).toBe(SITE);
			insertHost(db, "aaa-offline", offline);
			expect(select("thread-empty")).toBe(SITE);
		});
	});
});

// --- executeToolCall: help, dispatch, confirmation, auth challenge --------

describe("RelayProcessor - executeToolCall", () => {
	class StubClient implements Partial<MCPClient> {
		public calls: Array<{ name: string; args: Record<string, unknown> }> = [];
		constructor(
			private toolList: Array<{ name: string; description: string; inputSchema?: unknown }>,
			private behavior: (name: string, args: Record<string, unknown>) => Promise<unknown> = async (
				name,
			) => ({ content: JSON.stringify({ ok: name }), isError: false }),
		) {}
		async listTools() {
			return this.toolList as never;
		}
		getConfig() {
			return { name: "github", transport: "stdio" as const };
		}
		async callTool(name: string, args: Record<string, unknown>) {
			this.calls.push({ name, args });
			return (await this.behavior(name, args)) as never;
		}
	}

	function makeProcessor(client: Partial<MCPClient>): RelayProcessor {
		return new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>([["github", client as MCPClient]]),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
	}

	it("answers a --help request from a live listTools (exit_code 0)", async () => {
		const client = new StubClient([
			{ name: "create_issue", description: "Create an issue", inputSchema: { type: "object" } },
		]);
		const processor = makeProcessor(client);
		const out = await (
			processor as unknown as {
				executeToolCall: (p: unknown) => Promise<string>;
			}
		).executeToolCall({ tool: "github", args: { help: true } });
		const parsed = JSON.parse(out);
		expect(parsed.exit_code).toBe(0);
		expect(parsed.stdout).toContain("create_issue");
		expect(client.calls.length).toBe(0);
	});

	it("dispatches a known subcommand and returns the tool result", async () => {
		const client = new StubClient(
			[{ name: "create_issue", description: "d", inputSchema: { type: "object" } }],
			async () => ({ content: JSON.stringify({ issue: 42 }), isError: false }),
		);
		const processor = makeProcessor(client);
		const out = await (
			processor as unknown as {
				executeToolCall: (p: unknown) => Promise<string>;
			}
		).executeToolCall({ tool: "github", args: { subcommand: "create_issue", title: "x" } });
		const parsed = JSON.parse(out);
		expect(parsed.exit_code).toBe(0);
		expect(parsed.stdout).toContain("issue");
		expect(client.calls[0]?.name).toBe("create_issue");
		// subcommand must be stripped from forwarded args
		expect(client.calls[0]?.args.subcommand).toBeUndefined();
	});

	it("throws when the MCP server is not registered", async () => {
		const processor = makeProcessor(new StubClient([]));
		await expect(
			(
				processor as unknown as {
					executeToolCall: (p: unknown) => Promise<string>;
				}
			).executeToolCall({ tool: "nonexistent", args: { subcommand: "x" } }),
		).rejects.toThrow(/MCP server not found/);
	});

	it("throws on an unknown subcommand", async () => {
		const client = new StubClient([
			{ name: "create_issue", description: "d", inputSchema: { type: "object" } },
		]);
		const processor = makeProcessor(client);
		await expect(
			(
				processor as unknown as {
					executeToolCall: (p: unknown) => Promise<string>;
				}
			).executeToolCall({ tool: "github", args: { subcommand: "delete_everything" } }),
		).rejects.toThrow(/Unknown subcommand/);
	});

	it("echoes a param hint and exit_code 1 when the tool reports isError", async () => {
		const client = new StubClient(
			[
				{
					name: "create_issue",
					description: "d",
					inputSchema: { type: "object", properties: { title: { type: "string" } } },
				},
			],
			async () => ({ content: "boom", isError: true }),
		);
		const processor = makeProcessor(client);
		const out = await (
			processor as unknown as {
				executeToolCall: (p: unknown) => Promise<string>;
			}
		).executeToolCall({ tool: "github", args: { subcommand: "create_issue" } });
		const parsed = JSON.parse(out);
		expect(parsed.exit_code).toBe(1);
		expect(parsed.stderr).toContain("boom");
	});

	it("coerces relayed flag values without unwrapping a literal JSON string (#781)", async () => {
		const client = new StubClient([
			{
				name: "create_view",
				description: "d",
				inputSchema: {
					type: "object",
					properties: {
						elements: { type: "string" },
						shape: { type: "string" },
						label: { type: "string" },
						count: { type: "number" },
						tags: { type: "array" },
					},
				},
			},
		]);
		const processor = makeProcessor(client);
		const elements = '[{"type":"rectangle","x":0}]';
		const shape = '{"type":"ellipse"}';
		const out = await (
			processor as unknown as {
				executeToolCall: (p: unknown) => Promise<string>;
			}
		).executeToolCall({
			tool: "github",
			args: {
				subcommand: "create_view",
				elements,
				shape,
				label: ["a", "b"],
				count: ["5", "10"],
				tags: ["x", "y"],
			},
		});
		expect(JSON.parse(out).exit_code).toBe(0);
		expect(client.calls[0]?.args).toEqual({
			elements,
			shape,
			label: "b",
			count: 10,
			tags: ["x", "y"],
		});
	});
});

// --- executePlatformRequest ----------------------------------------------

describe("RelayProcessor - executePlatformRequest", () => {
	it("throws when no platform MCP registry is wired", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		await expect(
			(
				processor as unknown as {
					executePlatformRequest: (p: unknown) => Promise<string>;
				}
			).executePlatformRequest({ server_name: "discord", method: "ping", params: {} }),
		).rejects.toThrow(/Platform MCP registry not available/);
	});

	it("resolves a client from the registry and returns its response", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		(
			processor as unknown as {
				setPlatformMcpRegistry: (r: unknown) => void;
			}
		).setPlatformMcpRegistry({
			getClient: (name: string) =>
				name === "discord" ? { request: async () => ({ pong: true }) } : null,
		});
		const out = await (
			processor as unknown as {
				executePlatformRequest: (p: unknown) => Promise<string>;
			}
		).executePlatformRequest({ server_name: "discord", method: "ping", params: {} });
		const parsed = JSON.parse(out);
		expect(parsed.exit_code).toBe(0);
		expect(parsed.stdout).toContain("pong");
	});

	it("throws when the named platform server is not found on this host", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		(
			processor as unknown as {
				setPlatformMcpRegistry: (r: unknown) => void;
			}
		).setPlatformMcpRegistry({ getClient: () => null });
		await expect(
			(
				processor as unknown as {
					executePlatformRequest: (p: unknown) => Promise<string>;
				}
			).executePlatformRequest({ server_name: "discord", method: "ping", params: {} }),
		).rejects.toThrow(/not found on this host/);
	});
});

// --- handleNotifyWakeup ---------------------------------------------------

describe("RelayProcessor - handleNotifyWakeup", () => {
	it("delivers a notification wakeup through the event bus", async () => {
		insertThread(db, "thread-n");
		const { eventBus, emitted } = createTrackedEventBus();
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			eventBus,
		);

		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "thread-n", payload: { note: "wake" } }),
		});
		const handle = processor.start(10);
		await waitFor(() => {
			const row = db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as {
				claim_state: string;
			} | null;
			return row?.claim_state === "consumed";
		});
		handle.stop();
		// delivery emits at least one event (dispatch row / notification wakeup)
		expect(emitted.length).toBeGreaterThan(0);
	});

	it("dead-letters an invalid notify_wakeup payload (PayloadParseError)", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		insertDurableRequest(db, { id, kind: "notify_wakeup", payload: "{not valid" });
		const handle = processor.start(10);
		await waitFor(() => {
			const row = db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as {
				claim_state: string;
			} | null;
			// A PayloadParseError inside the handler is an outcome; the lane acks the row.
			return row?.claim_state === "consumed" || row?.claim_state === "dead_letter";
		});
		handle.stop();
		expect(true).toBe(true);
	});

	// Piece 13: a claimed wake handled without a turn (PayloadParseError) settles its link
	// `refused`, so the notification held for it becomes ordinary work.
	it("settles a claimed link refused on PayloadParseError and releases its held notification", async () => {
		insertThread(db, "thread-c");
		const id = randomUUID();
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at) VALUES (?, 'thread-c', ?, 'claimed', 'x')",
			[id, SITE],
		);
		insertDurableRequest(db, { id, kind: "notify_wakeup", payload: "{not valid" });
		const core = require("@bound/core");
		core.claimLocalDurableWork(db, SITE, "notify_wakeup");
		expect(
			core.holdNotificationForExternalTurn(db, "thread-c", { note: "n" }, id, "notify:c1"),
		).toBe(true);
		core.resetProcessingDurableWork(db, SITE);
		expect(hasPending(db, "thread-c")).toBe(false);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const handle = processor.start(10);
		await waitFor(() => {
			const row = db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as {
				claim_state: string;
			} | null;
			return row?.claim_state === "consumed" || row?.claim_state === "dead_letter";
		});
		handle.stop();
		const link = db.query("SELECT state FROM external_wake_turns WHERE wake_id = ?").get(id) as {
			state: string;
		} | null;
		expect(link?.state).toBe("refused");
		expect(hasPending(db, "thread-c")).toBe(true);
	});

	// Piece 13 (R-ET74): a notification for a thread whose external turn runs here is held
	// durably and starts no native turn beside it.
	it("holds a notification for a thread with an open external turn link", async () => {
		insertThread(db, "thread-h");
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at) VALUES ('w-h', 'thread-h', 'start', 'open', 't-h', 'x')",
		);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "notify_wakeup",
			payload: JSON.stringify({ thread_id: "thread-h", payload: { note: "held" } }),
		});
		const handle = processor.start(10);
		await waitFor(() => {
			const row = db.query("SELECT claim_state FROM durable_work WHERE id = ?").get(id) as {
				claim_state: string;
			} | null;
			return row?.claim_state === "consumed";
		});
		handle.stop();
		const held = db
			.query(
				"SELECT json_extract(payload, '$.after_external_turn') AS w FROM durable_work WHERE kind = 'dispatch_message'",
			)
			.all() as Array<{ w: string | null }>;
		expect(held).toEqual([{ w: "w-h" }]);
		expect(hasPending(db, "thread-h")).toBe(false);
		db.run("UPDATE external_wake_turns SET state = 'finished' WHERE wake_id = 'w-h'");
		expect(hasPending(db, "thread-h")).toBe(true);
	});

	// Antigravity piece 13 (R-ET76): an external wake is refused and reported to its
	// sender as not accepted; it never queues work or starts a native turn.
	const externalWake = (): Record<string, unknown> => ({
		thread_id: "thread-x",
		model: "gemini-4-neon",
		route_id: "site-a:antigravity:gemini-4-neon",
		thinking_level: "high",
		triggers: [{ message_id: "m1" }],
		trigger_count: 1,
		repeated: { known: true, keys: [], hashes: {} },
		owner_user_id: "user-1",
		agent: { kind: "main" },
		tools: [{ name: "memory" }],
		file_read_scope: "all",
		context: {
			identity: "p",
			stable: "s",
			project: null,
			history: [],
			history_sources: [],
			varying: "",
		},
	});

	async function runWake(
		payload: Record<string, unknown>,
		logger: Logger = createMockLogger(),
	): Promise<{
		id: string;
		emitted: Array<{ event: string; args: unknown }>;
	}> {
		insertThread(db, "thread-x");
		const { eventBus, emitted } = createTrackedEventBus();
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			logger,
			eventBus,
		);
		const id = randomUUID();
		insertDurableRequest(db, { id, kind: "notify_wakeup", payload: JSON.stringify(payload) });
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null);
		handle.stop();
		return { id, emitted };
	}

	function expectRefused(id: string, emitted: Array<{ event: string }>, match: RegExp): void {
		const response = readResponse(db, id, "error");
		const body = JSON.parse(response?.payload ?? "{}") as Record<string, unknown>;
		expect(body.retriable).toBe(false);
		expect(body.code).toBe("external_wake_refused");
		expect(String(body.error)).toMatch(match);
		expect(hasPending(db, "thread-x")).toBe(false);
		expect(emitted.some((e) => e.event === "notify:enqueued")).toBe(false);
	}

	it("refuses a wake whose trigger was already redacted here with reason erased", async () => {
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted) VALUES ('m1', 'thread-x', 'user', '[redacted]', 'x', 'x', 'A', 0)",
		);
		const { id, emitted } = await runWake(externalWake());
		expectRefused(id, emitted, /erased/);
		const body = JSON.parse(readResponse(db, id, "error")?.payload ?? "{}");
		expect(body.reason).toBe("erased");
	});

	it("refuses a complete external wake as unsupported", async () => {
		const { id, emitted } = await runWake(externalWake());
		expectRefused(id, emitted, /unsupported/);
	});

	// #1085 R-ET177, R-ET193: another wake of the same task is live here.
	it("refuses a task wake while another wake of the task is claimed or open here", async () => {
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at, task_id) VALUES ('w-other', 'thread-x', 'elsewhere', 'open', 't-o', 'x', 'task-1')",
		);
		const { id, emitted } = await runWake({ ...externalWake(), task_id: "task-1" });
		expectRefused(id, emitted, /another wake of this task/);
		const body = JSON.parse(readResponse(db, id, "error")?.payload ?? "{}");
		expect(body.reason).toBe("task_wake_live");
	});

	it("does not refuse a task wake for another wake of a different task", async () => {
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at, task_id) VALUES ('w-other', 'thread-x', 'elsewhere', 'open', 't-o', 'x', 'task-2')",
		);
		const { id, emitted } = await runWake({ ...externalWake(), task_id: "task-1" });
		expectRefused(id, emitted, /unsupported/);
	});

	// #1085 R-ET215: a wake of a task soft-deleted here is refused, so the void row the task
	// deletion removes can never let a later copy start (R-ET192).
	it("refuses a task wake whose task is soft-deleted here, even after its void row is gone", async () => {
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, allow_fallback) VALUES ('task-1', 'deferred', 'cancelled', '{}', 'x', 'x', 0)",
		);
		const wakeId = randomUUID();
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, claimed_at, task_id) VALUES (?, 'thread-x', NULL, 'voided', 'x', 'task-1')",
			[wakeId],
		);
		db.run("UPDATE tasks SET deleted = 1 WHERE id = 'task-1'");
		expect(db.query("SELECT 1 FROM external_wake_turns WHERE wake_id = ?").get(wakeId)).toBeNull();
		const { id, emitted } = await runWake({ ...externalWake(), task_id: "task-1" });
		expectRefused(id, emitted, /task was deleted/);
		const body = JSON.parse(readResponse(db, id, "error")?.payload ?? "{}");
		expect(body.reason).toBe("task_deleted");
	});

	it("does not refuse a task wake whose task row is present and not deleted", async () => {
		db.run(
			"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, allow_fallback) VALUES ('task-1', 'deferred', 'running', '{}', 'x', 'x', 0)",
		);
		const { id, emitted } = await runWake({ ...externalWake(), task_id: "task-1" });
		expectRefused(id, emitted, /unsupported/);
	});

	// Piece 13 step 3: the refusal is recorded on the wake's link and sent again,
	// unchanged, when the same wake arrives after its inbox row was pruned.
	it("answers a repeated external wake with the recorded refusal", async () => {
		const { id, emitted } = await runWake(externalWake());
		const first = readResponse(db, id, "error");
		const link = db
			.query("SELECT state, outcome FROM external_wake_turns WHERE wake_id = ?")
			.get(id) as { state: string; outcome: string } | null;
		expect(link?.state).toBe("refused");
		db.run("DELETE FROM durable_work");
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		insertDurableRequest(db, {
			id,
			kind: "notify_wakeup",
			payload: JSON.stringify(externalWake()),
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null);
		handle.stop();
		expect(readResponse(db, id, "error")?.payload).toBe(first?.payload);
		expectRefused(id, emitted, /unsupported/);
	});

	// Piece 13 step 3: the handler on links in each state, called directly after a
	// real claim (which writes the link) so each case is deterministic.
	async function handleClaimed(
		id: string,
		sourceSite = SITE,
		afterClaim?: () => void,
		onWritten?: () => void,
	): Promise<{ error: unknown; written: string[] }> {
		const core = require("@bound/core");
		const claimed = core.claimLocalDurableWork(db, SITE, "notify_wakeup");
		if (claimed?.id !== id) throw new Error("claim missed");
		afterClaim?.();
		const written: string[] = [];
		const bus = createMockEventBus();
		bus.on("durable_work:written", (e: { id: string }) => {
			onWritten?.();
			written.push(e.id);
		});
		core.setDurableWorkEventBus(bus);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const entry = {
			id,
			source_site_id: sourceSite,
			kind: "notify_wakeup",
			ref_id: null,
			idempotency_key: id,
			stream_id: null,
			payload: claimed.payload,
			expires_at: new Date(Date.now() + 60000).toISOString(),
			received_at: new Date().toISOString(),
			processed: 0,
			trace_context: null,
		};
		let error: unknown = null;
		try {
			await (
				processor as unknown as { handleNotifyWakeup: (e: unknown) => Promise<null> }
			).handleNotifyWakeup(entry);
		} catch (e) {
			error = e;
		} finally {
			core.setDurableWorkEventBus(null);
		}
		return { error, written };
	}

	function queueWake(id: string): void {
		insertThread(db, "thread-x");
		insertDurableRequest(db, {
			id,
			kind: "notify_wakeup",
			payload: JSON.stringify(externalWake()),
		});
	}

	function openLink(id: string, turnStatus: string): void {
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, claimed_at) VALUES (?, 'thread-x', ?, 'open', 't-1', ?)",
			[id, SITE, now],
		);
		db.run(
			"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, status) VALUES ('t-1', 'thread-x', 'm', 0, 0, ?, ?)",
			[now, turnStatus],
		);
	}

	const link = (id: string) =>
		db.query("SELECT state, outcome FROM external_wake_turns WHERE wake_id = ?").get(id) as {
			state: string;
			outcome: string | null;
		} | null;
	const responses = (id: string) =>
		(db.query("SELECT COUNT(*) AS n FROM durable_work WHERE ref_id = ?").get(id) as { n: number })
			.n;

	it("handles a repeat of a still-claimed link as a first claim, never as interrupted", async () => {
		const id = randomUUID();
		queueWake(id);
		require("@bound/core").claimLocalDurableWork(db, SITE, "notify_wakeup");
		// Boot recovery re-pends the row; the link stays claimed.
		require("@bound/core").resetProcessingDurableWork(db, SITE);
		const { written } = await handleClaimed(id);
		const body = JSON.parse(readResponse(db, id, "error")?.payload ?? "{}");
		expect(body.code).toBe("external_wake_refused");
		expect(readResponse(db, id, "result")).toBeNull();
		expect(link(id)?.state).toBe("refused");
		expect(written).toHaveLength(1);
	});

	it("consumes a repeat for a turn still running: no change, no reply", async () => {
		const id = randomUUID();
		queueWake(id);
		openLink(id, "open");
		const { error, written } = await handleClaimed(id);
		expect(error?.constructor?.name).toBe("PayloadParseError");
		expect(link(id)).toEqual({ state: "open", outcome: null });
		expect(db.query("SELECT status FROM turns WHERE id = 't-1'").get()).toEqual({ status: "open" });
		expect(responses(id)).toBe(0);
		expect(written).toHaveLength(0);
		expect(db.query("SELECT COUNT(*) AS n FROM messages WHERE role = 'alert'").get()).toEqual({
			n: 0,
		});
	});

	it("settles an open link from a turn record that already ended, and answers from it", async () => {
		const id = randomUUID();
		queueWake(id);
		openLink(id, "ok");
		const { written } = await handleClaimed(id);
		expect(link(id)?.state).toBe("finished");
		const body = JSON.parse(readResponse(db, id, "result")?.payload ?? "{}");
		expect(body).toEqual({ wake_id: id, turn_id: "t-1", status: "ok", final_message_id: null });
		expect(JSON.parse(link(id)?.outcome ?? "{}")).toEqual({ kind: "result", body });
		expect(written).toHaveLength(1);
	});

	it("answers a repeat of a finished link with its recorded outcome", async () => {
		const id = randomUUID();
		queueWake(id);
		const outcome = { kind: "result", body: { wake_id: id, turn_id: "t-9", status: "ok" } };
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, outcome, claimed_at, settled_at) VALUES (?, 'thread-x', ?, 'finished', 't-9', ?, 'x', 'x')",
			[id, SITE, JSON.stringify(outcome)],
		);
		await handleClaimed(id);
		expect(JSON.parse(readResponse(db, id, "result")?.payload ?? "{}")).toEqual(outcome.body);
		expect(link(id)?.state).toBe("finished");
	});

	// Step 6: every answer to an external wake lives 7 days; other responses keep 5 minutes.
	const lifetime = (id: string, kind: "result" | "error") => {
		const row = db
			.query("SELECT created_at, expires_at FROM durable_work WHERE ref_id = ? AND kind = ?")
			.get(id, kind) as { created_at: string; expires_at: string } | null;
		return row ? Date.parse(row.expires_at) - Date.parse(row.created_at) : null;
	};
	const WEEK = 7 * 24 * 60 * 60 * 1000;
	// expires_at is computed just before the insert stamps created_at, so the
	// stored lifetime can be a few milliseconds short, never long.
	const expectLifetime = (actual: number | null, expected: number) => {
		expect(actual).toBeLessThanOrEqual(expected);
		expect(actual).toBeGreaterThan(expected - 1_000);
	};

	it("sends the answer of a settled link with the 7 day expiry", async () => {
		const id = randomUUID();
		queueWake(id);
		const outcome = { kind: "result", body: { wake_id: id, turn_id: "t-9", status: "ok" } };
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, outcome, claimed_at, settled_at) VALUES (?, 'thread-x', ?, 'finished', 't-9', ?, 'x', 'x')",
			[id, SITE, JSON.stringify(outcome)],
		);
		await handleClaimed(id);
		expectLifetime(lifetime(id, "result"), WEEK);
	});

	it("sends a refusal with the 7 day expiry", async () => {
		const id = randomUUID();
		queueWake(id);
		await handleClaimed(id);
		expectLifetime(lifetime(id, "error"), WEEK);
	});

	it("keeps the 5 minute expiry on a response to any other request", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "inference",
			payload: JSON.stringify({ model: "test-model", segments: [], nowMs: 0 }),
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null);
		handle.stop();
		expectLifetime(lifetime(id, "error"), 5 * 60 * 1000);
	});

	it("rolls the refusal back with its reply: a throwing writeResponse leaves no rows, emits nothing", async () => {
		const id = randomUUID();
		queueWake(id);
		// An empty source site makes writeResponse throw inside the transaction.
		const { error, written } = await handleClaimed(id, "");
		expect(String(error)).toMatch(/no source_site_id/);
		expect(link(id)).toEqual({ state: "claimed", outcome: null });
		expect(responses(id)).toBe(0);
		expect(written).toHaveLength(0);
	});

	it("rolls back settling an open link when its reply throws", async () => {
		const id = randomUUID();
		queueWake(id);
		openLink(id, "ok");
		const { error, written } = await handleClaimed(id, "");
		expect(String(error)).toMatch(/no source_site_id/);
		expect(link(id)).toEqual({ state: "open", outcome: null });
		expect(responses(id)).toBe(0);
		expect(written).toHaveLength(0);
	});

	it("writes no refusal when the link cannot take it", async () => {
		const id = randomUUID();
		queueWake(id);
		const { error, written } = await handleClaimed(id, SITE, () =>
			db.run("DELETE FROM external_wake_turns WHERE wake_id = ?", [id]),
		);
		expect(error?.constructor?.name).toBe("PayloadParseError");
		expect(responses(id)).toBe(0);
		expect(written).toHaveLength(0);
	});

	it("consumes a settled link with an unreadable outcome without any reply", async () => {
		const id = randomUUID();
		queueWake(id);
		db.run(
			"INSERT INTO external_wake_turns (wake_id, thread_id, source_site, state, turn_id, outcome, claimed_at, settled_at) VALUES (?, 'thread-x', ?, 'finished', 't-9', 'not json', 'x', 'x')",
			[id, SITE],
		);
		const { error, written } = await handleClaimed(id);
		expect(error?.constructor?.name).toBe("PayloadParseError");
		expect(link(id)).toEqual({ state: "finished", outcome: "not json" });
		expect(responses(id)).toBe(0);
		expect(written).toHaveLength(0);
	});

	it("announces the refusal reply only after the link and reply are committed", async () => {
		const id = randomUUID();
		queueWake(id);
		const seen: Array<{ inTx: boolean; state: string | undefined; replies: number }> = [];
		const { written } = await handleClaimed(id, SITE, undefined, () =>
			seen.push({ inTx: db.inTransaction, state: link(id)?.state, replies: responses(id) }),
		);
		expect(written).toHaveLength(1);
		expect(seen).toEqual([{ inTx: false, state: "refused", replies: 1 }]);
	});

	it("refuses an external wake that lacks the owner, without a default", async () => {
		const wake = externalWake();
		delete wake.owner_user_id;
		const { id, emitted } = await runWake(wake);
		expectRefused(id, emitted, /refused.*owner_user_id/s);
	});

	it("refuses an external wake that also carries a legacy notification", async () => {
		const { id, emitted } = await runWake({ ...externalWake(), payload: { note: "x" } });
		expectRefused(id, emitted, /unsupported/);
	});

	it("names the missing field in a refusal's error and log line without the wake's own values", async () => {
		const MARKER = "zz-context-marker-7731";
		const wake = externalWake();
		delete wake.owner_user_id;
		wake.thinking_level = MARKER;
		wake.context = {
			...(wake.context as Record<string, unknown>),
			identity: MARKER,
			history: [
				{ kind: "inline", message: { role: "user", content: MARKER } },
				{ kind: MARKER, text: MARKER },
			],
		};
		const logged: string[] = [];
		const capture = (...args: unknown[]) => {
			logged.push(JSON.stringify(args));
		};
		const logger: Logger = { info: capture, warn: capture, error: capture, debug: capture };
		const { id, emitted } = await runWake(wake, logger);
		expectRefused(id, emitted, /owner_user_id/);
		expect(readResponse(db, id, "error")?.payload).not.toContain(MARKER);
		expect(logged.some((line) => line.includes("External wake refused"))).toBe(true);
		expect(logged.join("\n")).not.toContain(MARKER);
	});
});

// --- handleMcpAuthHandoff (consumer unset -> throw -> row left processing) -

describe("RelayProcessor - handleMcpAuthHandoff", () => {
	it("invokes the wired owner-exchange consumer and consumes the row", async () => {
		let consumed: Record<string, unknown> | null = null;
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		(
			processor as unknown as {
				setMcpAuthHandoffConsumer: (fn: (p: Record<string, unknown>) => Promise<void>) => void;
			}
		).setMcpAuthHandoffConsumer(async (p) => {
			consumed = p;
		});

		const id = randomUUID();
		const payload = {
			challenge_id: "ch-1",
			server_name: "s",
			code: "abc",
			state: "st",
			redirect_uri: "https://x/cb",
			resource: "https://r",
			issuer: "https://i",
		};
		insertDurableRequest(db, { id, kind: "mcp_auth_handoff", payload: JSON.stringify(payload) });
		const handle = processor.start(10);
		await waitFor(() => consumed !== null);
		handle.stop();
		expect(consumed).not.toBeNull();
	});
});

// --- executeInference through the durable lane ----------------------------

describe("RelayProcessor - executeInference", () => {
	function insertInference(entry: {
		id: string;
		streamId: string;
		payload: string;
		traceContext?: string | null;
	}): void {
		insertDurableRequest(db, {
			id: entry.id,
			kind: "inference",
			payload: entry.payload,
			streamId: entry.streamId,
			idempotencyKey: entry.id,
			traceContext: entry.traceContext ?? null,
		});
	}

	it("writes an error response when stream_id is missing", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		// No stream_id column set → executeInference errors out.
		insertDurableRequest(db, {
			id,
			kind: "inference",
			payload: JSON.stringify({ model: "test-model", segments: [], nowMs: 0 }),
			idempotencyKey: id,
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null);
		handle.stop();
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		expect(JSON.parse(err.payload).error).toContain("Missing stream_id");
	});

	it("writes an error when the model is unavailable on this host", async () => {
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter("other-model"),
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		const streamId = randomUUID();
		insertInference({
			id,
			streamId,
			payload: JSON.stringify({
				threadId: "t",
				model: "absent-model",
				segments: [{ kind: "inline", message: { role: "user", content: "hi" } }],
				nowMs: 0,
			}),
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null);
		handle.stop();
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		expect(JSON.parse(err.payload).error).toContain("Model not available");
	});

	it("streams chunks and a stream_end on normal completion; clamps max_tokens and strips model alias", async () => {
		const backend = new ScriptedBackend(async function* () {
			yield { type: "text" as const, content: "y".repeat(5000) };
			yield { type: "text" as const, content: "tail" };
			yield {
				type: "done" as const,
				usage: {
					input_tokens: 10,
					output_tokens: 5,
					cache_write_tokens: null,
					cache_read_tokens: null,
					estimated: false,
				},
			};
		});
		const router = makeRouter("test-model", backend);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			router,
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		const streamId = randomUUID();
		insertInference({
			id,
			streamId,
			payload: JSON.stringify({
				threadId: "thread-x",
				model: "test-model",
				segments: [{ kind: "inline", message: { role: "user", content: "Hello" } }],
				nowMs: 0,
				max_tokens: 9_999_999,
			}),
		});
		const handle = processor.start(10);
		await waitFor(() => countStreamRows(db, streamId).ends > 0, { timeoutMs: 8000 });
		handle.stop();
		const rows = countStreamRows(db, streamId);
		expect(rows.ends).toBeGreaterThan(0);
		expect(rows.chunks).toBeGreaterThan(0);
		// Invariant #11: the logical alias is never forwarded as params.model; the
		// backend uses its own configured identifier. The relay processor also passes
		// a threadId through from the payload.
		const captured = backend.capturedParams[0];
		expect(captured).toBeDefined();
		expect((captured as unknown as { model?: string }).model).toBeUndefined();
		expect(captured?.threadId).toBe("thread-x");
	});

	it("writes an error response when the backend throws", async () => {
		const backend = new ScriptedBackend(
			// biome-ignore lint/correctness/useYield: throwing generator for test
			async function* () {
				throw new Error("backend exploded");
			},
		);
		const router = makeRouter("test-model", backend);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			router,
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		const streamId = randomUUID();
		insertInference({
			id,
			streamId,
			payload: JSON.stringify({
				threadId: "t",
				model: "test-model",
				segments: [{ kind: "inline", message: { role: "user", content: "hi" } }],
				nowMs: 0,
			}),
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null, { timeoutMs: 8000 });
		handle.stop();
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		expect(JSON.parse(err.payload).error).toContain("backend exploded");
	});

	it("collects and relays trace_data when a trace carrier is present", async () => {
		const backend = new ScriptedBackend();
		const router = makeRouter("test-model", backend);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			router,
			createMockLogger(),
			createMockEventBus(),
		);
		const id = randomUUID();
		const streamId = randomUUID();
		const carrier = JSON.stringify({
			traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		});
		insertInference({
			id,
			streamId,
			payload: JSON.stringify({
				threadId: "t",
				model: "test-model",
				segments: [{ kind: "inline", message: { role: "user", content: "hi" } }],
				nowMs: 0,
			}),
			traceContext: carrier,
		});
		const handle = processor.start(10);
		await waitFor(() => countStreamRows(db, streamId).ends > 0, { timeoutMs: 8000 });
		// trace_data rides the response transport keyed by ref_id.
		await waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) as n FROM durable_work WHERE ref_id = ? AND kind = 'trace_data'",
						)
						.get(id) as { n: number }
				).n > 0,
			{ timeoutMs: 8000 },
		);
		handle.stop();
		const traceCount = (
			db
				.query("SELECT COUNT(*) as n FROM durable_work WHERE ref_id = ? AND kind = 'trace_data'")
				.get(id) as { n: number }
		).n;
		expect(traceCount).toBeGreaterThan(0);
	});
});

// --- runLocalThreadLoop / runLocalLoop via agentLoopFactory ---------------

describe("RelayProcessor - runLocalThreadLoop", () => {
	function makeProcessorWithFactory(opts: {
		factory?: (config: unknown) => { run: () => Promise<Record<string, unknown>> };
		router?: ModelRouter | null;
		appCtx?: unknown;
	}): RelayProcessor {
		return new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			opts.router === undefined ? makeRouter() : opts.router,
			createMockLogger(),
			createMockEventBus(),
			(opts.appCtx as never) ?? null,
			undefined,
			opts.factory as never,
		);
	}

	describe("platform intake inactivity watchdog (#560)", () => {
		type WatchedConfig = { abortSignal?: AbortSignal; onActivity?: () => void };
		const runIntake = (processor: unknown, threadId: string) =>
			(
				processor as {
					runLocalThreadLoop: (r: unknown) => Promise<void>;
				}
			).runLocalThreadLoop({
				threadId,
				messageId: randomUUID(),
				userId: "platform:discord",
				platform: "discord",
			});

		it("keeps an active run alive past the inactivity budget with no executor deadline", async () => {
			const threadId = "thread-intake-active";
			insertThread(db, threadId);
			let seen: AbortSignal | undefined;
			let finished = false;
			const processor = makeProcessorWithFactory({
				appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
				factory: (rawConfig) => {
					const config = rawConfig as WatchedConfig;
					return {
						run: async () => {
							seen = config.abortSignal;
							if (!config.onActivity) throw new Error("intake loop got no onActivity");
							// 8 x 20ms = 160ms of real work, 4x the 40ms budget.
							for (let i = 0; i < 8; i++) {
								await new Promise((resolve) => setTimeout(resolve, 20));
								config.onActivity();
							}
							finished = true;
							return { yielded: false, messagesCreated: 1 };
						},
					};
				},
			});
			const executor = new ThreadExecutor(db, createMockLogger());
			const policies: unknown[] = [];
			const execute = executor.execute.bind(executor);
			executor.execute = ((...args: Parameters<typeof execute>) => {
				policies.push(args[4]);
				return execute(...args);
			}) as typeof execute;
			processor.setThreadExecutor(executor);
			processor.setIntakeInactivityTimeoutMs(40);

			await runIntake(processor, threadId);

			expect(finished).toBe(true);
			expect(seen?.aborted).toBe(false);
			// No absolute executor deadline on the intake path any more.
			expect((policies[0] as { runTimeoutMs?: number } | undefined)?.runTimeoutMs).toBeUndefined();
		});

		it("aborts an intake run that reports no activity for the full budget", async () => {
			const threadId = "thread-intake-stalled";
			insertThread(db, threadId);
			let reason: unknown;
			const processor = makeProcessorWithFactory({
				appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
				factory: (rawConfig) => {
					const config = rawConfig as WatchedConfig;
					return {
						run: async () => {
							const signal = config.abortSignal;
							if (!signal) throw new Error("intake loop got no abort signal");
							await new Promise<void>((resolve) => {
								if (signal.aborted) return resolve();
								signal.addEventListener("abort", () => resolve(), { once: true });
							});
							reason = signal.reason;
							return { yielded: false, messagesCreated: 0 };
						},
					};
				},
			});
			processor.setThreadExecutor(new ThreadExecutor(db, createMockLogger()));
			processor.setIntakeInactivityTimeoutMs(30);

			await runIntake(processor, threadId);

			expect(reason).toBeInstanceOf(Error);
			expect((reason as Error).message).toContain("no agent activity for 30ms");
		});
	});

	it("runs the agent loop locally via the factory and returns its result shape", async () => {
		insertThread(db, "thread-local");
		let ran = false;
		const processor = makeProcessorWithFactory({
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: () => ({
				run: async () => {
					ran = true;
					return { yielded: false, error: undefined, messagesCreated: 2 };
				},
			}),
		});
		const result = await (
			processor as unknown as {
				runLocalThreadLoop: (r: unknown) => Promise<void>;
			}
		).runLocalThreadLoop({
			threadId: "thread-local",
			messageId: randomUUID(),
			userId: "platform:web",
			platform: "web",
		});
		expect(ran).toBe(true);
		expect(result).toBeUndefined();
	});

	it("captures the run start so a no-history frame can be rebuilt (#884)", async () => {
		const claimedAt = "2026-01-01T00:00:00.000Z";
		const seen: Array<string | undefined> = [];
		const processor = makeProcessorWithFactory({
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: (config) => {
				seen.push((config as { runStartedAt?: string }).runStartedAt);
				return { run: async () => ({ yielded: false, messagesCreated: 0 }) };
			},
		});
		for (const [threadId, claimed] of [
			["thread-claimed", claimedAt],
			["thread-unclaimed", null],
		] as const) {
			insertThread(db, threadId);
			db.run(
				"INSERT INTO tasks (id, type, status, trigger_spec, thread_id, claimed_at, created_at, modified_at, deleted, no_history) VALUES (?, 'cron', 'running', '0 * * * *', ?, ?, ?, ?, 0, 1)",
				[`task-${threadId}`, threadId, claimed, claimedAt, claimedAt],
			);
			await (
				processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
			).runLocalThreadLoop({ threadId, messageId: randomUUID(), userId: "u", platform: null });
		}
		expect(seen[0]).toBe(claimedAt);
		expect(Date.parse(seen[1] ?? "")).toBeGreaterThan(Date.parse(claimedAt));
	});

	it("passes a no-history intake turn its intake message (#936)", async () => {
		const seen: Array<string | undefined> = [];
		const processor = makeProcessorWithFactory({
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: (config) => {
				const c = config as { wakeupMessageId?: string; intakeMessageId?: string };
				expect(c.wakeupMessageId).toBeUndefined();
				seen.push(c.intakeMessageId);
				return { run: async () => ({ yielded: false, messagesCreated: 0 }) };
			},
		});
		insertThread(db, "thread-intake-anchor");
		const messageId = randomUUID();
		await (
			processor as unknown as { runLocalThreadLoop: (r: unknown) => Promise<void> }
		).runLocalThreadLoop({
			threadId: "thread-intake-anchor",
			messageId,
			userId: "u",
			platform: null,
		});
		expect(seen).toEqual([messageId]);
	});

	it("retries claimed intake after an executor timeout without acknowledging the late result", async () => {
		const threadId = "thread-timeout-retry";
		insertThread(db, threadId);
		let runCount = 0;
		const processor = makeProcessorWithFactory({
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: (rawConfig) => {
				const config = rawConfig as { abortSignal?: AbortSignal };
				return {
					run: async () => {
						runCount++;
						if (runCount === 1) {
							const signal = config.abortSignal;
							if (!signal) throw new Error("executor abort signal was not propagated");
							await new Promise<void>((resolve) => {
								if (signal.aborted) {
									resolve();
								} else {
									signal.addEventListener("abort", resolve, { once: true });
								}
							});
						}
						return { yielded: false, messagesCreated: 1 };
					},
				};
			},
		});
		const executor = new ThreadExecutor(db, createMockLogger());
		processor.setThreadExecutor(executor, { runTimeoutMs: 25 });

		await (
			processor as unknown as {
				runLocalThreadLoop: (r: unknown) => Promise<void>;
			}
		).runLocalThreadLoop({
			threadId,
			messageId: randomUUID(),
			userId: "platform:web",
			platform: "web",
		});

		for (
			let i = 0;
			i < 100 && (runCount < 2 || hasPending(db, threadId) || executor.isActive(threadId));
			i++
		) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}

		expect(runCount).toBe(2);
		expect(hasPending(db, threadId)).toBe(false);
	});

	it("bails without running when the thread row does not exist", async () => {
		let ran = false;
		const processor = makeProcessorWithFactory({
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: () => ({
				run: async () => {
					ran = true;
					return { yielded: false };
				},
			}),
		});
		await (
			processor as unknown as {
				runLocalThreadLoop: (r: unknown) => Promise<void>;
			}
		).runLocalThreadLoop({
			threadId: "missing-thread",
			messageId: randomUUID(),
			userId: "u",
			platform: null,
		});
		expect(ran).toBe(false);
	});

	it("bails without running when no model router is configured", async () => {
		insertThread(db, "thread-norouter");
		let ran = false;
		const processor = makeProcessorWithFactory({
			router: null,
			appCtx: { siteId: SITE, config: { modelBackends: { backends: [] } } },
			factory: () => ({
				run: async () => {
					ran = true;
					return { yielded: false };
				},
			}),
		});
		await (
			processor as unknown as {
				runLocalThreadLoop: (r: unknown) => Promise<void>;
			}
		).runLocalThreadLoop({
			threadId: "thread-norouter",
			messageId: randomUUID(),
			userId: "u",
			platform: null,
		});
		expect(ran).toBe(false);
	});

	it("bails without running when AppContext is absent", async () => {
		insertThread(db, "thread-noctx");
		let ran = false;
		const processor = makeProcessorWithFactory({
			appCtx: null,
			factory: () => ({
				run: async () => {
					ran = true;
					return { yielded: false };
				},
			}),
		});
		await (
			processor as unknown as {
				runLocalThreadLoop: (r: unknown) => Promise<void>;
			}
		).runLocalThreadLoop({
			threadId: "thread-noctx",
			messageId: randomUUID(),
			userId: "u",
			platform: null,
		});
		expect(ran).toBe(false);
	});
});

// --- handleClientTool / awaitClientResult relay flow (R-UD5/R-UD8/R-UD9) ---

describe("RelayProcessor - handleClientTool", () => {
	// A ClientToolResolver stub: it reports whether a live local WS session holds
	// the requested tool, which gates handleClientTool step 1.
	function makeResolver(hasSession: boolean) {
		return {
			getClientToolsForThread: () => undefined,
			getConnectionForTool: (_t: string, _tool: string) => (hasSession ? "conn-1" : undefined),
			getSystemPromptAdditionForThread: () => undefined,
		};
	}

	function makeProcessor(resolver?: ReturnType<typeof makeResolver>): {
		processor: RelayProcessor;
		emitted: Array<{ event: string; args: unknown }>;
	} {
		const { eventBus, emitted } = createTrackedEventBus();
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			eventBus,
		);
		if (resolver) {
			(processor as unknown as { setWsRegistry: (r: unknown) => void }).setWsRegistry(resolver);
		}
		return { processor, emitted };
	}

	// Persist a tool_result message the way the WS handler does, so the fast path
	// (and the polling backstop) in awaitClientResult can observe it.
	function persistToolResult(threadId: string, callId: string, content: string, isError = false) {
		insertRow(
			db,
			"messages",
			{
				id: randomUUID(),
				thread_id: threadId,
				role: "tool_result",
				content,
				tool_name: callId,
				exit_code: isError ? 1 : 0,
				created_at: new Date().toISOString(),
				modified_at: new Date().toISOString(),
				host_origin: SITE,
			} as never,
			SITE,
		);
	}

	function basePayload(overrides: Record<string, unknown> = {}) {
		return JSON.stringify({
			thread_id: "thread-ct",
			call_id: "call_1",
			tool_name: "read",
			args: { path: "x" },
			timeout_ms: 500,
			...overrides,
		});
	}

	it("relays a retriable error when no live WS session holds the tool", async () => {
		insertThread(db, "thread-ct");
		const { processor } = makeProcessor(makeResolver(false));
		const id = randomUUID();
		insertDurableRequest(db, { id, kind: "client_tool", payload: basePayload() });
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null, { timeoutMs: 6000 });
		handle.stop();
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		const parsed = JSON.parse(err.payload);
		expect(parsed.retriable).toBe(true);
		expect(parsed.definitely_not_executed).toBe(true);
	});

	it("enqueues a client tool call, emits client_tool_call:created, and relays the client_result", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, { id, kind: "client_tool", payload: basePayload() });
		const handle = processor.start(10);
		await waitFor(() => emitted.some((e) => e.event === "client_tool_call:created"));
		nameClientResults(db);
		persistToolResult("thread-ct", "call_1", JSON.stringify({ ok: true }), false);
		// client_result rides the response transport keyed by ref_id.
		await waitFor(
			() =>
				(
					db
						.query(
							"SELECT COUNT(*) as n FROM durable_work WHERE ref_id = ? AND kind = 'client_result'",
						)
						.get(id) as { n: number }
				).n > 0,
			{ timeoutMs: 6000 },
		);
		handle.stop();
		// client tool dispatch row enqueued for the WS layer
		const dispatchRows = (
			db
				.query(
					"SELECT COUNT(*) as n FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
				)
				.get("thread-ct") as {
				n: number;
			}
		).n;
		expect(dispatchRows).toBeGreaterThan(0);
		// creation event emitted
		expect(emitted.some((e) => e.event === "client_tool_call:created")).toBe(true);
		// client_result payload carries the tool content
		const row = db
			.query("SELECT payload FROM durable_work WHERE ref_id = ? AND kind = 'client_result' LIMIT 1")
			.get(id) as { payload: string };
		const clientResult = JSON.parse(row.payload);
		expect(clientResult.call_id).toBe("call_1");
		expect(clientResult.is_error).toBe(false);
	});

	it("expires the relayed call and cancels the client when its wait runs out (#278/#295)", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 150 }),
		});
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null, { timeoutMs: 6000 });
		handle.stop();

		// The wait owns the call's expiry: the WS layer discards a late client
		// result for an expired entry instead of persisting a second tool_result.
		const statuses = db
			.query(
				"SELECT CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE claim_state END AS status " +
					"FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? AND json_extract(payload, '$.event_type') = 'client_tool_call'",
			)
			.all("thread-ct") as Array<{ status: string }>;
		expect(statuses.map((r) => r.status)).toEqual(["expired"]);
		const cancel = emitted.find((e) => e.event === "client_tool_call:cancel");
		expect(cancel?.args).toMatchObject({
			threadId: "thread-ct",
			callId: "call_1",
			reason: "timeout",
		});
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		expect(JSON.parse(err.payload).retriable).toBe(true);
	});

	// --- #1089 M1: a relay cancel names a client_tool request ---
	function clientDispatch(): { id: string; status: string } | null {
		return db
			.query(
				"SELECT id, CASE WHEN last_error = 'client_tool_call expired' THEN 'expired' ELSE claim_state END AS status FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.event_type') = 'client_tool_call' LIMIT 1",
			)
			.get() as { id: string; status: string } | null;
	}
	const cancelRow = (refId: string) =>
		insertDurableRequest(db, { id: randomUUID(), kind: "cancel", payload: "{}", refId });
	const responses = (id: string) =>
		db
			.query(
				"SELECT kind, payload FROM durable_work WHERE ref_id = ? AND kind IN ('error','client_result')",
			)
			.all(id) as Array<{ kind: string; payload: string }>;

	it("expires a dispatched client call on cancel and answers cancelled (#1089 M1)", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 30_000 }),
		});
		const handle = processor.start(10);
		await waitFor(() => emitted.some((e) => e.event === "client_tool_call:created"));
		cancelRow(id);
		await waitFor(() => responses(id).length > 0, { timeoutMs: 3000 });
		await Bun.sleep(300);
		handle.stop();
		expect(clientDispatch()?.status).toBe("expired");
		const cancels = emitted.filter((e) => e.event === "client_tool_call:cancel");
		expect(cancels.map((c) => (c.args as { reason: string }).reason)).toEqual(["aborted"]);
		const [reply] = responses(id);
		expect(reply?.kind).toBe("error");
		expect(JSON.parse(reply?.payload as string)).toMatchObject({
			cancelled: true,
			retriable: false,
			definitely_not_executed: true,
		});
	});

	it("answers a cancel for a call the client already took as not confirmed (#1089 M1)", async () => {
		insertThread(db, "thread-ct");
		const { processor } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 30_000 }),
		});
		const handle = processor.start(10);
		await waitFor(() => clientDispatch() !== null);
		db.run("UPDATE durable_work SET claim_state = 'processing' WHERE id = ?", [
			clientDispatch()?.id,
		]);
		cancelRow(id);
		await waitFor(() => responses(id).length > 0, { timeoutMs: 3000 });
		await Bun.sleep(300);
		handle.stop();
		const [reply] = responses(id);
		expect(JSON.parse(reply?.payload as string)).toMatchObject({
			cancelled: true,
			definitely_not_executed: false,
		});
	});

	it("relays the stored result when it crosses the cancel (#1089 M1)", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 30_000 }),
		});
		const handle = processor.start(10);
		await waitFor(() => clientDispatch() !== null);
		acknowledgeClientToolCall(db, clientDispatch()?.id as string);
		persistToolResult("thread-ct", "call_1", "REAL", false);
		nameClientResults(db);
		cancelRow(id);
		await waitFor(() => responses(id).length > 0, { timeoutMs: 3000 });
		await Bun.sleep(300);
		handle.stop();
		expect(responses(id).map((r) => r.kind)).toEqual(["client_result"]);
		expect(emitted.some((e) => e.event === "client_tool_call:cancel")).toBe(false);
		// The answered cancel leaves no ref behind.
		// biome-ignore lint/suspicious/noExplicitAny: private set
		expect((processor as any).pendingCancels.has(id)).toBe(false);
	});

	it("keeps a cancel whose request has not arrived, so the request is answered when it does (#1089)", async () => {
		const { processor } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		const handle = processor.start(10);
		cancelRow(id);
		// biome-ignore lint/suspicious/noExplicitAny: private set
		const pending = () => (processor as any).pendingCancels as Set<string>;
		await waitFor(() => pending().has(id), { timeoutMs: 3000 });
		await Bun.sleep(100);
		handle.stop();
		expect(pending().has(id)).toBe(true);
	});

	it("answers a cancel that arrives before its client_tool request, never dispatching it (#1089 M1)", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		cancelRow(id);
		await Bun.sleep(5);
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 30_000 }),
		});
		const handle = processor.start(10);
		await waitFor(() => responses(id).length > 0, { timeoutMs: 3000 });
		handle.stop();
		expect(emitted.some((e) => e.event === "client_tool_call:created")).toBe(false);
		expect(clientDispatch()).toBeNull();
		const [reply] = responses(id);
		expect(JSON.parse(reply?.payload as string)).toMatchObject({
			cancelled: true,
			definitely_not_executed: true,
		});
	});

	it("handles a repeated cancel once (#1089 M1)", async () => {
		insertThread(db, "thread-ct");
		const { processor, emitted } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, {
			id,
			kind: "client_tool",
			payload: basePayload({ timeout_ms: 30_000 }),
		});
		const handle = processor.start(10);
		await waitFor(() => emitted.some((e) => e.event === "client_tool_call:created"));
		cancelRow(id);
		cancelRow(id);
		await waitFor(() => responses(id).length > 0, { timeoutMs: 3000 });
		await Bun.sleep(300);
		handle.stop();
		expect(emitted.filter((e) => e.event === "client_tool_call:cancel")).toHaveLength(1);
		expect(responses(id)).toHaveLength(1);
	});

	it("dead-letters an invalid client_tool payload with a non-retriable error", async () => {
		const { processor } = makeProcessor(makeResolver(true));
		const id = randomUUID();
		insertDurableRequest(db, { id, kind: "client_tool", payload: "{bad" });
		const handle = processor.start(10);
		await waitFor(() => readResponse(db, id, "error") !== null, { timeoutMs: 6000 });
		handle.stop();
		const err = readResponse(db, id, "error");
		if (!err) throw new Error("expected error response");
		expect(JSON.parse(err.payload).retriable).toBe(false);
	});
});

// #1085 piece 14d (R-ET36, R-ET37): a route host returning an external turn's work.
describe("RelayProcessor - handleNotifyWakeup continuation", () => {
	const ROUTE_HOST = "route-host";
	function sendRecord(): void {
		db.run(
			"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('w-c', 'thread-c', 'message', NULL, 'accepted', 1, ?, 'x', 'x')",
			[ROUTE_HOST],
		);
	}
	const continuation = () => ({
		thread_id: "thread-c",
		continues: "turn-c",
		wake_id: "w-c",
		records: [
			{ id: "cm1", role: "assistant", content: "partial", created_at: "2027-01-02T00:00:00.000Z" },
			{ id: "cm2", role: "tool_call", content: "[]", created_at: "2027-01-02T00:00:01.000Z" },
		],
	});
	async function handle(
		payload: unknown,
		source: string,
	): Promise<{ error: unknown; emitted: Array<{ event: string; args: unknown }> }> {
		const { eventBus, emitted } = createTrackedEventBus();
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			makeRouter(),
			createMockLogger(),
			eventBus,
		);
		const id = randomUUID();
		const entry = {
			id,
			source_site_id: source,
			kind: "notify_wakeup",
			ref_id: null,
			idempotency_key: id,
			stream_id: null,
			payload: JSON.stringify(payload),
			expires_at: new Date(Date.now() + 60000).toISOString(),
			received_at: new Date().toISOString(),
			processed: 0,
			trace_context: null,
		};
		try {
			await (
				processor as unknown as { handleNotifyWakeup: (e: unknown) => Promise<null> }
			).handleNotifyWakeup(entry);
			return { error: null, emitted };
		} catch (error) {
			return { error, emitted };
		}
	}
	const stored = () =>
		(
			db.query("SELECT id FROM messages WHERE thread_id = 'thread-c' ORDER BY id").all() as Array<{
				id: string;
			}>
		).map((r) => r.id);
	const queued = () =>
		db
			.query(
				"SELECT idempotency_key AS k, json_extract(payload, '$.event_payload') AS p FROM durable_work WHERE kind = 'dispatch_message'",
			)
			.all() as Array<{ k: string; p: string }>;

	it("stores the carried rows once and wakes the thread with the continuation", async () => {
		insertThread(db, "thread-c");
		sendRecord();
		const first = await handle(continuation(), ROUTE_HOST);
		expect(first.error).toBeNull();
		expect(stored()).toEqual(["cm1", "cm2"]);
		const rows = queued();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.k).toBe("continuation:w-c");
		expect(JSON.parse(rows[0]?.p ?? "{}")).toEqual({
			kind: "external_turn_continuation",
			continues: "turn-c",
			wake_id: "w-c",
		});
		expect(first.emitted.some((e) => e.event === "notify:enqueued")).toBe(true);
		// A replay stores nothing and queues nothing new: the same key is already queued.
		const again = await handle(continuation(), ROUTE_HOST);
		expect(again.error).toBeNull();
		expect(stored()).toEqual(["cm1", "cm2"]);
		expect(queued()).toHaveLength(1);
	});

	// M2: the acceptance committed but the notification was never queued (a crash between).
	it("a redelivery after commit-without-enqueue queues the notification once", async () => {
		insertThread(db, "thread-c");
		sendRecord();
		expect(acceptExternalWakeContinuation(db, SITE, ROUTE_HOST, continuation()).accepted).toBe(
			true,
		);
		expect(queued()).toEqual([]);
		expect((await handle(continuation(), ROUTE_HOST)).error).toBeNull();
		expect((await handle(continuation(), ROUTE_HOST)).error).toBeNull();
		const rows = queued();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.k).toBe("continuation:w-c");
	});

	// M1: a live waiter and an accepted continuation: the waiter ends `continued`.
	it("a live waiter ends continued when the continuation is accepted, one notification", async () => {
		insertThread(db, "thread-c");
		sendRecord();
		const waiting = awaitExternalWakeOutcome(
			db,
			"w-c",
			SITE,
			{ warn: () => {} },
			{
				leaderLive: () => true,
				pollMs: 5,
			},
		);
		await new Promise((r) => setTimeout(r, 20));
		expect((await handle(continuation(), ROUTE_HOST)).error).toBeNull();
		expect(await waiting).toEqual({ outcome: "continued" });
		expect(queued()).toHaveLength(1);
	});

	it("refuses a continuation from a host other than the wake's route host", async () => {
		insertThread(db, "thread-c");
		sendRecord();
		const { error, emitted } = await handle(continuation(), "other-host");
		expect((error as Error | null)?.constructor.name).toBe("PayloadParseError");
		expect(stored()).toEqual([]);
		expect(queued()).toEqual([]);
		expect(emitted.some((e) => e.event === "notify:enqueued")).toBe(false);
		const entry = db.query("SELECT state FROM external_wake_sends WHERE wake_id = 'w-c'").get() as {
			state: string;
		};
		expect(entry.state).toBe("accepted");
	});

	it("refuses an invalid continuation (a system row) before storing anything", async () => {
		insertThread(db, "thread-c");
		sendRecord();
		const bad = continuation();
		bad.records[0] = { ...bad.records[0], role: "system" } as (typeof bad.records)[number];
		const { error } = await handle(bad, ROUTE_HOST);
		expect((error as Error | null)?.constructor.name).toBe("PayloadParseError");
		expect(stored()).toEqual([]);
		expect(queued()).toEqual([]);
	});
});

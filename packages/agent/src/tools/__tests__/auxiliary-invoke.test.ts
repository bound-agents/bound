import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, auxPlaceholderText } from "@bound/core";
import type { ToolContext } from "../../types";
import { AUX_LOOP_ABORTED_KEY } from "../aux-dispatch-rejection";
import { createAuxTool } from "../auxiliary";

function getExecute(tool: ReturnType<typeof createAuxTool>) {
	const execute = tool.execute;
	if (!execute) throw new Error("Tool execute is required");
	return execute;
}

describe("Native Aux Tool (invoke slice)", () => {
	let db: Database;
	const siteId = "test-site";
	let ctx: ToolContext;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		// Insert a parent thread so findThreadUserAndInterfaceById succeeds
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted, model_hint, agent_id, parent_thread_id)
			 VALUES ('parent-thread', 'user-123', 'boundless', '${siteId}', 0, 'parent', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, NULL, NULL, NULL)`,
		);
		ctx = {
			db,
			siteId,
			threadId: "parent-thread",
			eventBus: {
				on: () => {},
				off: () => {},
				emit: () => {},
				once: () => {},
			} as any,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
			},
		} as ToolContext;
	});

	afterEach(() => {
		db.close();
	});

	describe("invoke validation", () => {
		it("requires name", async () => {
			const exec = getExecute(createAuxTool(ctx));
			const out = await exec({ action: "invoke", instructions: "do something" });
			expect(out).toContain("'name' is required");
		});

		it("requires instructions", async () => {
			// Define the agent first so name validation passes
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = await exec({ action: "invoke", name: "tama" });
			expect(out).toContain("'instructions' is required");
		});

		it("errors on unknown agent name", async () => {
			const exec = getExecute(createAuxTool(ctx));
			const out = await exec({ action: "invoke", name: "ghost", instructions: "do something" });
			expect(out).toContain("no active auxiliary agent named 'ghost'");
		});

		it("errors on retired agent", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "retire", name: "tama" });
			const out = await exec({ action: "invoke", name: "tama", instructions: "do something" });
			expect(out).toContain("no active auxiliary agent named 'tama'");
		});

		it("rejects invalid name format", async () => {
			const exec = getExecute(createAuxTool(ctx));
			const out = await exec({ action: "invoke", name: "Bad Name!", instructions: "do something" });
			expect(out).toContain("Invalid aux name");
		});
	});

	describe("invoke lifecycle", () => {
		it("emits aux:completed for successful synchronous invocations", async () => {
			const events: string[] = [];
			const exec = getExecute(
				createAuxTool({
					...ctx,
					eventBus: { ...ctx.eventBus, emit: (name: string) => events.push(name) } as any,
					auxLoopRunner: async () => ({ summary: "done" }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "inspect" });
			expect(events).toContain("aux:completed");
		});

		it("emits aux:completed when a synchronous invocation throws", async () => {
			const events: string[] = [];
			const exec = getExecute(
				createAuxTool({
					...ctx,
					eventBus: { ...ctx.eventBus, emit: (name: string) => events.push(name) } as any,
					auxLoopRunner: async () => {
						throw new Error("boom");
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const result = await exec({ action: "invoke", name: "tama", instructions: "inspect" });
			expect(result).toContain("boom");
			expect(events).toContain("aux:completed");
		});

		it("emits aux:started with the child thread before its synchronous loop runs", async () => {
			const events: Array<Record<string, unknown>> = [];
			const exec = getExecute(
				createAuxTool({
					...ctx,
					eventBus: {
						...ctx.eventBus,
						emit: (name: string, data: Record<string, unknown>) => {
							if (name === "aux:started") events.push(data);
						},
					} as any,
					auxLoopRunner: async () => {
						expect(events).toHaveLength(1);
						return { summary: "done" };
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "inspect" });
			expect(events[0]).toMatchObject({ parent_thread_id: "parent-thread", agent_name: "tama" });
			expect(events[0]?.thread_id).toMatch(/^[0-9a-f-]{36}$/);
		});
	});

	describe("invoke lifecycle call_id (#324)", () => {
		it("stamps the invoking call id on aux:started and foreground aux:completed", async () => {
			const events: Array<{ name: string; data: Record<string, unknown> }> = [];
			const tool = createAuxTool({
				...ctx,
				eventBus: {
					...ctx.eventBus,
					emit: (name: string, data: Record<string, unknown>) => events.push({ name, data }),
				} as any,
				auxLoopRunner: async () => ({ summary: "done" }),
			});
			const exec = getExecute(tool);
			await exec({ action: "define", name: "tama", persona: "test" });
			await (tool.execute as any)(
				{ action: "invoke", name: "tama", instructions: "go" },
				"call-42",
			);
			const started = events.find((e) => e.name === "aux:started");
			const completed = events.find((e) => e.name === "aux:completed");
			expect(started?.data.call_id).toBe("call-42");
			expect(completed?.data.call_id).toBe("call-42");
			expect(completed?.data.thread_id).toBe(started?.data.thread_id);
		});

		it("omits call_id when the invoke carries no call id", async () => {
			const events: Array<{ name: string; data: Record<string, unknown> }> = [];
			const exec = getExecute(
				createAuxTool({
					...ctx,
					eventBus: {
						...ctx.eventBus,
						emit: (name: string, data: Record<string, unknown>) => events.push({ name, data }),
					} as any,
					auxLoopRunner: async () => ({ summary: "done" }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "go" });
			for (const e of events.filter((x) => x.name.startsWith("aux:"))) {
				expect("call_id" in e.data).toBe(false);
			}
		});
	});

	describe("invoke thread creation (no loop runner)", () => {
		it("creates a child thread with agent_id and parent_thread_id", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test persona" });

			const out = await exec({
				action: "invoke",
				name: "tama",
				instructions: "go check the files",
			});

			// Without a loop runner, returns the thread handle
			expect(out).toContain("thread");
			expect(out).toContain("Loop runner not available");

			// Verify the thread was created with correct fields
			const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as any;
			const thread = db
				.query(
					"SELECT id, agent_id, parent_thread_id, interface, title FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1",
				)
				.get(agent.id) as {
				id: string;
				agent_id: string;
				parent_thread_id: string;
				interface: string;
				title: string;
			} | null;

			expect(thread).not.toBeNull();
			expect(thread?.agent_id).toBe(agent.id);
			expect(thread?.parent_thread_id).toBe("parent-thread");
			expect(thread?.interface).toBe("aux");
			expect(thread?.title).toBe("aux: tama");
		});

		it("seeds instructions as a user message with sender_role=main", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "go check the files",
			});

			// Find the seeded message
			const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as any;
			const thread = db
				.query("SELECT id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
				.get(agent.id) as { id: string };

			const msg = db
				.query(
					"SELECT role, content, metadata FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
				)
				.get(thread.id) as { role: string; content: string; metadata: string } | null;

			expect(msg).not.toBeNull();
			expect(msg?.content).toBe("go check the files");
			expect(msg?.metadata).toContain('"sender_role":"main"');
		});

		it("stamps the configured main-agent name as user_name on the seed (#339)", async () => {
			db.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('agent_name', '  Polaris ', '2026-01-01T00:00:00Z', 0)",
			);
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "go" });

			const seed = db
				.query(
					"SELECT m.metadata FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.parent_thread_id = 'parent-thread' AND m.role = 'user'",
				)
				.get() as { metadata: string };
			const metadata = JSON.parse(seed.metadata);
			expect(metadata.sender_role).toBe("main");
			expect(metadata.user_name).toBe("Polaris");
		});

		it("keeps the name frozen on older seeds after a rename, and omits it when unset (#339)", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "first" });
			db.run(
				"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('agent_name', 'Polaris', '2026-01-01T00:00:00Z', 0)",
			);
			await exec({ action: "invoke", name: "tama", instructions: "second" });
			db.run("UPDATE cluster_config SET value = 'Vega' WHERE key = 'agent_name'");

			const rows = db
				.query(
					"SELECT m.content, m.metadata FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.parent_thread_id = 'parent-thread' AND m.role = 'user'",
				)
				.all() as Array<{ content: string; metadata: string }>;
			const byContent = new Map(rows.map((r) => [r.content, JSON.parse(r.metadata)]));
			expect(byContent.get("first")).toEqual({
				sender_role: "main",
				satellite_principal: "user-123",
			});
			expect(byContent.get("second")?.user_name).toBe("Polaris");
		});

		it("uses model override when provided", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test", model_hint: "haiku" });

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "do something",
				model: "sonnet",
			});

			const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as any;
			const thread = db
				.query("SELECT model_hint FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
				.get(agent.id) as { model_hint: string } | null;

			expect(thread?.model_hint).toBe("sonnet");
		});

		it("falls back to agent model_hint when no override", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test", model_hint: "haiku" });

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "do something",
			});

			const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as any;
			const thread = db
				.query("SELECT model_hint FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
				.get(agent.id) as { model_hint: string } | null;

			expect(thread?.model_hint).toBe("haiku");
		});

		it("inherits the parent thread's user_id", async () => {
			const exec = getExecute(createAuxTool(ctx));
			await exec({ action: "define", name: "tama", persona: "test" });

			// Parent thread already inserted by beforeEach with user_id='user-123'

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "do something",
			});

			const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as any;
			const thread = db
				.query("SELECT user_id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
				.get(agent.id) as { user_id: string } | null;

			expect(thread?.user_id).toBe("user-123");
		});
	});

	describe("invoke with loop runner", () => {
		it("calls auxLoopRunner and returns its summary", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "aux completed: found 3 files",
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({
				action: "invoke",
				name: "tama",
				instructions: "count files",
			});

			// The result is a ToolResultWithMetadata: the LLM-visible content is
			// the summary alone, and the child-thread link rides metadata.aux_thread
			// (the web chat view reads it to render the aux-invocation card).
			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.content).toBe("aux completed: found 3 files");
			expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
		});

		it("strips reasoning and tool transcript blocks from an aux result", async () => {
			const transcript = JSON.stringify([
				{ type: "thinking", thinking: "private reasoning", signature: "sig" },
				{ type: "tool_use", id: "call-1", name: "query", input: { sql: "SELECT 1" } },
				{ type: "text", text: "The final answer." },
			]);
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({ summary: transcript }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({ action: "invoke", name: "tama", instructions: "investigate" });
			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.content).toBe("The final answer.");
			expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
		});

		it("returns an Error: result when the runner rejects the dispatch (#295)", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "Error: client session unavailable for aux dispatch",
						error: "client session unavailable for aux dispatch",
						rejected: true,
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });

			const res = out as { content: string };
			// Yard fails an effect whose content starts with "Error:".
			expect(res.content).toStartWith("Error: auxiliary agent 'tama' was not started:");
			expect(res.content).toContain("client session unavailable for aux dispatch");
		});

		it("marks a runner rejection with typed metadata so Yard ends the run (#316)", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "Error: client session unavailable for aux dispatch: p",
						error: "client session unavailable for aux dispatch: p",
						rejected: true,
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });

			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.metadata.aux_dispatch_rejected).toBe(true);
			expect(res.metadata.aux_dispatch_reason).toBe(
				"client session unavailable for aux dispatch: p",
			);
			expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
		});

		it("marks a parent-cancel abort with typed metadata so Yard ends the run", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "",
						aborted: true,
						error: "auxiliary agent loop was aborted",
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });

			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.content).toStartWith("Error: auxiliary agent 'tama' was aborted:");
			expect(res.metadata.aux_loop_aborted).toBe(true);
			expect(res.metadata.aux_dispatch_reason).toBe("auxiliary agent loop was aborted");
			expect(res.metadata.aux_dispatch_rejected).toBeUndefined();
			expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
		});

		it("leaves an errand that completed with error unmarked (#316)", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({ summary: "", error: "tests failed" }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });
			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.metadata.aux_dispatch_rejected).toBeUndefined();
		});

		it("says that a capped aux did not start, without ending a Yard run (#974)", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({ summary: "", error: "too many", notStarted: true }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });
			const res = out as { content: string; metadata: Record<string, unknown> };
			expect(res.content).toBe("Error: auxiliary agent 'tama' did not start: too many");
			expect(res.metadata.aux_dispatch_rejected).toBeUndefined();
		});

		it("returns an error when the loop fails without a message (#1002)", async () => {
			const exec = getExecute(
				createAuxTool({ ...ctx, auxLoopRunner: async () => ({ summary: "half done", error: "" }) }),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = await exec({ action: "invoke", name: "tama", instructions: "edit" });
			expect((out as { content: string }).content).toBe(
				"Error: auxiliary agent 'tama' completed with error: The turn failed without an error message.",
			);
		});

		it("returns error summary when loop runner errors", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "",
						error: "model timeout",
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			const out = await exec({
				action: "invoke",
				name: "tama",
				instructions: "count files",
			});

			const res = out as { content: string; metadata: Record<string, unknown> };
			// The loop and Yard both read a leading "Error:" as a failure (#973).
			expect(res.content).toStartWith("Error: auxiliary agent 'tama' completed with error:");
			expect(res.content).toContain("model timeout");
			expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
		});

		it("passes allowlisted tools from agent definition", async () => {
			let receivedTools: string[] | null = null;
			let receivedPersona = "";
			let receivedModelHint: string | null = null;

			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async (params) => {
						receivedTools = params.allowlistedTools;
						receivedPersona = params.persona;
						receivedModelHint = params.modelHint;
						return { summary: "ok" };
					},
				}),
			);
			await exec({
				action: "define",
				name: "tama",
				persona: "methodical scout",
				tools: ["read", "grep", "memory"],
				model_hint: "haiku",
			});

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "search for X",
			});

			expect(receivedTools).toEqual(["read", "grep", "memory"]);
			expect(receivedPersona).toBe("methodical scout");
			expect(receivedModelHint).toBe("haiku");
		});

		it("passes null allowlistedTools when agent has no tool restriction", async () => {
			let receivedTools: string[] | null | undefined;
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async (params) => {
						receivedTools = params.allowlistedTools;
						return { summary: "ok" };
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "do something",
			});

			expect(receivedTools).toBeNull();
		});

		it("passes model override to loop runner instead of agent default", async () => {
			let receivedModel: string | null = null;
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async (params) => {
						receivedModel = params.modelHint;
						return { summary: "ok" };
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test", model_hint: "haiku" });

			await exec({
				action: "invoke",
				name: "tama",
				instructions: "do something",
				model: "sonnet",
			});

			expect(receivedModel).toBe("sonnet");
		});
	});

	describe("invoke annotations", () => {
		it("marks invoke as non-idempotent and not read-only", () => {
			const tool = createAuxTool(ctx);
			const resolve = tool.resolveAnnotations;
			if (!resolve) throw new Error("resolveAnnotations expected");
			expect(resolve({ action: "invoke" })).toEqual({ idempotent: false, readOnly: false });
		});
	});
});

// #76 — tool backgrounding. `invoke` with `background: true` returns a
// DeferredToolResult instead of blocking on the nested loop. The loop writes a
// placeholder tool_result; when the aux finishes, resolveDeferredToolResult
// swaps in the real content and re-wakes the parent loop.
describe("invoke with background: true", () => {
	let db: Database;
	const siteId = "test-site";
	let ctx: ToolContext;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.run(
			`INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, summary_model_id, extracted_through, created_at, last_message_at, modified_at, deleted, model_hint, agent_id, parent_thread_id)
			 VALUES ('parent-thread', 'user-123', 'boundless', '${siteId}', 0, 'parent', NULL, NULL, NULL, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 0, NULL, NULL, NULL)`,
		);
		ctx = {
			db,
			siteId,
			threadId: "parent-thread",
			eventBus: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} } as any,
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		} as ToolContext;
	});

	afterEach(() => {
		db.close();
	});

	it("returns a DeferredToolResult rather than the aux summary", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "aux completed: found 3 files" }),
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		const out = await exec(
			{ action: "invoke", name: "tama", instructions: "search", background: true },
			"call-1",
		);

		expect(typeof out).toBe("object");
		expect((out as any).deferred).toBe(true);
		expect((out as any).description).toContain("tama");
		expect((out as any).description).toContain("background");
	});

	// The whole point: the parent loop must not be held at the junction while the
	// nested loop runs. execute() resolves before the runner does.
	it("returns before the nested loop completes", async () => {
		let released: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			released = resolve;
		});
		let runnerFinished = false;
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => {
					await gate;
					runnerFinished = true;
					return { summary: "late result" };
				},
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		const out = await exec(
			{ action: "invoke", name: "tama", instructions: "slow work", background: true },
			"call-slow",
		);

		expect((out as any).deferred).toBe(true);
		// Rows that lost their metadata are recognised by this text (#955).
		expect((out as any).description).toBe(
			auxPlaceholderText("tama", (out as any).metadata.aux_thread),
		);
		expect(runnerFinished).toBe(false);
		released?.();
	});

	it("stamps the parent correlation on the child's seed message", async () => {
		const exec = getExecute(createAuxTool(ctx));
		await exec({ action: "define", name: "tama", persona: "test" });

		await exec(
			{ action: "invoke", name: "tama", instructions: "dig through the logs", background: true },
			"call-corr",
		);

		const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as { id: string };
		const thread = db
			.query("SELECT id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
			.get(agent.id) as { id: string };
		const seed = db
			.query(
				"SELECT content, metadata FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
			)
			.get(thread.id) as { content: string; metadata: string };

		const metadata = JSON.parse(seed.metadata);
		expect(seed.content).toBe("dig through the logs");
		expect(metadata.sender_role).toBe("main");
		expect(metadata.background_parent).toEqual({
			thread_id: "parent-thread",
			call_id: "call-corr",
			agent_name: "tama",
		});
	});

	it("enqueues the seed through the dispatch spool for the server dispatcher", async () => {
		const exec = getExecute(createAuxTool(ctx));
		await exec({ action: "define", name: "tama", persona: "test" });

		await exec(
			{ action: "invoke", name: "tama", instructions: "work", background: true },
			"call-queue",
		);

		const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as { id: string };
		const thread = db
			.query("SELECT id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
			.get(agent.id) as { id: string };
		const entry = db
			.query(
				"SELECT claim_state AS status, json_extract(payload, '$.event_type') AS event_type FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ? ORDER BY created_at ASC LIMIT 1",
			)
			.get(thread.id) as { status: string; event_type: string } | null;

		expect(entry).not.toBeNull();
		expect(entry?.status).toBe("pending");
		expect(entry?.event_type).toBe("user_message");
	});

	it("emits notify:enqueued for the child thread so dispatch wakes immediately", async () => {
		const emitted: Array<{ event: string; payload: unknown }> = [];
		const exec = getExecute(
			createAuxTool({
				...ctx,
				eventBus: {
					on: () => {},
					off: () => {},
					emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
					once: () => {},
				} as any,
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		await exec(
			{ action: "invoke", name: "tama", instructions: "work", background: true },
			"call-wake",
		);

		const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as { id: string };
		const thread = db
			.query("SELECT id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
			.get(agent.id) as { id: string };
		const wake = emitted.find((e) => e.event === "notify:enqueued");
		expect(wake).toBeDefined();
		expect((wake?.payload as { thread_id: string }).thread_id).toBe(thread.id);
	});

	it("does not run the in-process loop runner for a background invocation", async () => {
		let runnerCalls = 0;
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => {
					runnerCalls++;
					return { summary: "should not run inline" };
				},
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		const out = await exec(
			{ action: "invoke", name: "tama", instructions: "work", background: true },
			"call-noinline",
		);
		await new Promise((r) => setTimeout(r, 10));

		expect((out as any).deferred).toBe(true);
		expect(runnerCalls).toBe(0);
	});

	it("does not stamp foreground invocations with a parent correlation", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "fg done" }),
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		await exec({ action: "invoke", name: "tama", instructions: "fg work" }, "call-fg");

		const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as { id: string };
		const thread = db
			.query("SELECT id FROM threads WHERE agent_id = ? ORDER BY created_at DESC LIMIT 1")
			.get(agent.id) as { id: string };
		const seed = db
			.query(
				"SELECT metadata FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1",
			)
			.get(thread.id) as { metadata: string };

		const metadata = JSON.parse(seed.metadata);
		expect(metadata.sender_role).toBe("main");
		expect(metadata.background_parent).toBeUndefined();

		const queued = db
			.query(
				"SELECT COUNT(*) AS c FROM durable_work WHERE kind = 'dispatch_message' AND json_extract(payload, '$.thread_id') = ?",
			)
			.get(thread.id) as { c: number };
		expect(queued.c).toBe(0);
	});

	it("creates one child thread per background invocation", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "ok" }),
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		await exec({ action: "invoke", name: "tama", instructions: "a", background: true }, "c1");
		await exec({ action: "invoke", name: "tama", instructions: "b", background: true }, "c2");

		const agent = db.query("SELECT id FROM agents WHERE name = ?").get("tama") as { id: string };
		const threads = db
			.query("SELECT COUNT(*) AS c FROM threads WHERE agent_id = ?")
			.get(agent.id) as { c: number };
		expect(threads.c).toBe(2);
	});

	// Without a call_id the loop has nothing to correlate a later result against,
	// so deferral is impossible — fall back to the blocking path rather than
	// stranding the work.
	it("falls back to synchronous execution when no callId is supplied", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "sync summary" }),
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		const out = await exec({
			action: "invoke",
			name: "tama",
			instructions: "work",
			background: true,
		});

		const res = out as { content: string; metadata: Record<string, unknown> };
		expect(res.content).toBe("sync summary");
		expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("still blocks when background is omitted", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "blocking summary" }),
			}),
		);
		await exec({ action: "define", name: "tama", persona: "test" });

		const out = await exec({ action: "invoke", name: "tama", instructions: "work" }, "call-sync");

		const res = out as { content: string; metadata: Record<string, unknown> };
		expect(res.content).toBe("blocking summary");
		expect(res.metadata.aux_thread).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("validates the identity before deferring", async () => {
		const exec = getExecute(
			createAuxTool({
				...ctx,
				auxLoopRunner: async () => ({ summary: "should not run" }),
			}),
		);

		const out = await exec(
			{ action: "invoke", name: "ghost", instructions: "work", background: true },
			"call-ghost",
		);

		expect(typeof out).toBe("string");
		expect(out).toContain("no active auxiliary agent named 'ghost'");
	});

	describe("foreground recovery stamps (#1082)", () => {
		const seedOf = () =>
			JSON.parse(
				(
					db
						.query(
							"SELECT m.metadata FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.agent_id IS NOT NULL AND m.role = 'user' ORDER BY m.created_at DESC LIMIT 1",
						)
						.get() as { metadata: string }
				).metadata,
			) as Record<string, unknown>;

		it("stores an ordinary runner throw as a finished error report", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => {
						throw new Error("boom");
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "go" }, "call-t");
			const meta = seedOf();
			expect(meta.foreground_parent).toMatchObject({ call_id: "call-t" });
			expect(meta.foreground_report).toEqual({
				content: "Error: auxiliary agent 'tama' failed: boom",
				is_error: true,
			});
			expect(meta.foreground_settled).toBeUndefined();
		});

		it("leaves a throw during shutdown recoverable", async () => {
			const stop = new AbortController();
			const exec = getExecute(
				createAuxTool({
					...ctx,
					abortSignal: stop.signal,
					auxLoopRunner: async () => {
						stop.abort(new Error("shutdown"));
						throw new Error("stream closed");
					},
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "go" }, "call-s");
			const meta = seedOf();
			expect(meta.foreground_parent).toMatchObject({ call_id: "call-s" });
			expect(meta.foreground_report).toBeUndefined();
			expect(meta.foreground_settled).toBeUndefined();
		});

		it("does not stamp an errand invoked from an aux thread", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					agentId: "outer-agent",
					auxLoopRunner: async () => ({ summary: "done" }),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			await exec({ action: "invoke", name: "tama", instructions: "go" }, "call-n");
			const meta = seedOf();
			expect(meta.foreground_parent).toBeUndefined();
			expect(meta.foreground_report).toBeUndefined();
		});

		it("a stopped external turn is fatal to Yard and stores its report so recovery never reruns it", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "",
						error: "auxiliary agent loop was aborted: external turn stopped",
						aborted: true,
						mayHaveRun: true,
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = (await exec(
				{ action: "invoke", name: "tama", instructions: "go" },
				"call-x",
			)) as { content: string; metadata: Record<string, unknown> };
			expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
			const meta = seedOf();
			expect(meta.foreground_report).toEqual({ content: out.content, is_error: true });
			expect(out.content).toContain("was aborted");
		});

		it("an ordinary aborted errand is fatal to Yard and stores no report, so recovery reruns it", async () => {
			const exec = getExecute(
				createAuxTool({
					...ctx,
					auxLoopRunner: async () => ({
						summary: "",
						error: "auxiliary agent loop was aborted",
						aborted: true,
					}),
				}),
			);
			await exec({ action: "define", name: "tama", persona: "test" });
			const out = (await exec(
				{ action: "invoke", name: "tama", instructions: "go" },
				"call-y",
			)) as { content: string; metadata: Record<string, unknown> };
			expect(out.metadata[AUX_LOOP_ABORTED_KEY]).toBe(true);
			expect(seedOf().foreground_report).toBeUndefined();
		});
	});
});

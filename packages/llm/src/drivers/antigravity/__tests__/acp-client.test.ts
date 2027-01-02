import { describe, expect, test } from "bun:test";
import {
	type AgentContext,
	agent as acpAgent,
	type ContentBlock,
	methods,
	ndJsonStream,
	type PermissionOption,
	type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
	AgyAcpClient,
	AgyClientClosedError,
	AgyConfigNotConfirmedError,
	type AgyEvent,
	AgyMalformedInputError,
	AgyProcessExitError,
	toAgyEvent,
} from "../acp-client";
import { decideToolPermission, permissionOutcome } from "../tool-policy";

const OPTIONS: PermissionOption[] = [
	{ optionId: "allow", name: "Allow", kind: "allow_once" },
	{ optionId: "deny", name: "Deny", kind: "reject_once" },
];

type Update = SessionNotification["update"];

interface FakeAgentScript {
	/** Session config state; a missing key means the harness offers no such option. */
	config?: Record<string, string>;
	/** Applies a set request to the state (default: sets the requested key). */
	onSet?: (state: Record<string, string>, configId: string, value: string) => void;
	onPrompt?: (ctx: { client: AgentContext; sessionId: string; index: number }) => Promise<{
		stopReason: "end_turn" | "cancelled";
		usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
	}>;
	cancels?: string[];
	cancelWaiters?: Array<() => void>;
	resumes?: unknown[];
	prompts?: ContentBlock[][];
	sets?: string[];
	client?: AgentContext;
	/** The `session/new` result (default `{ sessionId: "s-1" }`). */
	sessionNew?: Record<string, unknown>;
}

/** Fake agy over crossed byte pipes; returns the raw agent→client pipe for fault injection. */
function fakeAgy(script: FakeAgentScript) {
	const a2c = new TransformStream<Uint8Array, Uint8Array>();
	const c2a = new TransformStream<Uint8Array, Uint8Array>();
	let promptIndex = 0;
	script.cancels ??= [];
	script.cancelWaiters ??= [];
	script.resumes ??= [];
	script.prompts ??= [];
	script.sets ??= [];
	const state = script.config ?? { model: "m0", thought_level: "high" };
	acpAgent({ name: "fake-agy" })
		.onRequest(methods.agent.initialize, () => ({ protocolVersion: 1, agentCapabilities: {} }))
		.onRequest(
			methods.agent.session.new,
			() => (script.sessionNew ?? { sessionId: "s-1" }) as never,
		)
		.onRequest(methods.agent.session.resume, ({ params }) => {
			script.resumes?.push(params);
			return {};
		})
		.onRequest(methods.agent.session.setConfigOption, ({ params }) => {
			const value = String(params.value);
			script.sets?.push(params.configId);
			if (script.onSet) script.onSet(state, params.configId, value);
			else state[params.configId] = value;
			return {
				configOptions: Object.entries(state).map(([id, current]) => ({
					id,
					name: id,
					type: "select" as const,
					currentValue: current,
					options: [{ value: current, name: current }],
				})),
			};
		})
		.onRequest(methods.agent.session.prompt, ({ params, client }) => {
			script.client = client;
			script.prompts?.push(params.prompt);
			const index = promptIndex++;
			return script.onPrompt
				? script.onPrompt({ client, sessionId: params.sessionId, index })
				: { stopReason: "end_turn" as const };
		})
		.onNotification(methods.agent.session.cancel, ({ params }) => {
			script.cancels?.push(params.sessionId);
			for (const wake of script.cancelWaiters?.splice(0) ?? []) wake();
		})
		.connect(ndJsonStream(a2c.writable, c2a.readable));
	return {
		stream: { readable: a2c.readable, writable: c2a.writable },
		async injectRaw(text: string, chunkSize = text.length) {
			const writer = a2c.writable.getWriter();
			const bytes = new TextEncoder().encode(text);
			for (let at = 0; at < bytes.length; at += chunkSize)
				await writer.write(bytes.subarray(at, at + chunkSize));
			writer.releaseLock();
		},
		async endStream() {
			const writer = a2c.writable.getWriter();
			await writer.close();
		},
	};
}

function update(client: AgentContext, sessionId: string, u: Update) {
	return client.notify(methods.client.session.update, { sessionId, update: u });
}

describe("tool policy (R-ET116, R-ET117)", () => {
	test("bridge entry points and task control are always allowed", () => {
		for (const name of ["call_mcp_tool", "list_resources", "read_resource", "manage_task"]) {
			expect(decideToolPermission({ name, kind: "other" }, { hasBmsBash: false })).toBe("allow");
		}
	});

	test("the harness timer `schedule` (kind other) is allowed as task control", () => {
		expect(decideToolPermission({ name: "schedule", kind: "other" }, { hasBmsBash: false })).toBe(
			"allow",
		);
	});

	test("command and file kinds, including search/delete/move, follow bms_bash", () => {
		for (const kind of ["read", "edit", "delete", "move", "search", "execute"]) {
			expect(decideToolPermission({ name: "x", kind }, { hasBmsBash: true })).toBe("allow");
			expect(decideToolPermission({ name: "x", kind }, { hasBmsBash: false })).toBe("deny");
		}
	});

	test("without bms_bash, reads inside harness directories are allowed and nothing else is", () => {
		const ctx = { hasBmsBash: false, harnessDirs: ["/h/mcp/bound", "/h/skills/"] };
		const read = (paths?: string[]) =>
			decideToolPermission({ name: "read_file", kind: "read", paths }, ctx);
		expect(read(["/h/mcp/bound/boundless_read.json"])).toBe("allow");
		expect(read(["/h/skills/a/SKILL.md", "/h/mcp/bound/x.json"])).toBe("allow");
		expect(read(undefined)).toBe("deny");
		expect(read([])).toBe("deny");
		expect(read(["h/mcp/bound/x.json"])).toBe("deny");
		expect(read(["/h/mcp/bound/../../../etc/passwd"])).toBe("deny");
		expect(read(["/h/mcp/bound/./x.json"])).toBe("deny");
		expect(read(["/h/mcp/bound/x.json", "/etc/passwd"])).toBe("deny");
		expect(read(["/h/mcp/boundevil/x.json"])).toBe("deny");
		expect(
			decideToolPermission(
				{ name: "write_file", kind: "edit", paths: ["/h/skills/a/SKILL.md"] },
				ctx,
			),
		).toBe("deny");
		expect(
			decideToolPermission(
				{ name: "read_file", kind: "read", paths: ["/x/y"] },
				{ hasBmsBash: false, harnessDirs: ["x"] },
			),
		).toBe("deny");
	});

	test("web access, think, mode switch, other and unknown are denied", () => {
		for (const kind of ["fetch", "think", "switch_mode", "other", "made_up", null]) {
			expect(decideToolPermission({ name: "web_search", kind }, { hasBmsBash: true })).toBe("deny");
		}
	});

	test("outcome picks only one-shot options and fails closed", () => {
		expect(permissionOutcome("allow", OPTIONS)).toEqual({ outcome: "selected", optionId: "allow" });
		expect(permissionOutcome("deny", OPTIONS)).toEqual({ outcome: "selected", optionId: "deny" });
		const alwaysOnly: PermissionOption[] = [
			{ optionId: "aa", name: "Always", kind: "allow_always" },
		];
		expect(permissionOutcome("allow", alwaysOnly)).toEqual({ outcome: "cancelled" });
	});
});

describe("toAgyEvent", () => {
	test("usage_update is ignored (R-ET147)", () => {
		expect(
			toAgyEvent({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 5, size: 10 } }),
		).toBeNull();
	});

	test("tool events carry the call's input, messageId and content (R-ET123, R-ET124)", () => {
		const event = toAgyEvent({
			sessionId: "s",
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "t1",
				title: "Run schedule",
				name: "schedule",
				kind: "other",
				rawInput: { DurationSeconds: 20 },
				content: [{ type: "content", content: { type: "text", text: "out" } }],
				messageId: "step-3",
			} as Update,
		});
		expect(event).toMatchObject({
			type: "tool_call",
			input: { DurationSeconds: 20 },
			messageId: "step-3",
			content: [{ type: "content", content: { type: "text", text: "out" } }],
		});
	});
});

describe("AgyAcpClient", () => {
	test("initialize, new session, configure with confirmation, prompt with typed events and final usage", async () => {
		const fake = fakeAgy({
			onPrompt: async ({ client, sessionId }) => {
				await update(client, sessionId, {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: "hm" },
				});
				await update(client, sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "hi" },
				});
				await update(client, sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "t1",
					title: "Run ls",
					name: "run_command",
					kind: "execute",
					status: "in_progress",
					locations: [{ path: "/w" }],
				});
				await update(client, sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: "t1",
					status: "completed",
					rawOutput: { exit_code: 2 },
				});
				await update(client, sessionId, { sessionUpdate: "usage_update", used: 999, size: 1000 });
				return {
					stopReason: "end_turn",
					usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
				};
			},
		});
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const sessionId = await agy.newSession("/w");
		await expect(
			agy.configure(sessionId, { model: "gemini-x", thoughtLevel: "high" }),
		).resolves.toEqual({
			model: "gemini-x",
			thoughtLevel: "high",
		});
		const events: AgyEvent[] = [];
		agy.setEventSink(sessionId, (event) => events.push(event));
		const result = await agy.prompt(sessionId, "go");
		expect(result).toEqual({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
		});
		expect(events.map((event) => event.type)).toEqual([
			"thinking",
			"text",
			"tool_call",
			"tool_call_update",
		]);
		const call = events[2] as Extract<AgyEvent, { type: "tool_call" }>;
		expect(call.name).toBe("run_command");
		expect(call.kind).toBe("execute");
		expect(call.locations).toEqual([{ path: "/w" }]);
		const done = events[3] as Extract<AgyEvent, { type: "tool_call_update" }>;
		expect(done.status).toBe("completed");
		expect(done.exitCode).toBe(2);
		agy.close();
	});

	test("one sink per session: overlapping prompts deliver each update once, and updates after the prompts still arrive", async () => {
		let releaseFirst: () => void = () => {};
		let releaseSecond: () => void = () => {};
		const script: FakeAgentScript = {
			onPrompt: ({ client, sessionId, index }) =>
				new Promise((resolve) => {
					if (index === 0) releaseFirst = () => resolve({ stopReason: "end_turn" });
					else {
						void update(client, sessionId, {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: "during" },
						});
						releaseSecond = () => resolve({ stopReason: "end_turn" });
					}
				}),
		};
		const fake = fakeAgy(script);
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const texts: string[] = [];
		agy.setEventSink("s-1", (event) => {
			if (event.type === "text") texts.push(event.text);
		});
		const first = agy.prompt("s-1", "build");
		await Bun.sleep(5);
		const second = agy.prompt("s-1", "question");
		await Bun.sleep(10);
		releaseFirst();
		releaseSecond();
		await Promise.all([first, second]);
		await update(script.client as AgentContext, "s-1", {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: "after" },
		});
		await Bun.sleep(10);
		expect(texts).toEqual(["during", "after"]);
		agy.close();
	});

	test("prompt sends content blocks including images (R-ET98)", async () => {
		const script: FakeAgentScript = {};
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		const blocks: ContentBlock[] = [
			{ type: "text", text: "look" },
			{ type: "image", data: "aGk=", mimeType: "image/png" },
		];
		await agy.prompt("s-1", blocks);
		await agy.prompt("s-1", "plain");
		expect(script.prompts).toEqual([blocks, [{ type: "text", text: "plain" }]]);
		agy.close();
	});

	test("resume session sends the session id, cwd and no MCP servers", async () => {
		const script: FakeAgentScript = {};
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		await agy.resumeSession("s-old", "/w");
		expect(script.resumes).toEqual([{ sessionId: "s-old", cwd: "/w", mcpServers: [] }]);
		agy.close();
	});

	test("an unconfirmed model fails before any prompt (R-ET111)", async () => {
		const script: FakeAgentScript = {
			onSet: (state, id, value) => {
				state[id] = id === "model" ? "other-model" : value;
			},
		};
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		await expect(
			agy.configure("s-1", { model: "gemini-x", thoughtLevel: "high" }),
		).rejects.toBeInstanceOf(AgyConfigNotConfirmedError);
		expect(script.prompts).toEqual([]);
		agy.close();
	});

	test("a thinking level that changes the model is an unconfirmed model", async () => {
		const script: FakeAgentScript = {
			onSet: (state, id, value) => {
				state[id] = value;
				if (id === "thought_level") state.model = "fallback-model";
			},
		};
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		const error = await agy.configure("s-1", { model: "m", thoughtLevel: "high" }).catch((e) => e);
		expect(error).toBeInstanceOf(AgyConfigNotConfirmedError);
		expect((error as AgyConfigNotConfirmedError).configId).toBe("model");
		expect((error as AgyConfigNotConfirmedError).actual).toBe("fallback-model");
		agy.close();
	});

	test("a thinking level the harness did not take is reported, not failed", async () => {
		const script: FakeAgentScript = {
			onSet: (state, id, value) => {
				state[id] = id === "thought_level" ? "low" : value;
			},
		};
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		await expect(agy.configure("s-1", { model: "m", thoughtLevel: "high" })).resolves.toEqual({
			model: "m",
			thoughtLevel: "low",
		});
		agy.close();
	});

	test("a model that offers no thinking level reports none", async () => {
		const script: FakeAgentScript = { config: { model: "m0" } };
		const agy = new AgyAcpClient({ stream: fakeAgy(script).stream });
		await agy.initialize();
		await expect(agy.configure("s-1", { model: "m", thoughtLevel: "high" })).resolves.toEqual({
			model: "m",
			thoughtLevel: null,
		});
		expect(script.sets).toEqual(["model"]);
		agy.close();
	});

	test("a second prompt during a turn resolves separately with its own usage", async () => {
		let releaseFirst: () => void = () => {};
		let releaseSecond: () => void = () => {};
		const fake = fakeAgy({
			onPrompt: ({ index }) =>
				new Promise((resolve) => {
					const usage = { inputTokens: index + 1, outputTokens: 1, totalTokens: index + 2 };
					if (index === 0) releaseFirst = () => resolve({ stopReason: "end_turn", usage });
					else releaseSecond = () => resolve({ stopReason: "end_turn", usage });
				}),
		});
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const first = agy.prompt("s-1", "build");
		await Bun.sleep(5);
		const second = agy.prompt("s-1", "question");
		await Bun.sleep(5);
		releaseFirst();
		expect((await first).usage?.inputTokens).toBe(1);
		releaseSecond();
		expect((await second).usage?.inputTokens).toBe(2);
		agy.close();
	});

	test("cancel stops a running prompt", async () => {
		const script: FakeAgentScript = {};
		script.onPrompt = () =>
			new Promise((resolve) =>
				script.cancelWaiters?.push(() => resolve({ stopReason: "cancelled" })),
			);
		const fake = fakeAgy(script);
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const running = agy.prompt("s-1", "long");
		await Bun.sleep(5);
		await agy.cancel("s-1");
		expect((await running).stopReason).toBe("cancelled");
		expect(script.cancels).toEqual(["s-1"]);
		agy.close();
	});

	test("cancel sent while the final response is in flight neither throws nor loses the result", async () => {
		const script: FakeAgentScript = {};
		script.onPrompt = async ({ client, sessionId }) => {
			// The update reaches the client first; the response is written right behind it,
			// so the client's cancel crosses the response on the wire.
			void update(client, sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "x" },
			});
			return { stopReason: "end_turn", usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } };
		};
		const fake = fakeAgy(script);
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		let cancelled: Promise<void> | null = null;
		agy.setEventSink("s-1", () => {
			cancelled ??= agy.cancel("s-1");
		});
		const result = await agy.prompt("s-1", "short");
		expect(cancelled).not.toBeNull();
		await expect(cancelled as unknown as Promise<void>).resolves.toBeUndefined();
		expect(result).toEqual({
			stopReason: "end_turn",
			usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 },
		});
		await Bun.sleep(10);
		expect(script.cancels).toEqual(["s-1"]);
		await expect(agy.cancel("s-1")).resolves.toBeUndefined();
		agy.close();
	});

	test("the stream closing mid-prompt is a process exit error", async () => {
		const fake = fakeAgy({ onPrompt: () => new Promise(() => {}) });
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const running = agy.prompt("s-1", "go");
		await Bun.sleep(5);
		await fake.endStream();
		await expect(running).rejects.toBeInstanceOf(AgyProcessExitError);
		await expect(agy.cancel("s-1")).resolves.toBeUndefined();
	});

	test("our own close() is not a process exit", async () => {
		const fake = fakeAgy({ onPrompt: () => new Promise(() => {}) });
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const running = agy.prompt("s-1", "go");
		await Bun.sleep(5);
		agy.close();
		const error = await running.catch((e) => e);
		expect(error).toBeInstanceOf(AgyClientClosedError);
		expect(error).not.toBeInstanceOf(AgyProcessExitError);
	});

	test("a malformed line is a distinct error that keeps only the line length", async () => {
		const fake = fakeAgy({ onPrompt: () => new Promise(() => {}) });
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		const running = agy.prompt("s-1", "go");
		await Bun.sleep(5);
		await fake.injectRaw("secret conversation text\n");
		const error = await running.catch((e) => e);
		expect(error).toBeInstanceOf(AgyMalformedInputError);
		expect((error as AgyMalformedInputError).length).toBe("secret conversation text".length);
		expect(typeof (error as { line?: unknown }).line).not.toBe("string");
		expect(JSON.stringify({ ...error, message: error.message })).not.toContain("secret");
	});
	test("an oversized line is malformed input, not a process exit", async () => {
		const fake = fakeAgy({ onPrompt: () => new Promise(() => {}) });
		const agy = new AgyAcpClient({ stream: fake.stream, maxMessageBytes: 1024 });
		await agy.initialize();
		const running = agy.prompt("s-1", "go");
		await Bun.sleep(5);
		// The watcher stops reading at the limit, so the rest of the write is refused.
		await fake
			.injectRaw(`{"jsonrpc":"2.0","method":"x","params":{"pad":"${"a".repeat(4096)}"}}\n`, 256)
			.catch(() => {});
		await expect(running).rejects.toBeInstanceOf(AgyMalformedInputError);
	});
	test("a long line split into many chunks is checked in linear time", async () => {
		const script: FakeAgentScript = { onPrompt: () => new Promise(() => {}) };
		const fake = fakeAgy(script);
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		let got = 0;
		agy.setEventSink("s-1", (event) => {
			if (event.type === "text") got = event.text.length;
		});
		agy.prompt("s-1", "go").catch(() => {});
		await Bun.sleep(5);
		const text = "a".repeat(16 * 1024 * 1024);
		const line = `${JSON.stringify({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "s-1",
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
			},
		})}\n`;
		const started = performance.now();
		await fake.injectRaw(line, 8 * 1024);
		while (got === 0 && performance.now() - started < 15_000) await Bun.sleep(5);
		expect(got).toBe(text.length);
		expect(performance.now() - started).toBeLessThan(4_000);
		agy.close();
	}, 20_000);

	test("permission requests are answered by the pure policy, with the call's paths", async () => {
		const answers: unknown[] = [];
		const fake = fakeAgy({
			onPrompt: async ({ client, sessionId }) => {
				const asks = [
					{ toolCallId: "a", kind: "execute" as const },
					{ toolCallId: "b", kind: "fetch" as const },
					{ toolCallId: "c", kind: "read" as const, locations: [{ path: "/h/mcp/x.json" }] },
					{ toolCallId: "d", kind: "read" as const, rawInput: { Path: "/etc/passwd" } },
					{
						toolCallId: "e",
						kind: "read" as const,
						locations: [{ path: "/h/mcp/x.json" }],
						rawInput: { Path: "/etc/passwd" },
					},
				];
				for (const toolCall of asks) {
					answers.push(
						await client.request(methods.client.session.requestPermission, {
							sessionId,
							toolCall,
							options: OPTIONS,
						}),
					);
				}
				return { stopReason: "end_turn" };
			},
		});
		const agy = new AgyAcpClient({
			stream: fake.stream,
			policy: { hasBmsBash: false, harnessDirs: ["/h/mcp"] },
		});
		await agy.initialize();
		await agy.prompt("s-1", "go");
		const picked = answers.map(
			(answer) => (answer as { outcome: { optionId: string } }).outcome.optionId,
		);
		expect(picked).toEqual(["deny", "deny", "allow", "deny", "deny"]);
		agy.close();
	});

	test("with bms_bash, command tools are allowed", async () => {
		const answers: unknown[] = [];
		const fake = fakeAgy({
			onPrompt: async ({ client, sessionId }) => {
				answers.push(
					await client.request(methods.client.session.requestPermission, {
						sessionId,
						toolCall: { toolCallId: "a", kind: "execute" },
						options: OPTIONS,
					}),
				);
				return { stopReason: "end_turn" };
			},
		});
		const agy = new AgyAcpClient({ stream: fake.stream, policy: { hasBmsBash: true } });
		await agy.initialize();
		await agy.prompt("s-1", "go");
		expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }]);
		agy.close();
	});
});

describe("AgyAcpClient model discovery (R-ET27)", () => {
	test("openSession returns the session and the models session/new advertises", async () => {
		const fake = fakeAgy({
			sessionNew: {
				sessionId: "s-9",
				models: {
					currentModelId: "gemini-neon-low",
					availableModels: [
						{ modelId: "gemini-neon-low", name: "Gemini Neon (Low)" },
						{ modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
					],
				},
			},
		});
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		await expect(agy.openSession("/w")).resolves.toEqual({
			sessionId: "s-9",
			models: [
				{
					modelId: "gemini-neon-low",
					name: "Gemini Neon (Low)",
					family: "Gemini Neon",
					level: "Low",
				},
				{
					modelId: "claude-opus-5-5",
					name: "Claude Opus 5.5",
					family: "Claude Opus 5.5",
					level: null,
				},
			],
		});
		// The existing caller still gets the bare session ID.
		await expect(agy.newSession("/w")).resolves.toBe("s-9");
		agy.close();
	});

	test("a harness that advertises no models gives an empty list", async () => {
		const fake = fakeAgy({});
		const agy = new AgyAcpClient({ stream: fake.stream });
		await agy.initialize();
		await expect(agy.openSession("/w")).resolves.toEqual({ sessionId: "s-1", models: [] });
		agy.close();
	});
});

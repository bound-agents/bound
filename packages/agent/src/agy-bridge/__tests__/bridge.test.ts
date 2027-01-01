/**
 * The Antigravity MCP bridge over real loopback HTTP
 * (2026-12-29-antigravity-external-turns.md R-ET127 to R-ET140).
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { ToolDefinition } from "@bound/llm";
import type { ParsedToolCall } from "@bound/loop";
import type { InlineCallResult } from "../../tool-call-dispatcher";
import { AgyBridge, type BridgeDispatcher, encodeMcpRequestId, filterBridgeTools } from "../bridge";

const TOKEN = "t".repeat(43);
const PV = "2025-06-18";

const def = (name: string): ToolDefinition => ({
	type: "function",
	function: { name, description: `${name} tool`, parameters: { type: "object", properties: {} } },
});

const INIT = (id: number | string = 1) => ({
	jsonrpc: "2.0",
	id,
	method: "initialize",
	params: { protocolVersion: PV, capabilities: {}, clientInfo: { name: "agy", version: "1" } },
});

interface Sent {
	token?: string | null;
	session?: string | null;
	method?: string;
	path?: string;
	/** `null` omits the Accept header. */
	accept?: string | null;
}

/** Whether `p` settles within `ms`. */
const within = (p: Promise<unknown>, ms: number) =>
	Promise.race([p.then(() => "settled"), Bun.sleep(ms).then(() => "hung")]);

let bridges: AgyBridge[] = [];

afterEach(async () => {
	for (const b of bridges) await b.close();
	bridges = [];
});

async function start(opts: Partial<ConstructorParameters<typeof AgyBridge>[0]> = {}) {
	const bridge = new AgyBridge({ token: TOKEN, ...opts });
	bridges.push(bridge);
	const listener = await bridge.listen();
	return { bridge, listener, base: `http://127.0.0.1:${listener.port}` };
}

function send(base: string, body: unknown, sent: Sent = {}): Promise<Response> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"mcp-protocol-version": PV,
	};
	const accept = sent.accept === undefined ? "application/json, text/event-stream" : sent.accept;
	if (accept !== null) headers.accept = accept;
	const token = sent.token === undefined ? TOKEN : sent.token;
	if (token !== null) headers.authorization = `Bearer ${token}`;
	if (sent.session) headers["mcp-session-id"] = sent.session;
	return fetch(`${base}${sent.path ?? "/mcp"}`, {
		method: sent.method ?? "POST",
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

/** The first SSE `data:` message matching `match`, reading at most `timeoutMs`. */
async function readSse(
	res: Response,
	match: (m: Record<string, unknown>) => boolean,
	timeoutMs = 3_000,
	raw?: { text: string },
): Promise<Record<string, unknown>> {
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			const chunk = await Promise.race([
				reader.read(),
				Bun.sleep(deadline - Date.now()).then(() => null),
			]);
			if (!chunk || chunk.done) break;
			const text = decoder.decode(chunk.value, { stream: true });
			if (raw) raw.text += text;
			buffer += text;
			let cut = buffer.indexOf("\n\n");
			while (cut >= 0) {
				const event = buffer.slice(0, cut);
				buffer = buffer.slice(cut + 2);
				const data = event
					.split("\n")
					.filter((l) => l.startsWith("data:"))
					.map((l) => l.slice(5).trim())
					.join("");
				if (data) {
					const message = JSON.parse(data) as Record<string, unknown>;
					if (match(message)) return message;
				}
				cut = buffer.indexOf("\n\n");
			}
		}
	} finally {
		reader.releaseLock();
	}
	throw new Error("no matching SSE message");
}

async function reply(res: Response, id: unknown): Promise<Record<string, unknown>> {
	expect(res.status).toBe(200);
	return readSse(res, (m) => m.id === id);
}

async function claim(base: string): Promise<string> {
	const res = await send(base, INIT());
	expect(res.status).toBe(200);
	const session = res.headers.get("mcp-session-id");
	expect(session).toBeTruthy();
	await reply(res, 1);
	const ack = await send(
		base,
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ session },
	);
	expect(ack.status).toBe(202);
	return session as string;
}

const call = (id: number | string, name: string, args: Record<string, unknown> = {}) => ({
	jsonrpc: "2.0",
	id,
	method: "tools/call",
	params: { name, arguments: args },
});

type Impl = (tc: ParsedToolCall, opts: { signal?: AbortSignal }) => Promise<InlineCallResult>;

function fake(impl?: Impl) {
	const calls: Array<{
		tc: ParsedToolCall;
		opts: { modelId: string; signal?: AbortSignal; scope: string };
	}> = [];
	const dispatcher: BridgeDispatcher = {
		runInline: (tc, opts) => {
			calls.push({ tc, opts });
			return impl
				? impl(tc, opts)
				: Promise.resolve({ content: `ran ${tc.name}`, exitCode: 0, stored: true });
		},
	};
	return { calls, dispatcher };
}

const TOOLS = [
	"bms_bash",
	"bms_read",
	"bms_write",
	"bms_edit",
	"bms_search",
	"bms_read_structure",
	"bms_find_symbol",
	"bms_ast_query",
	"memory",
].map(def);

describe("filterBridgeTools (R-ET127)", () => {
	it("drops the bms_* file tools that the built-in tools replace when the loop has bms_bash", () => {
		expect(filterBridgeTools(TOOLS).map((t) => t.function.name)).toEqual([
			"bms_bash",
			"bms_read_structure",
			"bms_find_symbol",
			"bms_ast_query",
			"memory",
		]);
	});

	it("keeps every tool when the loop has no bms_bash", () => {
		const without = TOOLS.filter((t) => t.function.name !== "bms_bash");
		expect(filterBridgeTools(without)).toEqual(without);
	});
});

describe("encodeMcpRequestId (R-ET129)", () => {
	it("keeps string and numeric IDs apart and is stable", () => {
		expect(encodeMcpRequestId(1, "s")).not.toBe(encodeMcpRequestId("1", "s"));
		expect(encodeMcpRequestId("a:b/c", "s")).toBe(encodeMcpRequestId("a:b/c", "s"));
		expect(encodeMcpRequestId("n:1", "s")).not.toBe(encodeMcpRequestId(1, "s"));
	});

	it("tells two harness sessions' request 1 apart and repeats it within one session", () => {
		expect(encodeMcpRequestId(1, "session-a")).not.toBe(encodeMcpRequestId(1, "session-b"));
		expect(encodeMcpRequestId(1, "session-a")).toBe(encodeMcpRequestId(1, "session-a"));
		expect(encodeMcpRequestId("x", "session-a")).not.toBe(encodeMcpRequestId("x", "session-b"));
	});

	it("bounds a very long string ID without collisions", () => {
		const a = "x".repeat(10_000);
		const b = `${"x".repeat(9_999)}y`;
		const encoded = encodeMcpRequestId(a, "s");
		expect(encoded.length).toBeLessThanOrEqual(40);
		expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(encoded).toBe(encodeMcpRequestId(a, "s"));
		expect(encoded).not.toBe(encodeMcpRequestId(b, "s"));
		expect(encoded).not.toBe(encodeMcpRequestId(a, "t"));
		for (const short of ["x".repeat(24), "x".repeat(25)]) {
			expect(encodeMcpRequestId(short, "s").length).toBeLessThanOrEqual(40);
			expect(encodeMcpRequestId(short, "s")).not.toBe(encoded);
		}
	});
});

describe("AgyBridge options", () => {
	it("sends keep-alive every 5 s by default and refuses more than 10 s (R-ET132)", () => {
		expect(new AgyBridge({ token: TOKEN }).keepAliveMs).toBe(5_000);
		expect(new AgyBridge({ token: TOKEN, keepAliveMs: 10_000 }).keepAliveMs).toBe(10_000);
		expect(() => new AgyBridge({ token: TOKEN, keepAliveMs: 10_001 })).toThrow();
		expect(() => new AgyBridge({ token: TOKEN, keepAliveMs: 0 })).toThrow();
	});

	it("backstops a cancelled call 5 s after runInline's own 10 s settle limit (R-ET133)", () => {
		expect(new AgyBridge({ token: TOKEN }).cancelSettleMs).toBe(15_000);
		expect(new AgyBridge({ token: TOKEN, cancelSettleMs: 60 }).cancelSettleMs).toBe(60);
	});

	it("refuses an empty token", () => {
		expect(() => new AgyBridge({ token: "" })).toThrow();
	});
});

describe("AgyBridge requests (R-ET134 to R-ET137)", () => {
	it("serves only /mcp", async () => {
		const { base } = await start();
		expect((await send(base, INIT(), { path: "/other" })).status).toBe(404);
		expect((await send(base, INIT(), { path: "/mcp/x" })).status).toBe(404);
	});

	it("refuses a missing or wrong token with 401, before and after the claim", async () => {
		const { base } = await start();
		expect((await send(base, INIT(), { token: null })).status).toBe(401);
		expect((await send(base, INIT(), { token: "x".repeat(43) })).status).toBe(401);
		expect((await send(base, INIT(), { token: "short" })).status).toBe(401);
		const session = await claim(base);
		const res = await send(
			base,
			{ jsonrpc: "2.0", id: 2, method: "ping" },
			{ session, token: "nope" },
		);
		expect(res.status).toBe(401);
	});

	it("lets one session claim the token and refuses a second initialize with 409 (R-ET136, R-ET139)", async () => {
		const attempts: Array<{ promptSent: boolean }> = [];
		const { base, bridge } = await start({ onSecondClaimAttempt: (a) => attempts.push(a) });
		await claim(base);
		expect((await send(base, INIT(2))).status).toBe(409);
		expect(attempts).toEqual([{ promptSent: false }]);
		bridge.openPrompt({ dispatcher: fake().dispatcher, modelId: "m", tools: TOOLS });
		expect((await send(base, INIT(3))).status).toBe(409);
		expect(attempts).toEqual([{ promptSent: false }, { promptSent: true }]);
	});

	it("refuses an initialize that races one in progress", async () => {
		const attempts: unknown[] = [];
		const { base } = await start({ onSecondClaimAttempt: (a) => attempts.push(a) });
		const [a, b] = await Promise.all([send(base, INIT(1)), send(base, INIT(2))]);
		expect([a.status, b.status].sort()).toEqual([200, 409]);
		expect(attempts).toHaveLength(1);
	});

	it("leaves the token unclaimed after a failed initialize", async () => {
		const attempts: unknown[] = [];
		const { base, bridge } = await start({ onSecondClaimAttempt: (a) => attempts.push(a) });
		expect((await send(base, INIT(1), { accept: null })).status).toBe(406);
		expect(bridge.isSessionServable()).toBe(false);
		await claim(base);
		expect(bridge.isSessionServable()).toBe(true);
		expect(attempts).toHaveLength(0);
	});

	it("requires the claimed session ID on every other request: 400 missing, 404 wrong", async () => {
		const { base } = await start();
		const ping = { jsonrpc: "2.0", id: 5, method: "ping" };
		expect((await send(base, ping, { session: "anything" })).status).toBe(404);
		const session = await claim(base);
		expect((await send(base, ping)).status).toBe(400);
		expect((await send(base, ping, { session: `${session}x` })).status).toBe(404);
		expect((await send(base, undefined, { method: "GET", session: "other" })).status).toBe(404);
		await reply(await send(base, ping, { session }), 5);
	});

	it("keeps the claimed session across a listener restart (R-ET137)", async () => {
		const { base, bridge, listener } = await start();
		const session = await claim(base);
		const { dispatcher } = fake();
		bridge.openPrompt({ dispatcher, modelId: "m", tools: TOOLS });
		listener.stop();
		await expect(
			send(base, { jsonrpc: "2.0", id: 9, method: "ping" }, { session }),
		).rejects.toThrow();
		const again = await bridge.listen();
		const base2 = `http://127.0.0.1:${again.port}`;
		const msg = await reply(await send(base2, call(10, "memory"), { session }), 10);
		expect(msg.result).toMatchObject({ content: [{ type: "text", text: "ran memory" }] });
		expect(bridge.isSessionServable()).toBe(true);
		expect((await send(base2, INIT(11))).status).toBe(409);
	});

	it("reports a session ended by DELETE as lost and serves it no more (R-ET138)", async () => {
		let lost = 0;
		const { base, bridge } = await start({ onSessionLost: () => lost++ });
		const session = await claim(base);
		expect(bridge.isSessionServable()).toBe(true);
		const del = await send(base, undefined, { method: "DELETE", session });
		expect(del.status).toBe(200);
		expect(lost).toBe(1);
		expect(bridge.isSessionServable()).toBe(false);
		expect((await send(base, { jsonrpc: "2.0", id: 2, method: "ping" }, { session })).status).toBe(
			404,
		);
		expect((await send(base, INIT(3))).status).toBe(409);
	});
});

describe("AgyBridge prompts and tools (R-ET127 to R-ET133, R-ET140)", () => {
	const list = async (base: string, session: string, id: number) => {
		const msg = await reply(
			await send(base, { jsonrpc: "2.0", id, method: "tools/list" }, { session }),
			id,
		);
		return ((msg.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
	};

	it("lists no tools before a prompt, the turn's filtered tools during it, none after", async () => {
		const { base, bridge } = await start();
		const session = await claim(base);
		expect(await list(base, session, 2)).toEqual([]);
		const prompt = bridge.openPrompt({ dispatcher: fake().dispatcher, modelId: "m", tools: TOOLS });
		expect(await list(base, session, 3)).toEqual([
			"bms_bash",
			"bms_read_structure",
			"bms_find_symbol",
			"bms_ast_query",
			"memory",
		]);
		await prompt.close();
		expect(await list(base, session, 4)).toEqual([]);
	});

	it("tells the harness that the tool list changed when a prompt opens", async () => {
		const { base, bridge } = await start();
		const session = await claim(base);
		const stream = await send(base, undefined, { method: "GET", session });
		expect(stream.status).toBe(200);
		const seen = readSse(stream, (m) => m.method === "notifications/tools/list_changed");
		await Bun.sleep(20);
		bridge.openPrompt({ dispatcher: fake().dispatcher, modelId: "m", tools: TOOLS });
		expect((await seen).method).toBe("notifications/tools/list_changed");
	});

	it("refuses a call without an open prompt or for a tool the turn does not offer", async () => {
		const { base, bridge } = await start();
		const session = await claim(base);
		const f = fake();
		const before = await reply(await send(base, call(2, "memory"), { session }), 2);
		expect(JSON.stringify(before.error)).toContain("No prompt is open");
		const prompt = bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const replaced = await reply(await send(base, call(3, "bms_read"), { session }), 3);
		expect(JSON.stringify(replaced.error)).toContain("not offered in this turn");
		const unknown = await reply(await send(base, call(4, "nope"), { session }), 4);
		expect(unknown.error).toBeDefined();
		await prompt.close();
		const after = await reply(await send(base, call(5, "memory"), { session }), 5);
		expect(JSON.stringify(after.error)).toContain("No prompt is open");
		expect(f.calls).toHaveLength(0);
	});

	it("runs a call through runInline scoped to the claimed session with the encoded request ID", async () => {
		const order: string[] = [];
		const { base, bridge } = await start({
			beforeToolCall: (c) => {
				order.push(`before ${c.name}`);
			},
			afterToolCall: (c, r) => {
				order.push(`after ${c.name} ${r.exitCode}`);
			},
		});
		const session = await claim(base);
		const f = fake(async (tc) => {
			order.push(`run ${tc.name}`);
			return { content: "boom", exitCode: 2, stored: true };
		});
		bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "agy-model", tools: TOOLS });
		const msg = await reply(
			await send(base, call("req-1", "bms_bash", { command: "ls" }), { session }),
			"req-1",
		);
		expect(msg.result).toEqual({ content: [{ type: "text", text: "boom" }], isError: true });
		expect(f.calls).toHaveLength(1);
		const [{ tc, opts }] = f.calls as [(typeof f.calls)[0]];
		expect(tc).toEqual({
			id: encodeMcpRequestId("req-1", session),
			name: "bms_bash",
			input: { command: "ls" },
			argsJson: JSON.stringify({ command: "ls" }),
		});
		expect(opts.modelId).toBe("agy-model");
		expect(opts.scope).toBe(session);
		expect(opts.signal).toBeInstanceOf(AbortSignal);
		expect(order).toEqual(["before bms_bash", "run bms_bash", "after bms_bash 2"]);
	});

	it("does not run a call whose workspace sync before it failed", async () => {
		const { base, bridge } = await start({
			beforeToolCall: () => {
				throw new Error("sync failed");
			},
		});
		const session = await claim(base);
		const f = fake();
		bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const msg = await reply(await send(base, call(2, "memory"), { session }), 2);
		expect(msg.result).toMatchObject({ isError: true });
		expect(f.calls).toHaveLength(0);
	});

	it("closes the prompt in time when the workspace sync before a call never finishes", async () => {
		let entered = false;
		const { base, bridge } = await start({
			cancelSettleMs: 60,
			beforeToolCall: () => {
				entered = true;
				return new Promise(() => {});
			},
		});
		const session = await claim(base);
		const f = fake();
		const prompt = bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const answered = reply(await send(base, call(2, "memory"), { session }), 2).catch(() => null);
		while (!entered) await Bun.sleep(5);
		const t0 = Date.now();
		expect(await within(prompt.close(), 2_000)).toBe("settled");
		expect(Date.now() - t0).toBeLessThan(1_000);
		const msg = await answered;
		expect(JSON.stringify(msg)).toContain("was not run");
		expect(f.calls).toHaveLength(0);
	});

	it("closes the prompt in time when the workspace sync after a call never finishes", async () => {
		let entered = false;
		const { base, bridge } = await start({
			cancelSettleMs: 60,
			afterToolCall: () => {
				entered = true;
				return new Promise(() => {});
			},
		});
		const session = await claim(base);
		const f = fake();
		const prompt = bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const answered = reply(await send(base, call(2, "memory"), { session }), 2).catch(() => null);
		while (!entered) await Bun.sleep(5);
		const t0 = Date.now();
		expect(await within(prompt.close(), 2_000)).toBe("settled");
		expect(Date.now() - t0).toBeLessThan(1_000);
		const msg = await answered;
		expect(msg?.result).toMatchObject({ content: [{ type: "text", text: "ran memory" }] });
		expect(f.calls).toHaveLength(1);
	});

	it("cancels a running call when the prompt closes and waits for it to settle (R-ET133)", async () => {
		const { base, bridge } = await start();
		const session = await claim(base);
		let signal: AbortSignal | undefined;
		const f = fake(
			(_tc, opts) =>
				new Promise((resolve) => {
					signal = opts.signal;
					opts.signal?.addEventListener("abort", () =>
						setTimeout(
							() =>
								resolve({
									content: "stopped",
									exitCode: 130,
									stored: true,
									cancellation: "confirmed",
								}),
							30,
						),
					);
				}),
		);
		const prompt = bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const res = await send(base, call(2, "bms_bash", { command: "sleep 99" }), { session });
		const answered = reply(res, 2);
		while (!signal) await Bun.sleep(5);
		expect(signal.aborted).toBe(false);
		expect(prompt.signal.aborted).toBe(false);
		const t0 = Date.now();
		await prompt.close();
		expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
		expect(signal.aborted).toBe(true);
		expect((await answered).result).toMatchObject({
			content: [{ text: "stopped" }],
			isError: true,
		});
	});

	it("answers outcome unknown and ends the turn when a cancelled call does not settle in time", async () => {
		const { base, bridge } = await start({ cancelSettleMs: 60 });
		const session = await claim(base);
		const f = fake(() => new Promise(() => {}));
		const prompt = bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const answered = reply(await send(base, call(2, "memory"), { session }), 2).catch(() => null);
		while (f.calls.length === 0) await Bun.sleep(5);
		const t0 = Date.now();
		await prompt.close();
		const took = Date.now() - t0;
		expect(took).toBeGreaterThanOrEqual(50);
		expect(took).toBeLessThan(1_000);
		const msg = await answered;
		expect(JSON.stringify(msg)).toContain("outcome unknown");
	});

	it("passes a request cancel from the harness to the call's signal", async () => {
		const { base, bridge } = await start();
		const session = await claim(base);
		let aborted!: () => void;
		const sawAbort = new Promise<void>((r) => {
			aborted = r;
		});
		const f = fake(
			(_tc, opts) =>
				new Promise((resolve) => {
					opts.signal?.addEventListener("abort", () => {
						aborted();
						resolve({ content: "x", exitCode: 1, stored: true, cancellation: "confirmed" });
					});
				}),
		);
		bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const res = await send(base, call(7, "bms_bash"), { session });
		expect(res.status).toBe(200);
		while (f.calls.length === 0) await Bun.sleep(5);
		const cancel = await send(
			base,
			{
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: 7, reason: "user" },
			},
			{ session },
		);
		expect(cancel.status).toBe(202);
		await sawAbort;
		void res.body?.cancel();
	});

	it("sends keep-alive frames on an open call (R-ET132)", async () => {
		const { base, bridge } = await start({ keepAliveMs: 40, cancelSettleMs: 20 });
		const session = await claim(base);
		const f = fake(() => new Promise(() => {}));
		bridge.openPrompt({ dispatcher: f.dispatcher, modelId: "m", tools: TOOLS });
		const res = await send(base, call(2, "bms_bash"), { session });
		const raw = { text: "" };
		await readSse(res, () => false, 300, raw).catch(() => undefined);
		expect(raw.text.match(/: keepalive/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
	});

	it("allows one open prompt at a time", async () => {
		const { bridge } = await start();
		bridge.openPrompt({ dispatcher: fake().dispatcher, modelId: "m", tools: TOOLS });
		expect(() =>
			bridge.openPrompt({ dispatcher: fake().dispatcher, modelId: "m", tools: TOOLS }),
		).toThrow();
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { BoundApiError, BoundClient, BoundNotRunningError } from "../client.js";
import type { ToolCallRequest, ToolDefinition } from "../types.js";

/**
 * Behavioral coverage for {@link BoundClient} driven against a real
 * `Bun.serve` fake server bound to port 0 on 127.0.0.1 (an OS-assigned ephemeral
 * port, per CONTRIBUTING). The hostname matters: see `startFakeServer`.
 *
 * The server records every HTTP request it sees (method, path, headers, parsed
 * body) and every raw WebSocket frame, and lets each test script the response
 * for a given route. This exercises the actual `fetch`/`WebSocket` code paths
 * in the client — request shape, response parsing, error mapping, the WS
 * connect/reconnect/heartbeat machinery, subscription resend, session
 * configure, event emission and the client-tool round-trip — rather than a
 * stubbed `global.fetch`.
 */

interface RecordedRequest {
	method: string;
	path: string;
	query: URLSearchParams;
	headers: Headers;
	body: unknown;
}

type RouteHandler = (req: RecordedRequest, raw: Request) => Response | Promise<Response>;

interface FakeServer {
	server: Server;
	baseUrl: string;
	requests: RecordedRequest[];
	/** Raw JSON-parsed frames received over any WS connection. */
	wsFrames: Record<string, unknown>[];
	/** Sockets currently open, so a test can push server→client frames. */
	sockets: Set<ServerWebSocket<unknown>>;
	/** Register a handler for `METHOD /path` (exact path match, no query). */
	route(key: string, handler: RouteHandler): void;
	/** Send a raw string to every open socket. */
	broadcast(data: string): void;
	stop(): Promise<void>;
}

function startFakeServer(): FakeServer {
	const requests: RecordedRequest[] = [];
	const wsFrames: Record<string, unknown>[] = [];
	const sockets = new Set<ServerWebSocket<unknown>>();
	const routes = new Map<string, RouteHandler>();
	// Scripted behavior for the next WS connection's open handler.
	let onSocketOpen: ((ws: ServerWebSocket<unknown>) => void) | null = null;

	const server = Bun.serve({
		port: 0,
		// On macOS a wildcard bind can be given a port another process already holds on
		// 127.0.0.1, and the client would then reach that process instead (#996).
		hostname: "127.0.0.1",
		async fetch(req, srv) {
			const url = new URL(req.url);
			// WS upgrade on /ws
			if (url.pathname === "/ws") {
				if (srv.upgrade(req)) return undefined as unknown as Response;
				return new Response("expected websocket", { status: 426 });
			}
			let body: unknown;
			const contentType = req.headers.get("Content-Type") ?? "";
			if (contentType.includes("application/json")) {
				body = await req.json().catch(() => undefined);
			} else if (req.method !== "GET" && req.method !== "HEAD") {
				body = await req.text().catch(() => undefined);
			}
			const recorded: RecordedRequest = {
				method: req.method,
				path: url.pathname,
				query: url.searchParams,
				headers: req.headers,
				body,
			};
			requests.push(recorded);
			const handler = routes.get(`${req.method} ${url.pathname}`);
			if (handler) return handler(recorded, req);
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(ws) {
				sockets.add(ws);
				onSocketOpen?.(ws);
			},
			message(_ws, message) {
				try {
					wsFrames.push(JSON.parse(String(message)) as Record<string, unknown>);
				} catch {
					/* ignore non-JSON frames */
				}
			},
			close(ws) {
				sockets.delete(ws);
			},
		},
	});

	const baseUrl = `http://127.0.0.1:${server.port}`;

	return {
		server,
		baseUrl,
		requests,
		wsFrames,
		sockets,
		route(key, handler) {
			routes.set(key, handler);
		},
		broadcast(data) {
			for (const ws of sockets) ws.send(data);
		},
		set onOpen(fn: (ws: ServerWebSocket<unknown>) => void) {
			onSocketOpen = fn;
		},
		async stop() {
			await server.stop(true);
		},
	} as FakeServer & { onOpen: (ws: ServerWebSocket<unknown>) => void };
}

function json(body: unknown, init?: ResponseInit): Response {
	return new Response(JSON.stringify(body), {
		headers: { "Content-Type": "application/json" },
		...init,
	});
}

/** Wait until `predicate` is true or `timeoutMs` elapses. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}

const FROZEN = '<git-context head="x">frozen-bytes</git-context>';

/** Every `session:configure` frame the fake daemon has received, in order. */
function configureFrames(): Record<string, unknown>[] {
	return fake.wsFrames.filter((f) => f.type === "session:configure");
}

/**
 * Script the fake daemon's capability advertisement for every subsequent
 * socket open: a list sends a `session:capabilities` frame, null sends none
 * (an older daemon build).
 */
function advertiseCapabilities(capabilities: string[] | null): void {
	(fake as unknown as { onOpen: (ws: ServerWebSocket<unknown>) => void }).onOpen = (ws) => {
		if (capabilities !== null) {
			ws.send(JSON.stringify({ type: "session:capabilities", capabilities }));
		}
	};
}

let fake: FakeServer;
let client: BoundClient;

beforeEach(() => {
	fake = startFakeServer();
	client = new BoundClient(fake.baseUrl);
});

afterEach(async () => {
	client.disconnect();
	await fake.stop();
});

describe("BoundClient HTTP — threads", () => {
	it("listThreads returns the server's thread array and omits query params by default", async () => {
		fake.route("GET /api/threads", () => json([{ id: "t-1" }, { id: "t-2" }]));
		const threads = await client.listThreads();
		expect(threads).toEqual([{ id: "t-1" }, { id: "t-2" }] as never);
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("GET");
		expect(req?.query.toString()).toBe("");
	});

	it("listThreads forwards includeEmpty, limit and the before cursor", async () => {
		fake.route("GET /api/threads", () => json([]));
		await client.listThreads({
			includeEmpty: true,
			limit: 50,
			before: { last_message_at: "2026-01-01T00:00:00Z", id: "t-9" },
		});
		const req = fake.requests.at(-1);
		expect(req?.query.get("include_empty")).toBe("true");
		expect(req?.query.get("limit")).toBe("50");
		expect(req?.query.get("before_ts")).toBe("2026-01-01T00:00:00Z");
		expect(req?.query.get("before_id")).toBe("t-9");
	});

	it("listThreadsPage reads X-Total-Count from the response header", async () => {
		fake.route("GET /api/threads", () =>
			json([{ id: "t-1" }], { headers: { "X-Total-Count": "42" } }),
		);
		const page = await client.listThreadsPage();
		expect(page.total).toBe(42);
		expect(page.threads).toEqual([{ id: "t-1" }] as never);
	});

	it("listThreadsPage falls back to page length when the header is absent", async () => {
		fake.route("GET /api/threads", () => json([{ id: "t-1" }, { id: "t-2" }]));
		const page = await client.listThreadsPage();
		expect(page.total).toBe(2);
	});

	it("listThreadsPage falls back to page length when the header is non-numeric", async () => {
		fake.route("GET /api/threads", () =>
			json([{ id: "t-1" }], { headers: { "X-Total-Count": "not-a-number" } }),
		);
		const page = await client.listThreadsPage();
		expect(page.total).toBe(1);
	});

	it("createThread POSTs an empty body by default (interface defaults server-side)", async () => {
		fake.route("POST /api/threads", () => json({ id: "new" }));
		const thread = await client.createThread();
		expect((thread as { id: string }).id).toBe("new");
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("POST");
		expect(req?.body).toEqual({});
		expect(req?.headers.get("Content-Type")).toBe("application/json");
	});

	it("createThread passes a non-empty interface tag through", async () => {
		fake.route("POST /api/threads", () => json({ id: "new" }));
		await client.createThread({ interface: "boundless" });
		expect(fake.requests.at(-1)?.body).toEqual({ interface: "boundless" });
	});

	it("renameThread PATCHes the title and returns the updated thread", async () => {
		fake.route("PATCH /api/threads/t-1", () => json({ id: "t-1", title: "Renamed" }));
		const updated = await client.renameThread("t-1", "Renamed");
		expect((updated as { title: string }).title).toBe("Renamed");
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PATCH");
		expect(req?.path).toBe("/api/threads/t-1");
		expect(req?.body).toEqual({ title: "Renamed" });
	});

	it("getThread GETs the thread detail", async () => {
		fake.route("GET /api/threads/t-1", () => json({ id: "t-1" }));
		const detail = await client.getThread("t-1");
		expect((detail as { id: string }).id).toBe("t-1");
	});

	it("getThreadStatus validates the response against the schema", async () => {
		fake.route("GET /api/threads/t-1/status", () =>
			json({ active: true, state: "LLM_CALL", detail: null, tokens: 500, model: "opus" }),
		);
		const status = await client.getThreadStatus("t-1");
		expect(status).toEqual({
			active: true,
			state: "LLM_CALL",
			detail: null,
			tokens: 500,
			model: "opus",
		});
	});

	it("getThreadStatus rejects a response that violates the schema", async () => {
		fake.route("GET /api/threads/t-1/status", () => json({ active: "yes", tokens: "lots" }));
		await expect(client.getThreadStatus("t-1")).rejects.toThrow();
	});

	it("getContextDebug GETs the context-debug turns", async () => {
		fake.route("GET /api/threads/t-1/context-debug", () => json([{ turn: 1 }]));
		const turns = await client.getContextDebug("t-1");
		expect(turns).toEqual([{ turn: 1 }] as never);
	});

	it("getThreadCost unwraps the cost_usd field", async () => {
		fake.route("GET /api/threads/t-1/cost", () => json({ cost_usd: 1.23 }));
		expect(await client.getThreadCost("t-1")).toBe(1.23);
	});

	it("getMetricsTotals sends an ISO from/to range and unwraps tokens.totals", async () => {
		fake.route("GET /api/metrics", () => json({ tokens: { totals: { input: 10, output: 5 } } }));
		const from = new Date("2026-01-01T00:00:00Z");
		const to = new Date("2026-01-02T00:00:00Z");
		const totals = await client.getMetricsTotals(from, to);
		expect(totals).toEqual({ input: 10, output: 5 } as never);
		const req = fake.requests.at(-1);
		expect(req?.query.get("from")).toBe(from.toISOString());
		expect(req?.query.get("to")).toBe(to.toISOString());
	});
});

describe("BoundClient HTTP — messages", () => {
	it("listMessages GETs messages without a limit by default", async () => {
		fake.route("GET /api/threads/t-1/messages", () => json([{ id: "m-1" }]));
		const msgs = await client.listMessages("t-1");
		expect(msgs).toEqual([{ id: "m-1" }] as never);
		expect(fake.requests.at(-1)?.query.toString()).toBe("");
	});

	it("listMessages forwards the limit query param", async () => {
		fake.route("GET /api/threads/t-1/messages", () => json([]));
		await client.listMessages("t-1", { limit: 25 });
		expect(fake.requests.at(-1)?.query.get("limit")).toBe("25");
	});

	it("redactMessage POSTs to the redact route", async () => {
		fake.route("POST /api/threads/t-1/messages/m-1/redact", () => json({ redacted: true }));
		const result = await client.redactMessage("t-1", "m-1");
		expect((result as { redacted: boolean }).redacted).toBe(true);
		expect(fake.requests.at(-1)?.method).toBe("POST");
	});

	it("redactThread POSTs to the thread redact route", async () => {
		fake.route("POST /api/threads/t-1/redact", () => json({ redacted: 3 }));
		const result = await client.redactThread("t-1");
		expect((result as { redacted: number }).redacted).toBe(3);
	});
});

describe("BoundClient HTTP — files", () => {
	it("listFiles GETs /api/files", async () => {
		fake.route("GET /api/files", () => json([{ path: "a.txt" }]));
		expect(await client.listFiles()).toEqual([{ path: "a.txt" }] as never);
	});

	it("getFile GETs the path-scoped file", async () => {
		fake.route("GET /api/files/notes.md", () => json({ path: "notes.md", content: "hi" }));
		const file = await client.getFile("notes.md");
		expect((file as { content: string }).content).toBe("hi");
	});

	it.each([
		["100%.txt", "100%25.txt"],
		["/nested/50%off.md", "/nested/50%25off.md"],
		["dir %41/雪 #?.txt", "dir%20%2541/%E9%9B%AA%20%23%3F.txt"],
	])("getFile encodes each segment of %s", async (path, encoded) => {
		fake.route(`GET /api/files/${encoded}`, () => json({ path }));
		expect(await client.getFile(path)).toMatchObject({ path });
	});

	it("encodes an id as one path segment", async () => {
		const id = "a/%41 #?雪";
		fake.route("GET /api/tasks/a%2F%2541%20%23%3F%E9%9B%AA", () => json({ id }));
		expect(await client.getTask(id)).toMatchObject({ id });
	});

	it("downloadFile returns the raw Response for a 200", async () => {
		fake.route("GET /api/files/download", () => new Response("raw-bytes", { status: 200 }));
		const res = await client.downloadFile("some/path.bin");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("raw-bytes");
		expect(fake.requests.at(-1)?.query.get("path")).toBe("some/path.bin");
	});

	it("downloadFile maps a non-ok response to BoundApiError with the server's message", async () => {
		fake.route("GET /api/files/download", () => json({ error: "no such file" }, { status: 404 }));
		await expect(client.downloadFile("missing")).rejects.toMatchObject({
			name: "BoundApiError",
			status: 404,
			message: "no such file",
		});
	});

	it("downloadFile falls back to HTTP <status> when the error body is not JSON", async () => {
		fake.route("GET /api/files/download", () => new Response("boom", { status: 500 }));
		await expect(client.downloadFile("x")).rejects.toMatchObject({
			name: "BoundApiError",
			status: 500,
			message: "HTTP 500",
		});
	});

	it("uploadFile POSTs multipart form data and returns the created file", async () => {
		fake.route("POST /api/files/upload", () => json({ path: "up.txt" }));
		const file = await client.uploadFile(new Blob(["data"]), "up.txt");
		expect((file as { path: string }).path).toBe("up.txt");
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("POST");
		expect(req?.headers.get("Content-Type")).toContain("multipart/form-data");
	});
});

describe("BoundClient HTTP — tasks", () => {
	it("listTasks GETs tasks and forwards a status filter", async () => {
		fake.route("GET /api/tasks", () => json([{ id: "task-1" }]));
		await client.listTasks({ status: "pending" });
		expect(fake.requests.at(-1)?.query.get("status")).toBe("pending");
	});

	it("listTasks omits the query string with no options", async () => {
		fake.route("GET /api/tasks", () => json([]));
		await client.listTasks();
		expect(fake.requests.at(-1)?.query.toString()).toBe("");
	});

	it("getTask GETs a single task", async () => {
		fake.route("GET /api/tasks/task-1", () => json({ id: "task-1" }));
		expect((await client.getTask("task-1")).id).toBe("task-1" as never);
	});

	it("cancelTask POSTs to the cancel route", async () => {
		fake.route("POST /api/tasks/task-1/cancel", () => json({ id: "task-1", status: "cancelled" }));
		const task = await client.cancelTask("task-1");
		expect((task as { status: string }).status).toBe("cancelled");
		expect(fake.requests.at(-1)?.method).toBe("POST");
	});

	it("updateTask PATCHes the task with the updates body", async () => {
		fake.route("PATCH /api/tasks/task-1", () => json({ id: "task-1" }));
		await client.updateTask("task-1", { no_history: true, model_hint: "opus", alert_threshold: 3 });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PATCH");
		expect(req?.body).toEqual({ no_history: true, model_hint: "opus", alert_threshold: 3 });
	});
});

describe("BoundClient HTTP — advisories", () => {
	it("listAdvisories forwards a status filter", async () => {
		fake.route("GET /api/advisories", () => json([{ id: "adv-1" }]));
		await client.listAdvisories({ status: "proposed" });
		expect(fake.requests.at(-1)?.query.get("status")).toBe("proposed");
	});

	it("countAdvisories GETs the count route", async () => {
		fake.route("GET /api/advisories/count", () => json({ red: 2, yellow: 1 }));
		expect(await client.countAdvisories()).toEqual({ red: 2, yellow: 1 });
	});

	it("approve/dismiss/defer/apply each POST the note to the matching route", async () => {
		const actions: Array<
			["approveAdvisory" | "dismissAdvisory" | "deferAdvisory" | "applyAdvisory", string]
		> = [
			["approveAdvisory", "approve"],
			["dismissAdvisory", "dismiss"],
			["deferAdvisory", "defer"],
			["applyAdvisory", "apply"],
		];
		for (const [, verb] of actions) {
			fake.route(`POST /api/advisories/adv-1/${verb}`, () => json({ id: "adv-1" }));
		}
		for (const [method, verb] of actions) {
			await client[method]("adv-1", `${verb} note`);
			const req = fake.requests.at(-1);
			expect(req?.path).toBe(`/api/advisories/adv-1/${verb}`);
			expect(req?.method).toBe("POST");
			expect(req?.body).toEqual({ note: `${verb} note` });
		}
	});
});

describe("BoundClient HTTP — webhooks, rss, connectors", () => {
	it("deleteWebhook DELETEs and resolves void", async () => {
		fake.route("DELETE /api/webhooks/wh-1", () => new Response(null, { status: 204 }));
		await expect(client.deleteWebhook("wh-1")).resolves.toBeUndefined();
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
	});

	it("getWebhookUnauthenticatedSwitch GETs the switch", async () => {
		fake.route("GET /api/webhooks/unauthenticated-switch", () =>
			json({ allow_unauthenticated: false }),
		);
		expect(await client.getWebhookUnauthenticatedSwitch()).toEqual({
			allow_unauthenticated: false,
		} as never);
	});

	it("setWebhookUnauthenticatedSwitch PUTs the allow flag", async () => {
		fake.route("PUT /api/webhooks/unauthenticated-switch", () =>
			json({ allow_unauthenticated: true }),
		);
		await client.setWebhookUnauthenticatedSwitch(true);
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PUT");
		expect(req?.body).toEqual({ allow_unauthenticated: true });
	});

	it("createRssFeed POSTs options; updateRssFeed PATCHes; deleteRssFeed DELETEs", async () => {
		fake.route("POST /api/rss-feeds", () => json({ id: "feed-1" }));
		fake.route("PATCH /api/rss-feeds/feed-1", () => json({ id: "feed-1" }));
		fake.route("DELETE /api/rss-feeds/feed-1", () => new Response(null, { status: 204 }));
		await client.createRssFeed({ name: "f", url: "https://e.com/rss" } as never);
		expect(fake.requests.at(-1)?.method).toBe("POST");
		await client.updateRssFeed("feed-1", { url: "https://e.com/rss2" } as never);
		expect(fake.requests.at(-1)?.method).toBe("PATCH");
		await client.deleteRssFeed("feed-1");
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
	});

	it("getRssFeed and listRssFeeds GET the matching routes", async () => {
		fake.route("GET /api/rss-feeds", () => json([{ id: "feed-1" }]));
		fake.route("GET /api/rss-feeds/feed-1", () => json({ id: "feed-1" }));
		expect(await client.listRssFeeds()).toEqual([{ id: "feed-1" }] as never);
		expect((await client.getRssFeed("feed-1")).id).toBe("feed-1" as never);
	});

	it("listConnectorBindings GETs; detach DELETEs; update PATCHes", async () => {
		fake.route("GET /api/connectors/bindings", () => json({ bindings: [] }));
		fake.route("DELETE /api/connectors/bindings/b-1", () => new Response(null, { status: 204 }));
		fake.route("PATCH /api/connectors/bindings/b-1", () => json({ id: "b-1" }));
		expect(await client.listConnectorBindings()).toEqual({ bindings: [] } as never);
		await client.detachConnectorBinding("b-1");
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
		await client.updateConnectorBinding("b-1", { model_hint: "opus" } as never);
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PATCH");
		expect(req?.body).toEqual({ model_hint: "opus" });
	});
});

describe("BoundClient HTTP — status, memory, skills", () => {
	it("getStatus / getNetwork / listModels / getMemoryGraph GET their routes", async () => {
		fake.route("GET /api/status", () => json({ ok: true }));
		fake.route("GET /api/status/network", () => json({ peers: [] }));
		fake.route("GET /api/status/models", () => json({ models: [] }));
		fake.route("GET /api/memory/graph", () => json({ nodes: [], edges: [] }));
		expect(await client.getStatus()).toEqual({ ok: true } as never);
		expect(await client.getNetwork()).toEqual({ peers: [] } as never);
		expect(await client.listModels()).toEqual({ models: [] } as never);
		expect(await client.getMemoryGraph()).toEqual({ nodes: [], edges: [] } as never);
	});

	it("cancelThread POSTs to the status cancel route", async () => {
		fake.route("POST /api/status/cancel/t-1", () => json({ cancelled: true }));
		const result = await client.cancelThread("t-1");
		expect((result as { cancelled: boolean }).cancelled).toBe(true);
		expect(fake.requests.at(-1)?.method).toBe("POST");
	});

	it("listSkills / getSkill GET; deleteSkill DELETEs", async () => {
		fake.route("GET /api/skills", () => json([{ id: "s-1" }]));
		fake.route("GET /api/skills/s-1", () =>
			json({ skill: { id: "s-1" }, content: "x", files: [] }),
		);
		fake.route("DELETE /api/skills/s-1", () => new Response(null, { status: 204 }));
		expect(await client.listSkills()).toEqual([{ id: "s-1" }] as never);
		expect((await client.getSkill("s-1")).content).toBe("x");
		await client.deleteSkill("s-1");
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
	});

	it("listMcpSkills GETs the MCP catalog; setSkillEnabled PUTs the toggle", async () => {
		fake.route("GET /api/skills/mcp", () => json([{ key: "github/triage" }]));
		fake.route("PUT /api/skills/enabled", () =>
			json({ key: "github/triage", enabled: false, disabled_skills: ["github/triage"] }),
		);
		expect(await client.listMcpSkills()).toEqual([{ key: "github/triage" }] as never);
		const res = await client.setSkillEnabled("github/triage", false);
		expect(res.disabled_skills).toEqual(["github/triage"]);
		expect(fake.requests.at(-1)?.method).toBe("PUT");
		expect(fake.requests.at(-1)?.body).toEqual({ key: "github/triage", enabled: false });
	});

	it("createSkill with a plain object POSTs JSON", async () => {
		fake.route("POST /api/skills", () => json({ skill: { id: "s-1" } }));
		await client.createSkill({ name: "n", description: "d", body: "b" });
		const req = fake.requests.at(-1);
		expect(req?.headers.get("Content-Type")).toBe("application/json");
		expect(req?.body).toEqual({ name: "n", description: "d", body: "b" });
	});

	it("createSkill with FormData POSTs multipart", async () => {
		fake.route("POST /api/skills", () => json({ skill: { id: "s-1" } }));
		const fd = new FormData();
		fd.append("name", "n");
		await client.createSkill(fd);
		expect(fake.requests.at(-1)?.headers.get("Content-Type")).toContain("multipart/form-data");
	});

	it("updateSkill PATCHes the skill body", async () => {
		fake.route("PATCH /api/skills/s-1", () => json({ skill: { id: "s-1" } }));
		await client.updateSkill("s-1", { body: "new" });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PATCH");
		expect(req?.body).toEqual({ body: "new" });
	});
});

describe("BoundClient HTTP — error mapping", () => {
	it("maps a non-ok JSON response to BoundApiError carrying status and details", async () => {
		fake.route("GET /api/status", () =>
			json({ error: "bad", details: { field: "x" } }, { status: 400 }),
		);
		const err = (await client.getStatus().catch((e) => e)) as BoundApiError;
		expect(err).toBeInstanceOf(BoundApiError);
		expect(err.status).toBe(400);
		expect(err.message).toBe("bad");
		expect(err.details).toEqual({ field: "x" });
	});

	it("falls back to HTTP <status> when the error body omits an error field", async () => {
		fake.route("GET /api/status", () => new Response("plain text", { status: 503 }));
		await expect(client.getStatus()).rejects.toMatchObject({
			name: "BoundApiError",
			status: 503,
			message: "HTTP 503",
		});
	});

	it("wraps a connection failure as BoundNotRunningError referencing the base URL", async () => {
		// Point at a base URL with no server listening.
		const dead = new BoundClient("http://127.0.0.1:1");
		const err = (await dead.getStatus().catch((e) => e)) as BoundNotRunningError;
		expect(err).toBeInstanceOf(BoundNotRunningError);
		expect(err.message).toContain("http://127.0.0.1:1");
		expect((err as { cause?: unknown }).cause).toBeDefined();
	});
});

describe("BoundClient constructor URL handling", () => {
	it("strips a trailing slash from the base URL", () => {
		const c = new BoundClient("http://localhost:3001/");
		expect(c.getBaseUrl()).toBe("http://localhost:3001");
	});

	it("getBackgroundCount defaults to 0 for an unseen thread", () => {
		expect(client.getBackgroundCount("unknown")).toBe(0);
	});
});

describe("BoundClient WebSocket lifecycle", () => {
	it("connect() resolves on open and transitions disconnected→connecting→connected", async () => {
		const states: string[] = [];
		client.on("connection:state", (s) => states.push(s as string));
		let opened = false;
		client.on("open", () => {
			opened = true;
		});
		await client.connect();
		expect(opened).toBe(true);
		expect(client.connectionState).toBe("connected");
		expect(states).toEqual(["connecting", "connected"]);
	});

	it("connect() is idempotent — a second call does not open a second socket", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		await client.connect();
		// Give any erroneous second socket a chance to appear.
		await new Promise((r) => setTimeout(r, 50));
		expect(fake.sockets.size).toBe(1);
	});

	it("subscribe before connect replays the subscription on open (resendSubscriptions)", async () => {
		client.subscribe("t-sub");
		await client.connect();
		await waitFor(() => fake.wsFrames.some((f) => f.type === "thread:subscribe"));
		const sub = fake.wsFrames.find((f) => f.type === "thread:subscribe");
		expect(sub).toMatchObject({ type: "thread:subscribe", thread_id: "t-sub" });
	});

	it("forgets an evicted subscription so a reconnect does not resubscribe it (#695)", async () => {
		client.subscribe("t-kept");
		client.subscribe("t-evicted");
		let evicted: Record<string, unknown> | null = null;
		client.on("session:evicted", (e) => {
			evicted = e as Record<string, unknown>;
		});
		await client.connect();
		await waitFor(() => fake.wsFrames.filter((f) => f.type === "thread:subscribe").length === 2);
		fake.broadcast(
			JSON.stringify({
				type: "session:evicted",
				thread_id: "t-evicted",
				reason: "superseded_by_new_tool_session",
			}),
		);
		await waitFor(() => evicted !== null);
		expect(evicted).toMatchObject({ thread_id: "t-evicted" });

		fake.wsFrames.length = 0;
		for (const ws of fake.sockets) ws.close();
		await waitFor(() => fake.wsFrames.some((f) => f.type === "thread:subscribe"), 5000);
		await new Promise((r) => setTimeout(r, 50));
		expect(
			fake.wsFrames.filter((f) => f.type === "thread:subscribe").map((f) => f.thread_id),
		).toEqual(["t-kept"]);
	});

	it("replays an observer subscription as observe on reconnect (#759)", async () => {
		client.subscribe("t-watch", { observe: true });
		client.subscribe("t-own");
		await client.connect();
		await waitFor(() => fake.wsFrames.filter((f) => f.type === "thread:subscribe").length === 2);
		expect(fake.wsFrames.filter((f) => f.type === "thread:subscribe")).toEqual([
			{ type: "thread:subscribe", thread_id: "t-watch", observe: true },
			{ type: "thread:subscribe", thread_id: "t-own" },
		]);
		fake.wsFrames.length = 0;
		for (const ws of fake.sockets) ws.close();
		await waitFor(
			() => fake.wsFrames.filter((f) => f.type === "thread:subscribe").length === 2,
			5000,
		);
		expect(fake.wsFrames.find((f) => f.thread_id === "t-watch")).toMatchObject({ observe: true });
		expect(fake.wsFrames.find((f) => f.thread_id === "t-own")).not.toHaveProperty("observe");
	});

	it("configureTools before connect replays session:configure on open", async () => {
		const tools: ToolDefinition[] = [
			{ type: "function", function: { name: "t", description: "d", parameters: {} } },
		];
		client.configureTools(tools, { systemPromptAddition: "be terse" });
		await client.connect();
		await waitFor(() => fake.wsFrames.some((f) => f.type === "session:configure"));
		const cfg = fake.wsFrames.find((f) => f.type === "session:configure");
		expect(cfg).toMatchObject({ type: "session:configure", systemPromptAddition: "be terse" });
		expect((cfg as { tools: unknown[] }).tools).toHaveLength(1);
	});

	it("sends the split frozenSessionPrompt to a daemon that advertises frozen-session-prompt", async () => {
		advertiseCapabilities(["frozen-session-prompt"]);
		let advertised = false;
		client.on("session:capabilities", () => {
			advertised = true;
		});
		await client.connect();
		await waitFor(() => advertised);
		client.configureTools([], {
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
			legacySystemPromptAddition: `legacy\n${FROZEN}`,
		});
		await waitFor(() => configureFrames().length === 1);
		expect(configureFrames()[0]).toEqual({
			type: "session:configure",
			tools: [],
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
		});
	});

	it("upgrades a configure replayed before the capability frame to the split form", async () => {
		advertiseCapabilities(["frozen-session-prompt"]);
		client.configureTools([], {
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
			legacySystemPromptAddition: `legacy\n${FROZEN}`,
		});
		await client.connect();
		await waitFor(() => configureFrames().some((f) => "frozenSessionPrompt" in f));
		const last = configureFrames().at(-1);
		expect(last).toMatchObject({ systemPromptAddition: "varying", frozenSessionPrompt: FROZEN });
		// Every frame carries the frozen bytes exactly once (legacy inline or split).
		for (const frame of configureFrames()) {
			const text = JSON.stringify(frame);
			expect(text.split("frozen-bytes").length - 1).toBe(1);
		}
	});

	it("sends the legacy combined addition when the daemon never advertises the capability", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.configureTools([], {
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
			legacySystemPromptAddition: `legacy\n${FROZEN}`,
		});
		await waitFor(() => configureFrames().length === 1);
		const cfg = configureFrames()[0];
		expect(cfg).not.toHaveProperty("frozenSessionPrompt");
		expect(cfg?.systemPromptAddition).toBe(`legacy\n${FROZEN}`);
	});

	it("joins frozen + varying when no legacy text is supplied to a mixed-version daemon", async () => {
		advertiseCapabilities(["some-other-capability"]);
		let advertised = false;
		client.on("session:capabilities", () => {
			advertised = true;
		});
		await client.connect();
		await waitFor(() => advertised);
		client.configureTools([], { systemPromptAddition: "varying", frozenSessionPrompt: FROZEN });
		await waitFor(() => configureFrames().length === 1);
		const cfg = configureFrames()[0];
		expect(cfg).not.toHaveProperty("frozenSessionPrompt");
		expect(cfg?.systemPromptAddition).toBe(`${FROZEN}\nvarying`);
	});

	it("omits frozenSessionPrompt from session:configure when not supplied", async () => {
		advertiseCapabilities(["frozen-session-prompt"]);
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.configureTools([], { systemPromptAddition: "varying" });
		await waitFor(() => configureFrames().length >= 1);
		const cfg = configureFrames().at(-1);
		expect(cfg).not.toHaveProperty("frozenSessionPrompt");
		expect(cfg?.systemPromptAddition).toBe("varying");
	});

	it("does not carry capability state across a reconnect to a daemon without it", async () => {
		advertiseCapabilities(["frozen-session-prompt"]);
		client.configureTools([], {
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
			legacySystemPromptAddition: `legacy\n${FROZEN}`,
		});
		await client.connect();
		await waitFor(() => configureFrames().some((f) => "frozenSessionPrompt" in f));

		// The reconnect lands on an older daemon build that sends no frame.
		advertiseCapabilities(null);
		const before = configureFrames().length;
		let reopened = 0;
		client.on("open", () => {
			reopened++;
		});
		for (const ws of fake.sockets) ws.close();
		await waitFor(() => reopened >= 1 && configureFrames().length > before, 5000);
		// Give a stale-capability upgrade frame a chance to (wrongly) appear.
		await new Promise((r) => setTimeout(r, 50));
		const after = configureFrames().slice(before);
		expect(after).toHaveLength(1);
		expect(after[0]).not.toHaveProperty("frozenSessionPrompt");
		expect(after[0]?.systemPromptAddition).toBe(`legacy\n${FROZEN}`);
	});

	it("re-negotiates the split after a reconnect to a daemon that advertises it again", async () => {
		advertiseCapabilities(["frozen-session-prompt"]);
		client.configureTools([], { systemPromptAddition: "varying", frozenSessionPrompt: FROZEN });
		await client.connect();
		await waitFor(() => configureFrames().some((f) => "frozenSessionPrompt" in f));
		const before = configureFrames().length;
		for (const ws of fake.sockets) ws.close();
		await waitFor(
			() =>
				configureFrames()
					.slice(before)
					.some((f) => "frozenSessionPrompt" in f),
			5000,
		);
		const after = configureFrames().slice(before);
		// Fresh socket starts legacy, then upgrades on this connection's frame.
		expect(after[0]).not.toHaveProperty("frozenSessionPrompt");
		expect(after.at(-1)).toMatchObject({
			systemPromptAddition: "varying",
			frozenSessionPrompt: FROZEN,
		});
	});

	it("unsubscribe sends a thread:unsubscribe frame on an open socket", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.unsubscribe("t-x");
		await waitFor(() => fake.wsFrames.some((f) => f.type === "thread:unsubscribe"));
		expect(fake.wsFrames.find((f) => f.type === "thread:unsubscribe")).toMatchObject({
			thread_id: "t-x",
		});
	});

	it("sendMessage writes a message:send frame with content, model and tz_offset", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.sendMessage("t-1", "hello", { modelId: "opus", tzOffsetMinutes: 120 });
		await waitFor(() => fake.wsFrames.some((f) => f.type === "message:send"));
		const frame = fake.wsFrames.find((f) => f.type === "message:send");
		expect(frame).toMatchObject({
			type: "message:send",
			thread_id: "t-1",
			content: "hello",
			model_id: "opus",
			tz_offset: 120,
		});
	});

	it("sendMessage with tzOffsetMinutes:null suppresses the tz_offset field", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.sendMessage("t-1", "hi", { tzOffsetMinutes: null });
		await waitFor(() => fake.wsFrames.some((f) => f.type === "message:send"));
		const frame = fake.wsFrames.find((f) => f.type === "message:send");
		expect("tz_offset" in (frame as object)).toBe(false);
	});

	it("stageContext writes a context:stage frame and fires no turn", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		client.stageContext("t-1", "staged text");
		await waitFor(() => fake.wsFrames.some((f) => f.type === "context:stage"));
		expect(fake.wsFrames.find((f) => f.type === "context:stage")).toMatchObject({
			type: "context:stage",
			thread_id: "t-1",
			content: "staged text",
		});
		// No message:send turn was fired.
		expect(fake.wsFrames.some((f) => f.type === "message:send")).toBe(false);
	});

	it("disconnect() closes the socket and transitions to disconnected", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		const states: string[] = [];
		client.on("connection:state", (s) => states.push(s as string));
		let closed = false;
		client.on("close", () => {
			closed = true;
		});
		client.disconnect();
		await waitFor(() => fake.sockets.size === 0);
		await waitFor(() => closed);
		expect(client.connectionState).toBe("disconnected");
	});

	it("after a server-initiated close, shouldReconnect schedules a reconnect that re-opens", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let reopened = 0;
		client.on("open", () => {
			reopened++;
		});
		// Server closes every open socket; client should schedule a reconnect
		// (base delay 1s * jitter 0.5–1.5) and re-open.
		for (const ws of fake.sockets) ws.close();
		await waitFor(() => reopened >= 1, 5000);
		expect(reopened).toBeGreaterThanOrEqual(1);
		expect(client.connectionState).toBe("connected");
	});
});

describe("BoundClient WebSocket message handling", () => {
	it("emits a server tool:call to a registered handler and relays tool:result", async () => {
		let received: ToolCallRequest | null = null;
		client.onToolCall(async (call) => {
			received = call;
			return { call_id: call.call_id, output: "done" } as never;
		});
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		fake.broadcast(
			JSON.stringify({
				type: "tool:call",
				call_id: "c-1",
				tool_name: "browser_click",
				arguments: {},
			}),
		);
		await waitFor(() => fake.wsFrames.some((f) => f.type === "tool:result"));
		expect(received).toMatchObject({ call_id: "c-1", tool_name: "browser_click" });
		const result = fake.wsFrames.find((f) => f.type === "tool:result");
		expect(result).toMatchObject({ type: "tool:result", call_id: "c-1", output: "done" });
	});

	it("sends previews only after capability advertisement and only while the call is active", async () => {
		await client.connect();
		const finish = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const data = { thread_id: "t-1", call_id: "c-1", stream: "stdout" as const, chunk: "live" };
		client.onToolCall(async () => {
			client.sendToolOutput({ ...data, chunk: "legacy" });
			started.resolve();
			await finish.promise;
			return { thread_id: data.thread_id, call_id: data.call_id, content: "final" };
		});
		client.handleWsMessage(
			JSON.stringify({
				type: "tool:call",
				call_id: data.call_id,
				thread_id: data.thread_id,
				tool_name: "boundless_shell",
				arguments: {},
			}),
		);
		await started.promise;
		client.handleWsMessage(
			JSON.stringify({ type: "session:capabilities", capabilities: ["tool-output"] }),
		);
		client.sendToolOutput(data);
		finish.resolve();
		await waitFor(() => fake.wsFrames.some((f) => f.type === "tool:result"));
		client.sendToolOutput({ ...data, chunk: "late" });
		await Bun.sleep(20);
		expect(fake.wsFrames.filter((f) => f.type === "tool:output")).toEqual([
			{ type: "tool:output", ...data },
		]);
	});

	it("emits tool:cancel to listeners with callId/threadId/reason", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let cancel: Record<string, unknown> | null = null;
		client.on("tool:cancel", (e) => {
			cancel = e as Record<string, unknown>;
		});
		fake.broadcast(
			JSON.stringify({ type: "tool:cancel", call_id: "c-1", thread_id: "t-1", reason: "user" }),
		);
		await waitFor(() => cancel !== null);
		expect(cancel).toEqual({ callId: "c-1", threadId: "t-1", reason: "user" });
	});

	it("drops the result of an evicted call but replies to the same call ID on another thread", async () => {
		const evicted = Promise.withResolvers<void>();
		const signals = new Map<string, AbortSignal>();
		await client.connect();
		client.onToolCall(async (call, signal) => {
			signals.set(call.thread_id, signal);
			if (call.thread_id === "evicted") await evicted.promise;
			return { call_id: call.call_id, thread_id: call.thread_id, content: [] };
		});
		const call = {
			type: "tool:call",
			call_id: "shared",
			tool_name: "browser_click",
			arguments: {},
		};
		client.handleWsMessage(JSON.stringify({ ...call, thread_id: "evicted" }));
		client.handleWsMessage(
			JSON.stringify({
				type: "tool:cancel",
				call_id: "shared",
				thread_id: "evicted",
				reason: "session_evicted",
			}),
		);
		evicted.resolve();
		// The matching cancellation leaves the other thread's reply alone.
		client.handleWsMessage(JSON.stringify({ ...call, thread_id: "unrelated" }));
		await waitFor(() =>
			fake.wsFrames.some((f) => f.type === "tool:result" && f.thread_id === "unrelated"),
		);
		expect(fake.wsFrames.filter((f) => f.type === "tool:result").map((f) => f.thread_id)).toEqual([
			"unrelated",
		]);
		expect(signals.get("evicted")?.aborted).toBe(true);
		expect(signals.get("unrelated")?.aborted).toBe(false);
	});

	it("retains background:count so a late getBackgroundCount reader hydrates", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		fake.broadcast(JSON.stringify({ type: "background:count", thread_id: "t-1", count: 3 }));
		await waitFor(() => client.getBackgroundCount("t-1") === 3);
		expect(client.getBackgroundCount("t-1")).toBe(3);
	});

	it("unwraps a data-wrapped event (message:created) before emitting", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let msg: Record<string, unknown> | null = null;
		client.on("message:created", (m) => {
			msg = m as Record<string, unknown>;
		});
		fake.broadcast(
			JSON.stringify({ type: "message:created", data: { id: "m-1", role: "assistant" } }),
		);
		await waitFor(() => msg !== null);
		expect(msg).toEqual({ id: "m-1", role: "assistant" });
	});

	it("passes a flat event (thread:status) through without unwrapping", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let status: Record<string, unknown> | null = null;
		client.on("thread:status", (s) => {
			status = s as Record<string, unknown>;
		});
		fake.broadcast(
			JSON.stringify({ type: "thread:status", thread_id: "t-1", active: true, tokens: 10 }),
		);
		await waitFor(() => status !== null);
		expect(status).toMatchObject({ type: "thread:status", thread_id: "t-1", active: true });
	});

	it("ignores a malformed (non-JSON) frame without throwing", async () => {
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let errored = false;
		client.on("error", () => {
			errored = true;
		});
		fake.broadcast("this is not json{");
		await new Promise((r) => setTimeout(r, 50));
		expect(errored).toBe(false);
	});

	it("relays a TOOL_CALL_ERROR to error listeners when the handler rejects", async () => {
		client.onToolCall(async () => {
			throw new Error("handler blew up");
		});
		await client.connect();
		await waitFor(() => fake.sockets.size === 1);
		let errorPayload: Record<string, unknown> | null = null;
		client.on("error", (e) => {
			const payload = e as Record<string, unknown>;
			if (payload?.code === "TOOL_CALL_ERROR") errorPayload = payload;
		});
		fake.broadcast(
			JSON.stringify({ type: "tool:call", call_id: "c-err", tool_name: "x", arguments: {} }),
		);
		await waitFor(() => errorPayload !== null);
		expect(errorPayload).toMatchObject({ code: "TOOL_CALL_ERROR" });
		expect(String((errorPayload as Record<string, unknown>).message)).toContain("handler blew up");
		// A handler rejection must NOT emit a tool:result frame.
		expect(fake.wsFrames.some((f) => f.type === "tool:result")).toBe(false);
	});
});

describe("BoundClient WebSocket connect failure", () => {
	it("connect() rejects when the socket errors before it ever opens", async () => {
		// Stop the fake server, then point a fresh client at the now-dead port.
		// The socket errors/closes before reaching the 'connected' state, which
		// drives the pre-connection onError reject branch in connect().
		const deadPort = fake.server.port;
		await fake.stop();
		const dead = new BoundClient(`http://127.0.0.1:${deadPort}`);
		const failure = await dead.connect().then(
			() => null,
			(e: Error) => e,
		);
		dead.disconnect();
		expect(failure?.message).toBe("WebSocket connection failed");
		// The cause names the address and the socket's own reason (#996).
		expect(String((failure?.cause as Error | undefined)?.message)).toContain(
			`127.0.0.1:${deadPort}`,
		);
	});

	it("the fake server owns its loopback port, so no other listener can answer for it (#996)", () => {
		let intruder: Server | null = null;
		try {
			intruder = Bun.serve({
				port: fake.server.port,
				hostname: "127.0.0.1",
				fetch: () => new Response("other", { status: 404 }),
			});
		} catch {
			/* the bind is refused */
		}
		const shadowed = intruder !== null;
		intruder?.stop(true);
		expect(shadowed).toBe(false);
	});
});

describe("BoundClient event registry", () => {
	it("off removes a handler so it no longer fires", () => {
		let count = 0;
		const handler = () => {
			count++;
		};
		client.on("connection:state", handler);
		const setState = (
			client as unknown as { setConnectionState(s: string): void }
		).setConnectionState.bind(client);
		setState("connecting");
		expect(count).toBe(1);
		client.off("connection:state", handler);
		setState("connected");
		expect(count).toBe(1);
	});

	it("off on an unregistered event is a no-op", () => {
		expect(() => client.off("open", () => {})).not.toThrow();
	});
});

describe("BoundClient HTTP — model routing & provenance", () => {
	it("prompt additions and model groups hit their /api/routing endpoints", async () => {
		fake.route("GET /api/routing/prompt-additions", () => json({ groups: [], additions: [] }));
		fake.route("PUT /api/routing/model-groups/claude", () => json({ ok: true }));
		fake.route("DELETE /api/routing/model-groups/claude", () => json({ ok: true }));
		fake.route("PUT /api/routing/prompt-additions/p1", () => json({ ok: true }));
		fake.route("DELETE /api/routing/prompt-additions/p1", () => json({ ok: true }));
		fake.route("POST /api/routing/prompt-additions/p1/attach", () => json({ ok: true }));
		fake.route("POST /api/routing/prompt-additions/p1/detach", () => json({ ok: true }));

		expect(await client.getPromptAdditions()).toEqual({ groups: [], additions: [] });
		expect(
			await client.saveModelGroup("claude", { label: "Claude", members: ["claude-opus-5-5"] }),
		).toEqual({ ok: true });
		expect(await client.deleteModelGroup("claude")).toEqual({ ok: true });
		expect(
			await client.savePromptAddition("p1", {
				name: "Tone",
				text: "Be concise.",
				groups: ["claude"],
				models: [],
			}),
		).toEqual({ ok: true });
		expect(await client.setPromptAdditionAttachment("p1", { group: "claude" }, true)).toEqual({
			ok: true,
		});
		expect(
			await client.setPromptAdditionAttachment("p1", { model: "claude-opus-5-5" }, false),
		).toEqual({ ok: true });
		expect(await client.deletePromptAddition("p1")).toEqual({ ok: true });
	});

	it("getRoutingModels / getClusterDefaults GET their routes", async () => {
		fake.route("GET /api/routing/models", () => json({ models: [] }));
		fake.route("GET /api/routing/cluster-defaults", () =>
			json({ default_fallback_models: [], roles: {}, aliases: [] }),
		);
		expect(await client.getRoutingModels()).toEqual({ models: [] } as never);
		expect(await client.getClusterDefaults()).toEqual({
			default_fallback_models: [],
			roles: {},
			aliases: [],
		} as never);
		expect(fake.requests.at(-1)?.method).toBe("GET");
	});

	it("setRouteOrder PUTs the route_order body and URL-encodes the logical model", async () => {
		fake.route("PUT /api/routing/models/gpt-5.5%2Fsol/route-order", () => json({ ok: true }));
		const result = await client.setRouteOrder("gpt-5.5/sol", ["route-a", "route-b"]);
		expect(result).toEqual({ ok: true });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PUT");
		expect(req?.path).toBe("/api/routing/models/gpt-5.5%2Fsol/route-order");
		expect(req?.headers.get("content-type")).toContain("application/json");
		expect(req?.body).toEqual({ route_order: ["route-a", "route-b"] });
	});

	it("setFallbackPolicy PUTs the policy object verbatim", async () => {
		fake.route("PUT /api/routing/models/opus/fallback-policy", () => json({ ok: true }));
		const result = await client.setFallbackPolicy("opus", {
			mode: "custom",
			models: ["haiku", "glm-5"],
		});
		expect(result).toEqual({ ok: true });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PUT");
		expect(req?.body).toEqual({ mode: "custom", models: ["haiku", "glm-5"] });
	});

	it("drainRoute POSTs the reason, defaulting a missing reason to null", async () => {
		fake.route("POST /api/routing/routes/host-a%3Aopus/drain", () => json({ ok: true }));
		await client.drainRoute("host-a:opus", "maintenance");
		expect(fake.requests.at(-1)?.body).toEqual({ reason: "maintenance" });
		await client.drainRoute("host-a:opus");
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("POST");
		expect(req?.path).toBe("/api/routing/routes/host-a%3Aopus/drain");
		expect(req?.body).toEqual({ reason: null });
	});

	it("undrainRoute DELETEs the drain route", async () => {
		fake.route("DELETE /api/routing/routes/host-a%3Aopus/drain", () => json({ ok: true }));
		const result = await client.undrainRoute("host-a:opus");
		expect(result).toEqual({ ok: true });
		expect(fake.requests.at(-1)?.method).toBe("DELETE");
	});

	it("setModelAlias PUTs the logical_model; clearModelAlias DELETEs", async () => {
		fake.route("PUT /api/routing/aliases/provider%2Fkey", () => json({ ok: true }));
		fake.route("DELETE /api/routing/aliases/provider%2Fkey", () => json({ ok: true }));
		await client.setModelAlias("provider/key", "opus");
		let req = fake.requests.at(-1);
		expect(req?.method).toBe("PUT");
		expect(req?.body).toEqual({ logical_model: "opus" });
		await client.setModelAlias("provider/key", null);
		expect(fake.requests.at(-1)?.body).toEqual({ logical_model: null });
		await client.clearModelAlias("provider/key");
		req = fake.requests.at(-1);
		expect(req?.method).toBe("DELETE");
		expect(req?.path).toBe("/api/routing/aliases/provider%2Fkey");
	});

	it("setClusterDefaults PUTs the payload", async () => {
		fake.route("PUT /api/routing/cluster-defaults", () => json({ ok: true }));
		const result = await client.setClusterDefaults({
			default_fallback_models: ["haiku"],
			roles: { default: "opus", heavy: "opus", fast: "haiku" },
		});
		expect(result).toEqual({ ok: true });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("PUT");
		expect(req?.body).toEqual({
			default_fallback_models: ["haiku"],
			roles: { default: "opus", heavy: "opus", fast: "haiku" },
		});
	});

	it("getThreadProvenance GETs the thread provenance route, URL-encoding the id", async () => {
		fake.route("GET /api/threads/thread%2F1/provenance", () => json({ turns: [] }));
		const result = await client.getThreadProvenance("thread/1");
		expect(result).toEqual({ turns: [] } as never);
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("GET");
		expect(req?.path).toBe("/api/threads/thread%2F1/provenance");
	});

	it("listMcpElicitations GETs and respondToMcpElicitation POSTs the elicitation routes", async () => {
		fake.route("GET /api/mcp/elicitations", () => json({ elicitations: [] }));
		fake.route("POST /api/mcp/elicitations/el%2F1/respond", () => json({ ok: true }));
		expect(await client.listMcpElicitations()).toEqual({ elicitations: [] });
		expect(
			await client.respondToMcpElicitation("el/1", { action: "accept", content: { name: "Ada" } }),
		).toEqual({ ok: true });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("POST");
		expect(req?.path).toBe("/api/mcp/elicitations/el%2F1/respond");
		expect(req?.body).toEqual({ action: "accept", content: { name: "Ada" } });
	});

	it("listMcpChallenges and listMcpChallengesByServer GET the challenge routes", async () => {
		fake.route("GET /api/mcp-challenges", () =>
			json({ challenges: [], loopback: true, canResolve: false }),
		);
		fake.route("GET /api/mcp-challenges/by-server", () =>
			json({ servers: {}, loopback: false, canResolve: true }),
		);
		expect(await client.listMcpChallenges()).toEqual({
			challenges: [],
			loopback: true,
			canResolve: false,
		});
		expect(await client.listMcpChallengesByServer()).toEqual({
			servers: {},
			loopback: false,
			canResolve: true,
		});
	});

	it("claimMcpChallenge POSTs to the URL-encoded claim route", async () => {
		fake.route("POST /api/mcp-challenges/c%2F1/claim", () =>
			json({ authorizeUrl: "https://auth.example/x", challengeId: "c/1" }),
		);
		const claim = await client.claimMcpChallenge("c/1");
		expect(claim.authorizeUrl).toBe("https://auth.example/x");
		expect(fake.requests.at(-1)?.method).toBe("POST");
	});

	it("getPersona GETs and setPersona POSTs the persona route", async () => {
		fake.route("GET /api/persona", () =>
			json({ persona: "p", modified_at: "2026-01-01T00:00:00Z", max_bytes: 10 }),
		);
		fake.route("POST /api/persona", () =>
			json({ ok: true, bytes: 2, modified_at: "2026-01-02T00:00:00Z" }),
		);
		expect((await client.getPersona()).persona).toBe("p");
		await client.setPersona("hi", "2026-01-01T00:00:00Z");
		expect(fake.requests.at(-1)?.body).toEqual({
			persona: "hi",
			expected_modified_at: "2026-01-01T00:00:00Z",
		});
		await client.setPersona("hi", null);
		expect(fake.requests.at(-1)?.body).toEqual({ persona: "hi" });
	});

	it("getAgentName GETs and setAgentName POSTs the agent-name route", async () => {
		fake.route("GET /api/agent-name", () =>
			json({ agent_name: "Polaris", modified_at: "2026-01-01T00:00:00Z", max_length: 64 }),
		);
		fake.route("POST /api/agent-name", () => json({ ok: true, agent_name: "Vega" }));
		expect((await client.getAgentName()).agent_name).toBe("Polaris");
		expect((await client.setAgentName("Vega")).agent_name).toBe("Vega");
		expect(fake.requests.at(-1)?.body).toEqual({ agent_name: "Vega" });
		await client.setAgentName(null);
		expect(fake.requests.at(-1)?.body).toEqual({ agent_name: null });
	});

	it("setPersona surfaces a 409 conflict as a BoundApiError", async () => {
		fake.route("POST /api/persona", () => json({ error: "stale" }, { status: 409 }));
		await expect(client.setPersona("hi", "old")).rejects.toMatchObject({ status: 409 });
	});

	it("listMcpServers GETs the MCP server inventory", async () => {
		fake.route("GET /api/mcp/servers", () => json({ servers: [{ name: "gh" }] }));
		expect(await client.listMcpServers<{ name: string }>()).toEqual({ servers: [{ name: "gh" }] });
	});
});

describe("BoundClient HTTP — memory curation (#469)", () => {
	it("listMemory / getMemoryMeta / getMemoryEntry encode filters as query params", async () => {
		fake.route("GET /api/memory/entries", () =>
			json({ entries: [], total: 0, limit: 100, offset: 0 }),
		);
		fake.route("GET /api/memory/meta", () =>
			json({ tiers: [], relations: [], agents: [], pinned: {} }),
		);
		fake.route("GET /api/memory/entry", () => json({ entry: { key: "a:b" }, edges: [] }));
		await client.listMemory({ tier: "pinned", prefix: "a:", q: "", agent: "scout", limit: 5 });
		const list = fake.requests.at(-1);
		expect(list?.query.get("tier")).toBe("pinned");
		expect(list?.query.get("prefix")).toBe("a:");
		expect(list?.query.has("q")).toBe(false);
		expect(list?.query.get("agent")).toBe("scout");
		expect(list?.query.get("limit")).toBe("5");
		await client.getMemoryMeta();
		expect(fake.requests.at(-1)?.query.toString()).toBe("");
		expect((await client.getMemoryEntry("a:b/c")).entry).toEqual({ key: "a:b" } as never);
		expect(fake.requests.at(-1)?.query.get("key")).toBe("a:b/c");
	});

	it("setMemoryEntry PUTs, forget DELETEs/POSTs, connect POSTs, disconnect DELETEs", async () => {
		fake.route("PUT /api/memory/entry", () => json({ entry: { key: "k" }, created: true }));
		fake.route("DELETE /api/memory/entry", () =>
			json({ deleted: 1, edges_removed: 0, keys: ["k"] }),
		);
		fake.route("POST /api/memory/forget", () => json({ deleted: 2, edges_removed: 0, keys: [] }));
		fake.route("POST /api/memory/edges", () => json({ id: "e" }));
		fake.route("DELETE /api/memory/edges", () => json({ removed: 1 }));

		await client.setMemoryEntry({ key: "k", tier: "pinned" });
		expect(fake.requests.at(-1)?.body).toEqual({ key: "k", tier: "pinned" });
		await client.forgetMemoryEntry("k", "scout");
		expect(fake.requests.at(-1)?.query.get("agent")).toBe("scout");
		expect((await client.forgetMemoryPrefix("tmp:")).deleted).toBe(2);
		expect(fake.requests.at(-1)?.body).toEqual({ prefix: "tmp:" });
		await client.connectMemory({ source_key: "a", target_key: "b", relation: "cites" });
		expect(fake.requests.at(-1)?.body).toEqual({
			source_key: "a",
			target_key: "b",
			relation: "cites",
		});
		await client.disconnectMemory({ source_key: "a", target_key: "b" });
		const req = fake.requests.at(-1);
		expect(req?.method).toBe("DELETE");
		expect(req?.query.get("source_key")).toBe("a");
		expect(req?.query.has("relation")).toBe(false);
	});

	it("surfaces a 409 pinned-cap rejection as BoundApiError", async () => {
		fake.route("PUT /api/memory/entry", () =>
			json({ error: "pinned-memory count cap reached" }, { status: 409 }),
		);
		const err = await client
			.setMemoryEntry({ key: "k", value: "v", tier: "pinned" })
			.catch((e) => e);
		expect(err).toBeInstanceOf(BoundApiError);
		expect((err as BoundApiError).status).toBe(409);
	});
});

describe("BoundClient heartbeat (#673)", () => {
	let hbFake: FakeServer;
	let hbClient: BoundClient;

	beforeEach(() => {
		hbFake = startFakeServer();
	});

	afterEach(async () => {
		hbClient?.disconnect();
		await hbFake.stop();
	});

	it("reconnects and re-registers tools and workspace when the daemon goes silent", async () => {
		hbClient = new BoundClient(hbFake.baseUrl, { heartbeatIntervalMs: 20, heartbeatStaleMs: 80 });
		hbClient.configureTools([
			{ type: "function", function: { name: "t", description: "d", parameters: {} } },
		]);
		hbClient.registerWorkspace("bound");
		let opens = 0;
		hbClient.on("open", () => {
			opens++;
		});
		await hbClient.connect();
		// The fake daemon never answers pings: the socket is half-open as far as
		// the client can tell, and must be replaced without a `close` event.
		const frames = (type: string) => hbFake.wsFrames.filter((f) => f.type === type);
		// Wait on what the fake daemon recorded, not on the client's `open`
		// event: the replayed frames are sent from the open path and land in
		// `wsFrames` only after the server's message handler runs.
		await waitFor(
			() => frames("session:configure").length >= 2 && frames("workspace:register").length >= 2,
			5000,
		);
		expect(opens).toBeGreaterThanOrEqual(2);
		expect(frames("ping").length).toBeGreaterThan(0);
	});

	it("keeps a socket the daemon answers", async () => {
		hbClient = new BoundClient(hbFake.baseUrl, { heartbeatIntervalMs: 20, heartbeatStaleMs: 80 });
		let opens = 0;
		hbClient.on("open", () => {
			opens++;
		});
		const pong = setInterval(() => hbFake.broadcast(JSON.stringify({ type: "pong" })), 15);
		try {
			await hbClient.connect();
			await new Promise((r) => setTimeout(r, 300));
			expect(opens).toBe(1);
			expect(hbClient.connectionState).toBe("connected");
		} finally {
			clearInterval(pong);
		}
	});
});

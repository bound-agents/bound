import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildMcpInput, mcpAdd, mcpList, mcpRemove, mcpUpdate, parseHeadersJson } from "../mcp";

type Call = { method: string; path: string; body: unknown };
let calls: Call[];
let remote: unknown[];
let server: ReturnType<typeof Bun.serve>;
let url: string;

beforeEach(() => {
	calls = [];
	remote = [];
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const path = new URL(req.url).pathname;
			const text = await req.text();
			calls.push({ method: req.method, path, body: text ? JSON.parse(text) : undefined });
			if (req.method === "GET" && path === "/api/mcp/remote")
				return Response.json({ servers: remote });
			if (req.method === "PUT") {
				const name = decodeURIComponent(path.split("/").pop() ?? "");
				const body = JSON.parse(text);
				return Response.json({
					server: {
						name,
						transport: "http",
						url: body.url,
						has_headers: body.headers !== undefined,
						has_client_secret: body.auth?.client_secret !== undefined,
						...(body.auth && { auth: { type: "oauth" } }),
						modified_at: "now",
					},
				});
			}
			if (req.method === "DELETE") return Response.json({ deleted: true, name: "x" });
			return Response.json({ error: "nope" }, { status: 404 });
		},
	});
	url = `http://127.0.0.1:${server.port}`;
});
afterEach(() => server.stop(true));

describe("boundctl mcp (#492)", () => {
	it("add sends sealed headers from stdin and prints no secret", async () => {
		const out: string[] = [];
		await mcpAdd(
			"sentry",
			{ url, serverUrl: "https://mcp.sentry.dev/mcp", headersStdin: true, allowTools: "a, b" },
			{ readStdin: async () => '{"Authorization":"Bearer zz-secret"}' },
			(l) => out.push(l),
		);
		const put = calls.find((c) => c.method === "PUT");
		expect(put?.path).toBe("/api/mcp/remote/sentry");
		expect(put?.body).toEqual({
			transport: "http",
			url: "https://mcp.sentry.dev/mcp",
			allow_tools: ["a", "b"],
			headers: { Authorization: "Bearer zz-secret" },
		});
		expect(out.join("\n")).toContain("Registered sentry");
		expect(out.join("\n")).not.toContain("zz-secret");
	});

	it("add refuses an existing name; update requires one and keeps unspecified fields", async () => {
		remote = [
			{
				name: "lin",
				transport: "http",
				url: "https://old.test",
				confirm: ["w"],
				auth: { type: "oauth", client_id: "cid" },
				has_headers: false,
				has_client_secret: true,
				modified_at: "x",
			},
		];
		await expect(mcpAdd("lin", { url, serverUrl: "https://x.test" }, {}, () => {})).rejects.toThrow(
			"already registered",
		);
		await expect(mcpUpdate("missing", { url }, {}, () => {})).rejects.toThrow("not registered");
		await mcpUpdate("lin", { url, scopes: "read write" }, {}, () => {});
		const put = calls.find((c) => c.method === "PUT");
		expect(put?.body).toEqual({
			transport: "http",
			url: "https://old.test",
			confirm: ["w"],
			auth: { type: "oauth", scopes: ["read", "write"], client_id: "cid" },
		});
	});

	it("list and remove hit the remote routes", async () => {
		const out: string[] = [];
		await mcpList({ url }, (l) => out.push(l));
		expect(out[0]).toContain("No cluster-registered MCP servers");
		await mcpRemove("x", { url }, (l) => out.push(l));
		expect(calls.some((c) => c.method === "DELETE" && c.path === "/api/mcp/remote/x")).toBe(true);
	});

	it("validates flags and stdin", async () => {
		await expect(buildMcpInput({})).rejects.toThrow("--url is required");
		await expect(
			buildMcpInput(
				{ serverUrl: "https://x.test", clientSecretStdin: true },
				{ readStdin: async () => "s" },
			),
		).rejects.toThrow("--client-id");
		const input = await buildMcpInput(
			{ serverUrl: "https://x.test", clientId: "c", clientSecretStdin: true },
			{ readStdin: async () => "s3c\n" },
		);
		expect(input.auth).toEqual({ type: "oauth", client_id: "c", client_secret: "s3c" });
		expect(() => parseHeadersJson("[]")).toThrow();
		expect(() => parseHeadersJson('{"a":1}')).toThrow("header a must be a string");
	});
});

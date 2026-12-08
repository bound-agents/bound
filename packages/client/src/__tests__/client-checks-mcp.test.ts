import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { BoundClient } from "../client.js";

describe("BoundClient check and MCP tool control methods", () => {
	const baseUrl = "http://bound-client-checks-mcp.invalid";
	let originalFetch: typeof fetch;
	let mockFetch: ReturnType<typeof mock>;

	const checkEntry = {
		id: "chk-1",
		name: "disk-check",
		description: "Check disk usage",
		command: "df -h",
		interval_seconds: 300,
		timeout_seconds: 30,
		trigger_mode: "on_change" as const,
		last_output_hash: null,
		last_run_at: null,
		last_exit_code: null,
		last_error: null,
		last_fired_at: null,
		task_id: "task-1",
		thread_id: "thread-1",
		created_at: "2026-12-08T00:00:00Z",
		modified_at: "2026-12-08T00:00:00Z",
		prompt: "Inspect disk usage",
		model_hint: null,
		no_history: false,
		workspace: "ops",
		paused: false,
	};

	beforeAll(() => {
		originalFetch = global.fetch;
	});

	afterAll(() => {
		global.fetch = originalFetch;
	});

	beforeEach(() => {
		mockFetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify(checkEntry), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		global.fetch = mockFetch as unknown as typeof fetch;
	});

	it("listChecks fetches /api/checks", async () => {
		const client = new BoundClient(baseUrl);
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify([checkEntry]), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		const result = await client.listChecks();
		expect(result).toEqual([checkEntry]);
		expect((mockFetch.mock.calls[0] as [string])[0]).toBe(`${baseUrl}/api/checks`);
	});

	it("createCheck posts to /api/checks", async () => {
		const client = new BoundClient(baseUrl);
		const result = await client.createCheck({
			name: "disk-check",
			command: "df -h",
			interval_seconds: 300,
			workspace: "ops",
		});
		expect(result).toEqual(checkEntry);
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`${baseUrl}/api/checks`);
		expect(init.method).toBe("POST");
	});

	it("updateCheck patches /api/checks/:id", async () => {
		const client = new BoundClient(baseUrl);
		const result = await client.updateCheck("chk-1", { paused: true, workspace: null });
		expect(result).toEqual(checkEntry);
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`${baseUrl}/api/checks/chk-1`);
		expect(init.method).toBe("PATCH");
	});

	it("deleteCheck deletes /api/checks/:id", async () => {
		const client = new BoundClient(baseUrl);
		mockFetch.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
		await client.deleteCheck("chk-1");
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`${baseUrl}/api/checks/chk-1`);
		expect(init.method).toBe("DELETE");
	});

	it("runCheck posts to /api/checks/:id/run with default and explicit fire flag", async () => {
		const client = new BoundClient(baseUrl);
		const runResult = {
			exit_code: 0,
			stdout: "ok",
			stderr: "",
			changed: true,
			fired: false,
			duration_ms: 12,
		};
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify(runResult), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		expect(await client.runCheck("chk-1")).toEqual(runResult);
		expect(
			JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string),
		).toEqual({ fire: false });

		await client.runCheck("chk-1", { fire: true });
		expect(
			JSON.parse((mockFetch.mock.calls[1] as [string, RequestInit])[1].body as string),
		).toEqual({ fire: true });
	});

	it("getMcpToolCallCounts fetches /api/mcp/tool-calls", async () => {
		const client = new BoundClient(baseUrl);
		const payload = { counts: { github: { list_issues: 5 } } };
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify(payload), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		expect(await client.getMcpToolCallCounts()).toEqual(payload);
		expect((mockFetch.mock.calls[0] as [string])[0]).toBe(`${baseUrl}/api/mcp/tool-calls`);
	});

	it("setMcpToolEnabled puts /api/mcp/servers/:server/tools/:tool", async () => {
		const client = new BoundClient(baseUrl);
		const payload = {
			server: "github/main",
			tool: "delete repo",
			enabled: false,
			disabled_tools: ["delete repo"],
		};
		mockFetch.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify(payload), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		expect(await client.setMcpToolEnabled("github/main", "delete repo", false)).toEqual(payload);
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe(`${baseUrl}/api/mcp/servers/github%2Fmain/tools/delete%20repo`);
		expect(init.method).toBe("PUT");
		expect(JSON.parse(init.body as string)).toEqual({ enabled: false });
	});
});

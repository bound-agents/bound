import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { BoundApiError, BoundClient } from "../client.js";

describe("BoundClient admin endpoints", () => {
	const baseUrl = "http://bound-client-admin.invalid";
	let originalFetch: typeof fetch;
	let mockFetch: ReturnType<typeof mock>;
	let responseBody: unknown;

	const call = (index = 0) => mockFetch.mock.calls[index] as [string, RequestInit | undefined];
	const jsonBody = (index = 0) => JSON.parse(String(call(index)[1]?.body));
	const formBody = (index = 0) => call(index)[1]?.body as FormData;

	beforeAll(() => {
		originalFetch = global.fetch;
	});
	afterAll(() => {
		global.fetch = originalFetch;
	});
	beforeEach(() => {
		responseBody = { ok: true };
		mockFetch = mock(() =>
			Promise.resolve(
				new Response(JSON.stringify(responseBody), {
					headers: { "Content-Type": "application/json" },
				}),
			),
		);
		global.fetch = mockFetch as unknown as typeof fetch;
	});

	describe("credentials", () => {
		it("listCredentials fetches all credentials without a scope filter", async () => {
			await new BoundClient(baseUrl).listCredentials();
			expect(call()[0]).toBe(`${baseUrl}/api/credentials`);
		});

		it("listCredentials encodes the scope_type filter", async () => {
			await new BoundClient(baseUrl).listCredentials({ scopeType: "mcp_server" });
			expect(call()[0]).toBe(`${baseUrl}/api/credentials?scope_type=mcp_server`);
		});

		it("putCredential PUTs to the encoded id", async () => {
			await new BoundClient(baseUrl).putCredential("a/b", {
				kind: "api_key",
				scope_type: "backend",
				scope_id: "x",
				secret: "s",
			} as never);
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/credentials/a%2Fb`);
			expect(init?.method).toBe("PUT");
			expect(jsonBody().scope_id).toBe("x");
		});

		it("deleteCredential sends DELETE", async () => {
			await new BoundClient(baseUrl).deleteCredential("cred-1");
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/credentials/cred-1`);
			expect(init?.method).toBe("DELETE");
		});

		it("setCredentialOwner POSTs the target site id", async () => {
			await new BoundClient(baseUrl).setCredentialOwner("cred-1", "site-9");
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/credentials/cred-1/owner`);
			expect(init?.method).toBe("POST");
			expect(jsonBody()).toEqual({ target_site_id: "site-9" });
		});

		it("rotateCredentialKey POSTs to rotate-key", async () => {
			await new BoundClient(baseUrl).rotateCredentialKey();
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/credentials/rotate-key`);
			expect(init?.method).toBe("POST");
		});

		it("pruneCredentialKeys sends an empty body without a key id", async () => {
			await new BoundClient(baseUrl).pruneCredentialKeys();
			expect(call()[0]).toBe(`${baseUrl}/api/credentials/prune-keys`);
			expect(jsonBody()).toEqual({});
		});

		it("pruneCredentialKeys sends key_id when given", async () => {
			await new BoundClient(baseUrl).pruneCredentialKeys("key-2");
			expect(jsonBody()).toEqual({ key_id: "key-2" });
		});
	});

	describe("remote MCP servers", () => {
		it("listRemoteMcpServers fetches /api/mcp/remote", async () => {
			await new BoundClient(baseUrl).listRemoteMcpServers();
			expect(call()[0]).toBe(`${baseUrl}/api/mcp/remote`);
		});

		it("putRemoteMcpServer PUTs the input to the encoded name", async () => {
			await new BoundClient(baseUrl).putRemoteMcpServer("my server", {
				url: "https://mcp.example/mcp",
			} as never);
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/mcp/remote/my%20server`);
			expect(init?.method).toBe("PUT");
			expect(jsonBody()).toEqual({ url: "https://mcp.example/mcp" });
		});

		it("deleteRemoteMcpServer sends DELETE", async () => {
			await new BoundClient(baseUrl).deleteRemoteMcpServer("sentry");
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/mcp/remote/sentry`);
			expect(init?.method).toBe("DELETE");
		});
	});

	describe("BMS MCP bundles (#589)", () => {
		const bundle = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])]);

		it("inspectBmsMcpBundle posts the bundle and optional name as multipart", async () => {
			await new BoundClient(baseUrl).inspectBmsMcpBundle(bundle, "srv.zip", "srv");
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/mcp/bms/bundle/inspect`);
			expect(init?.method).toBe("POST");
			const form = formBody();
			expect((form.get("bundle") as File).name).toBe("srv.zip");
			expect(form.get("name")).toBe("srv");
		});

		it("inspectBmsMcpBundle omits name when not given", async () => {
			await new BoundClient(baseUrl).inspectBmsMcpBundle(bundle, "srv.mcpb");
			expect(formBody().has("name")).toBe(false);
		});

		it("uploadBmsMcpBundle sends only the bundle by default", async () => {
			await new BoundClient(baseUrl).uploadBmsMcpBundle(bundle, "srv.zip");
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/mcp/bms/bundle`);
			expect(init?.method).toBe("POST");
			const keys = [...formBody().keys()];
			expect(keys).toEqual(["bundle"]);
		});

		it("uploadBmsMcpBundle serializes every launch override", async () => {
			await new BoundClient(baseUrl).uploadBmsMcpBundle(bundle, "srv.zip", {
				name: "srv",
				command: "node",
				args: ["index.js", "--stdio"],
				env: { TOKEN: "t" },
				runtimes: ["bun"],
				network: "allow",
				replace: true,
			});
			const form = formBody();
			expect(form.get("name")).toBe("srv");
			expect(form.get("command")).toBe("node");
			expect(JSON.parse(String(form.get("args")))).toEqual(["index.js", "--stdio"]);
			expect(JSON.parse(String(form.get("env")))).toEqual({ TOKEN: "t" });
			expect(form.get("runtimes")).toBe('["bun"]');
			expect(form.get("network")).toBe("allow");
			expect(form.get("replace")).toBe("true");
		});
	});

	describe("threads, files, and routing", () => {
		it("listChildThreads unwraps the children array", async () => {
			responseBody = { children: [{ id: "child-1" }] };
			const children = await new BoundClient(baseUrl).listChildThreads("t-1");
			expect(call()[0]).toBe(`${baseUrl}/api/threads/t-1/children`);
			expect(children).toEqual([{ id: "child-1" }] as never);
		});

		it("downloadFileById returns the raw bytes", async () => {
			mockFetch.mockImplementationOnce(() =>
				Promise.resolve(new Response(new Uint8Array([1, 2, 3]))),
			);
			const bytes = await new BoundClient(baseUrl).downloadFileById("file 1");
			expect(call()[0]).toBe(`${baseUrl}/api/files/download?id=file%201`);
			expect([...bytes]).toEqual([1, 2, 3]);
		});

		it("downloadFileById surfaces the JSON error body", async () => {
			mockFetch.mockImplementationOnce(() =>
				Promise.resolve(
					new Response(JSON.stringify({ error: "not found" }), {
						status: 404,
						headers: { "Content-Type": "application/json" },
					}),
				),
			);
			const err = await new BoundClient(baseUrl).downloadFileById("x").catch((e: unknown) => e);
			expect(err).toBeInstanceOf(BoundApiError);
			expect((err as BoundApiError).message).toBe("not found");
			expect((err as BoundApiError).status).toBe(404);
		});

		it("downloadFileById falls back to the HTTP status when the error body is not JSON", async () => {
			mockFetch.mockImplementationOnce(() =>
				Promise.resolve(new Response("gateway down", { status: 502 })),
			);
			const err = await new BoundClient(baseUrl).downloadFileById("x").catch((e: unknown) => e);
			expect((err as BoundApiError).message).toBe("HTTP 502");
		});

		it("getModelReferences fetches /api/routing/references", async () => {
			await new BoundClient(baseUrl).getModelReferences();
			expect(call()[0]).toBe(`${baseUrl}/api/routing/references`);
		});

		it("getRollout fetches /api/rollout", async () => {
			await new BoundClient(baseUrl).getRollout();
			expect(call()[0]).toBe(`${baseUrl}/api/rollout`);
		});

		it("rollout mutations carry the rollout control header", async () => {
			const client = new BoundClient(baseUrl);
			await client.setRollout({ version: "0.0.300" });
			await client.resumeRollout();
			await client.clearRollout();
			await client.setClusterDevMode(true);
			const headers = (index: number) => (call(index)[1]?.headers ?? {}) as Record<string, string>;
			for (const index of [0, 1, 2, 3]) {
				expect(headers(index)["x-bound-rollout-control"]).toBe("1");
			}
			expect(headers(0)["Content-Type"]).toBe("application/json");
			expect(call(3)[1]?.method).toBe("PUT");
			expect(jsonBody(3)).toEqual({ enabled: true });
		});

		it("setMcpServerEnabled PUTs the enabled flag", async () => {
			await new BoundClient(baseUrl).setMcpServerEnabled("git hub", false);
			const [url, init] = call();
			expect(url).toBe(`${baseUrl}/api/mcp/servers/git%20hub/enabled`);
			expect(init?.method).toBe("PUT");
			expect(jsonBody()).toEqual({ enabled: false });
		});
	});
});

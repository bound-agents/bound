import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

type McpServerHost = {
	site_id: string;
	host_name: string;
	online_at: string | null;
	has_capability_data: boolean;
};

type McpServer = {
	name: string;
	hosts: McpServerHost[];
	serverInfo?: {
		name?: string;
		title?: string;
		version?: string;
		description?: string;
		instructions?: string;
	};
	tools: Array<{
		name: string;
		description?: string;
		annotations: Record<string, boolean>;
		uiResourceUri?: string;
	}>;
	prompts?: Array<{ name: string; description?: string }>;
	resources?: Array<{ uri: string; name?: string; description?: string; mimeType?: string }>;
	divergence: Array<{ field: string; message: string }>;
};

const host = (over: Partial<McpServerHost> = {}): McpServerHost => ({
	site_id: "site-a",
	host_name: "alpha",
	online_at: "2026-11-19T00:00:00.000Z",
	has_capability_data: true,
	...over,
});

const server = (over: Partial<McpServer> = {}): McpServer => ({
	name: "github",
	hosts: [host()],
	tools: [],
	divergence: [],
	...over,
});

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

async function mountView(
	servers: McpServer[],
	challenges: {
		servers?: Record<
			string,
			{
				challengeId: string;
				serverName: string;
				scopeDemand: string;
				failureReason: string | null;
				status: string;
			}
		>;
		loopback?: boolean;
		canResolve?: boolean;
		remote?: unknown[];
	} = {},
) {
	dom = installDom();
	dom.route("GET", "/api/mcp/servers", () => ({ servers }));
	dom.route("GET", "/api/mcp/remote", () => ({ servers: challenges.remote ?? [] }));
	dom.route("GET", "/api/mcp-challenges/by-server", () => ({
		servers: challenges.servers ?? {},
		loopback: challenges.loopback ?? false,
		canResolve: challenges.canResolve ?? false,
	}));
	const Component = (await import("../../views/McpServersView.svelte")).default;
	const mounted = await dom.mount(Component, {});
	await dom.settle();
	return mounted;
}

describe("McpServersView", () => {
	it("renders the loading state before data arrives, then the empty state", async () => {
		dom = installDom();
		// Hold the servers response so the loading state is observable.
		let release: (() => void) | null = null;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		dom.route("GET", "/api/mcp/servers", async () => {
			await gate;
			return { servers: [] };
		});
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: {},
			loopback: false,
			canResolve: false,
		}));
		const Component = (await import("../../views/McpServersView.svelte")).default;
		const { target } = await dom.mount(Component, {});
		expect(target.textContent).toContain("Loading MCP servers…");
		release?.();
		await dom.settle();
		expect(target.textContent).toContain("No MCP servers connected anywhere in the cluster.");
	});

	it("lists servers with a capability summary and host count", async () => {
		const { target } = await mountView([
			server({
				name: "github",
				serverInfo: { name: "github", version: "1.2.0" },
				tools: [{ name: "search", annotations: {} }],
				prompts: [{ name: "p1" }],
				resources: [],
				hosts: [host(), host({ site_id: "site-b", host_name: "beta" })],
			}),
		]);
		expect(target.textContent).toContain("github");
		expect(target.textContent).toContain("1.2.0");
		// hasCapabilityData true (serverInfo present): "1 tool · 1 prompt · 0 resources · 2 hosts"
		expect(target.textContent).toContain("1 tool");
		expect(target.textContent).toContain("1 prompt");
		expect(target.textContent).toContain("0 resources");
		expect(target.textContent).toContain("2 hosts");
	});

	it("summarizes an annotated-only (partial inventory) server differently", async () => {
		const { target } = await mountView([
			server({
				name: "legacy",
				// No serverInfo/prompts/resources => hasCapabilityData false.
				tools: [
					{ name: "a", annotations: { readOnlyHint: true } },
					{ name: "b", annotations: {} },
				],
				hosts: [host({ has_capability_data: false })],
			}),
		]);
		expect(target.textContent).toContain("2 annotated tools");
		expect(target.textContent).toContain("1 host");
	});

	it("summarizes a server with no capability data and no tools", async () => {
		const { target } = await mountView([
			server({ name: "blank", tools: [], hosts: [host({ has_capability_data: false })] }),
		]);
		expect(target.textContent).toContain("no capability data");
	});

	it("expands and collapses a server's detail on row click", async () => {
		const { target } = await mountView([
			server({
				name: "github",
				serverInfo: {
					name: "github",
					title: "GitHub",
					version: "1.0",
					description: "Git host",
					instructions: "Be careful",
				},
				tools: [
					{ name: "search", description: "Search repos", annotations: { readOnlyHint: true } },
				],
				prompts: [{ name: "summarize", description: "Summarize a PR" }],
				resources: [
					{ uri: "repo://x", name: "repo", description: "A repo", mimeType: "text/plain" },
				],
			}),
		]);
		const row = target.querySelector("button.server-row");
		expect(row).toBeTruthy();
		// Detail hidden initially.
		expect(target.textContent).not.toContain("Available on");

		await dom?.fire(row as Element, "click");
		expect(target.textContent).toContain("Available on");
		expect(target.textContent).toContain("Tools");
		expect(target.textContent).toContain("search");
		expect(target.textContent).toContain("Search repos");
		expect(target.textContent).toContain("read-only");
		expect(target.textContent).toContain("Prompts");
		expect(target.textContent).toContain("summarize");
		expect(target.textContent).toContain("Resources");
		expect(target.textContent).toContain("repo://x");
		// serverInfo block.
		expect(target.textContent).toContain("GitHub");
		expect(target.textContent).toContain("Git host");
		expect(target.textContent).toContain("Instructions to agents");

		// Collapse again.
		await dom?.fire(row as Element, "click");
		expect(target.textContent).not.toContain("Available on");
	});

	it("renders all annotation chip polarities", async () => {
		const { target } = await mountView([
			server({
				name: "tools",
				serverInfo: { name: "tools" },
				tools: [
					{
						name: "writer",
						annotations: {
							readOnlyHint: false,
							destructiveHint: true,
							idempotentHint: false,
						},
					},
					{
						name: "reader",
						annotations: {
							readOnlyHint: true,
							destructiveHint: false,
							idempotentHint: true,
						},
						uiResourceUri: "ui://panel",
					},
				],
				prompts: [],
				resources: [],
			}),
		]);
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		const text = target.textContent ?? "";
		expect(text).toContain("writes");
		expect(text).toContain("destructive");
		expect(text).toContain("non-idempotent");
		expect(text).toContain("read-only");
		expect(text).toContain("non-destructive");
		expect(text).toContain("idempotent");
		expect(text).toContain("MCP App");
	});

	it("shows divergence warnings and badge", async () => {
		const { target } = await mountView([
			server({
				name: "diverge",
				serverInfo: { name: "diverge" },
				tools: [],
				prompts: [],
				resources: [],
				divergence: [{ field: "tools", message: "alpha has 3, beta has 2" }],
			}),
		]);
		expect(target.textContent).toContain("divergent");
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		expect(target.textContent).toContain("Divergence warnings");
		expect(target.textContent).toContain("alpha has 3, beta has 2");
	});

	it("renders partial-inventory host chips with the explanatory note", async () => {
		const { target } = await mountView([
			server({
				name: "mixed",
				tools: [{ name: "a", annotations: {} }],
				hosts: [
					host({ site_id: "s1", host_name: "current" }),
					host({ site_id: "s2", host_name: "old", has_capability_data: false, online_at: null }),
				],
			}),
		]);
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		expect(target.textContent).toContain("current");
		expect(target.textContent).toContain("old");
		expect(target.textContent).toContain("partial inventory");
		expect(target.textContent).toContain("Hosts with partial inventory run an older build");
		const partialChip = target.querySelector(".host-chip.partial");
		expect(partialChip).toBeTruthy();
		expect(partialChip?.getAttribute("title")).toBe("never seen");
	});

	it("shows the no-tools states for both capability-present and legacy servers", async () => {
		const { target } = await mountView([
			server({
				name: "full-empty",
				serverInfo: { name: "full-empty" },
				tools: [],
				prompts: [],
				resources: [],
			}),
			server({ name: "legacy-empty", tools: [], hosts: [host({ has_capability_data: false })] }),
		]);
		const rows = target.querySelectorAll("button.server-row");
		await dom?.fire(rows[0] as Element, "click");
		expect(target.textContent).toContain("This server exposes no tools.");
		await dom?.fire(rows[1] as Element, "click");
		expect(target.textContent).toContain("No capability data available");
	});

	it("surfaces a pending authorization badge and CLI affordance when not resolvable", async () => {
		const { target } = await mountView(
			[
				server({
					name: "needs-auth",
					serverInfo: { name: "needs-auth" },
					tools: [],
					prompts: [],
					resources: [],
				}),
			],
			{
				servers: {
					"needs-auth": {
						challengeId: "chal-1",
						serverName: "needs-auth",
						scopeDemand: "repo read",
						failureReason: null,
						status: "pending",
					},
				},
				loopback: false,
				canResolve: false,
			},
		);
		expect(target.textContent).toContain("needs authorization");
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		expect(target.textContent).toContain("This server needs authorization");
		expect(target.textContent).toContain("repo read");
		expect(target.textContent).toContain("bound login --challenge chal-1");
	});

	it("claims a loopback challenge and opens the authorize URL", async () => {
		dom = installDom();
		dom.route("GET", "/api/mcp/servers", () => ({
			servers: [
				server({
					name: "needs-auth",
					serverInfo: { name: "needs-auth" },
					tools: [],
					prompts: [],
					resources: [],
				}),
			],
		}));
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: {
				"needs-auth": {
					challengeId: "chal-1",
					serverName: "needs-auth",
					scopeDemand: "repo read",
					failureReason: null,
					status: "pending",
				},
			},
			loopback: true,
			canResolve: true,
		}));
		dom.route("POST", "/api/mcp-challenges/chal-1/claim", () => ({
			authorizeUrl: "https://example.test/authorize?x=1",
		}));
		const opened: Array<[string, string, string]> = [];
		dom.window.open = ((url: string, target?: string, features?: string) => {
			opened.push([url, target ?? "", features ?? ""]);
			return null;
		}) as typeof window.open;
		const Component = (await import("../../views/McpServersView.svelte")).default;
		const { target } = await dom.mount(Component, {});
		await dom.settle();
		await dom.fire(target.querySelector("button.server-row") as Element, "click");

		const authButton = target.querySelector("button.auth-button");
		expect(authButton?.textContent).toContain("Authorize");
		await dom.fire(authButton as Element, "click");

		const claim = dom.requests.find((r) => r.method === "POST" && r.path.includes("/claim"));
		expect(claim).toBeTruthy();
		expect(opened).toHaveLength(1);
		expect(opened[0][0]).toBe("https://example.test/authorize?x=1");
		expect(opened[0][1]).toBe("_blank");
	});

	it("shows a claim error when the claim call fails", async () => {
		dom = installDom();
		dom.route("GET", "/api/mcp/servers", () => ({
			servers: [
				server({
					name: "needs-auth",
					serverInfo: { name: "needs-auth" },
					tools: [],
					prompts: [],
					resources: [],
				}),
			],
		}));
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: {
				"needs-auth": {
					challengeId: "chal-err",
					serverName: "needs-auth",
					scopeDemand: "repo read",
					failureReason: null,
					status: "pending",
				},
			},
			loopback: true,
			canResolve: true,
		}));
		dom.route(
			"POST",
			"/api/mcp-challenges/chal-err/claim",
			() =>
				new Response(JSON.stringify({ error: "device offline" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				}),
		);
		const Component = (await import("../../views/McpServersView.svelte")).default;
		const { target } = await dom.mount(Component, {});
		await dom.settle();
		await dom.fire(target.querySelector("button.server-row") as Element, "click");
		await dom.fire(target.querySelector("button.auth-button") as Element, "click");
		expect(target.textContent).toContain("device offline");
	});

	it("renders a failed authorization badge and the failure reason", async () => {
		const { target } = await mountView(
			[
				server({
					name: "bad-auth",
					serverInfo: { name: "bad-auth" },
					tools: [],
					prompts: [],
					resources: [],
				}),
			],
			{
				servers: {
					"bad-auth": {
						challengeId: "chal-2",
						serverName: "bad-auth",
						scopeDemand: "",
						failureReason: "token exchange rejected",
						status: "failed",
					},
				},
			},
		);
		expect(target.textContent).toContain("authorization failed");
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		expect(target.textContent).toContain("The last authorization attempt failed");
		expect(target.textContent).toContain("token exchange rejected");
	});
});

describe("McpServersView cluster registrations (#492)", () => {
	const linearRemote = {
		name: "linear",
		transport: "http",
		url: "https://mcp.linear.app/mcp",
		has_headers: true,
		has_client_secret: false,
		modified_at: "2026-12-08T00:00:00.000Z",
	};

	function mountWithRoutes(
		servers: McpServer[],
		remote: unknown[],
		extra: (d: ReturnType<typeof installDom>) => void = () => {},
	) {
		dom = installDom();
		dom.route("GET", "/api/mcp/servers", () => ({ servers }));
		dom.route("GET", "/api/mcp/remote", () => ({ servers: remote }));
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: {},
			loopback: false,
			canResolve: false,
		}));
		extra(dom);
		return (async () => {
			const Component = (await import("../../views/McpServersView.svelte")).default;
			const mounted = await (dom as ReturnType<typeof installDom>).mount(Component, {});
			await dom?.settle();
			return mounted;
		})();
	}

	const buttonByText = (root: Element, text: string) =>
		[...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as Element;

	it("lists every server once in the unified accordion with a cluster badge", async () => {
		const { target } = await mountView(
			[server({ name: "linear", source: "cluster" } as McpServer), server({ name: "local-one" })],
			{ remote: [linearRemote] },
		);
		// No separate registration box; one row per server.
		expect(target.querySelector("section.remote")).toBeNull();
		const rows = [...target.querySelectorAll("button.server-row")];
		expect(rows).toHaveLength(2);
		expect(target.querySelectorAll(".cluster-badge")).toHaveLength(1);
		expect(target.querySelector(".ticket-tab")?.textContent).toContain("2");

		// The cluster bar lives inside the expanded detail.
		expect(target.textContent).not.toContain("https://mcp.linear.app/mcp");
		await dom?.fire(rows[0], "click");
		const bar = target.querySelector('[data-testid="cluster-bar"]');
		expect(bar?.textContent).toContain("https://mcp.linear.app/mcp");
		expect(bar?.textContent).toContain("static headers");
		expect(bar?.textContent).toContain("Edit");
		expect(bar?.textContent).toContain("Remove");
	});

	it("shows a registered server that no host has connected yet", async () => {
		const { target } = await mountView([], {
			remote: [{ ...linearRemote, has_headers: false }],
		});
		const rows = target.querySelectorAll("button.server-row");
		expect(rows).toHaveLength(1);
		expect(target.textContent).toContain("not connected yet");
		await dom?.fire(rows[0] as Element, "click");
		expect(target.querySelector('[data-testid="no-hosts-note"]')).toBeTruthy();
		expect(target.textContent).toContain("automatic (OAuth discovered on demand)");
	});

	it("registers a server with only Name + URL in Automatic mode", async () => {
		const { target } = await mountWithRoutes([], [], (d) =>
			d.route("PUT", "/api/mcp/remote/notion", () => ({
				server: { ...linearRemote, name: "notion", has_headers: false },
			})),
		);
		await dom?.fire(buttonByText(target, "Add server"), "click");
		const modal = document.querySelector(".modal") as Element;
		expect(modal).toBeTruthy();
		expect(modal.textContent).toContain("Bound discovers it automatically");
		expect((modal.querySelector('select[name="authMode"]') as HTMLSelectElement).value).toBe(
			"auto",
		);
		// Advanced tool controls are collapsed by default.
		expect((modal.querySelector("details.advanced") as HTMLDetailsElement).open).toBe(false);
		await dom?.type(modal.querySelector('input[name="name"]') as Element, "notion");
		await dom?.type(
			modal.querySelector('input[name="url"]') as Element,
			"https://mcp.notion.com/mcp",
		);
		await dom?.fire(modal.querySelector("form.remote-form") as Element, "submit");

		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.path).toBe("/api/mcp/remote/notion");
		expect(put?.body).toEqual({ transport: "http", url: "https://mcp.notion.com/mcp" });
		expect(document.querySelector(".modal")).toBeNull();
	});

	it("registers sealed static headers from structured key-value rows", async () => {
		const { target } = await mountWithRoutes([], [], (d) =>
			d.route("PUT", "/api/mcp/remote/sentry", () => ({
				server: { ...linearRemote, name: "sentry" },
			})),
		);
		await dom?.fire(buttonByText(target, "Add server"), "click");
		const modal = document.querySelector(".modal") as Element;
		await dom?.type(modal.querySelector('input[name="name"]') as Element, "sentry");
		await dom?.type(
			modal.querySelector('input[name="url"]') as Element,
			"https://mcp.sentry.dev/mcp",
		);
		await dom?.type(modal.querySelector('select[name="authMode"]') as Element, "headers");
		await dom?.type(modal.querySelector('input[name="headerKey"]') as Element, "Authorization");
		await dom?.type(modal.querySelector('input[name="headerValue"]') as Element, "Bearer t0k");
		await dom?.fire(buttonByText(modal, "Add header"), "click");
		const keys = modal.querySelectorAll('input[name="headerKey"]');
		const values = modal.querySelectorAll('input[name="headerValue"]');
		expect(keys).toHaveLength(2);
		await dom?.type(keys[1] as Element, "X-Team");
		await dom?.type(values[1] as Element, "core");
		await dom?.fire(modal.querySelector("form.remote-form") as Element, "submit");

		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({
			transport: "http",
			url: "https://mcp.sentry.dev/mcp",
			headers: { Authorization: "Bearer t0k", "X-Team": "core" },
		});
		expect(target.textContent).not.toContain("t0k");
	});

	it("rejects a header row missing its value before sending anything", async () => {
		const { target } = await mountView([]);
		await dom?.fire(buttonByText(target, "Add server"), "click");
		const modal = document.querySelector(".modal") as Element;
		await dom?.type(modal.querySelector('input[name="name"]') as Element, "x");
		await dom?.type(modal.querySelector('input[name="url"]') as Element, "https://x.test/mcp");
		await dom?.type(modal.querySelector('select[name="authMode"]') as Element, "headers");
		await dom?.type(modal.querySelector('input[name="headerKey"]') as Element, "Authorization");
		await dom?.fire(modal.querySelector("form.remote-form") as Element, "submit");
		expect(modal.textContent).toContain("Each header needs both a name and a value");
		expect(dom?.requests.some((r) => r.method === "PUT")).toBe(false);
	});

	it("edits a registration, keeping stored headers when rows stay blank", async () => {
		const { target } = await mountWithRoutes(
			[server({ name: "linear", source: "cluster" } as McpServer)],
			[{ ...linearRemote, allow_tools: ["search"] }],
			(d) => d.route("PUT", "/api/mcp/remote/linear", () => ({ server: linearRemote })),
		);
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		await dom?.fire(buttonByText(target, "Edit"), "click");
		const modal = document.querySelector(".modal") as Element;
		expect((modal.querySelector('input[name="name"]') as HTMLInputElement).disabled).toBe(true);
		expect((modal.querySelector('select[name="authMode"]') as HTMLSelectElement).value).toBe(
			"headers",
		);
		expect(
			(modal.querySelector('input[name="headerValue"]') as HTMLInputElement).placeholder,
		).toContain("Stored");
		await dom?.fire(modal.querySelector("form.remote-form") as Element, "submit");
		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.body).toEqual({
			transport: "http",
			url: "https://mcp.linear.app/mcp",
			allow_tools: ["search"],
		});
	});

	it("removes a registration through DELETE /api/mcp/remote/:name", async () => {
		const { target } = await mountWithRoutes(
			[server({ name: "linear", source: "cluster" } as McpServer)],
			[linearRemote],
			(d) => d.route("DELETE", "/api/mcp/remote/linear", () => ({ deleted: true, name: "linear" })),
		);
		(dom as ReturnType<typeof installDom>).window.confirm = () => true;
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		await dom?.fire(buttonByText(target, "Remove"), "click");
		const del = dom?.requests.find((r) => r.method === "DELETE");
		expect(del?.path).toBe("/api/mcp/remote/linear");
	});

	it("drops a removed registration from the list before hosts republish their inventory (#593)", async () => {
		// The inventory route keeps listing the server, as it does until each host reloads.
		const { target } = await mountWithRoutes(
			[server({ name: "linear", source: "cluster" } as McpServer), server({ name: "local-one" })],
			[linearRemote],
			(d) => d.route("DELETE", "/api/mcp/remote/linear", () => ({ deleted: true, name: "linear" })),
		);
		const d = dom as ReturnType<typeof installDom>;
		d.window.confirm = () => true;
		d.route("GET", "/api/mcp/remote", () => ({ servers: [] }));
		expect(target.querySelectorAll("button.server-row")).toHaveLength(2);
		await d.fire(target.querySelector("button.server-row") as Element, "click");
		await d.fire(buttonByText(target, "Remove"), "click");
		await d.settle();
		const rows = [...target.querySelectorAll("button.server-row")];
		expect(rows).toHaveLength(1);
		expect(rows[0].textContent).toContain("local-one");
		expect(target.textContent).not.toContain("https://mcp.linear.app/mcp");
		expect(target.querySelector(".ticket-tab")?.textContent).toContain("1");
	});

	it("drops a removed BMS server from the list immediately (#593)", async () => {
		const { target } = await mountWithRoutes(
			[server({ name: "files", source: "bms" } as McpServer)],
			[],
			(d) => {
				d.route("GET", "/api/mcp/bms", () => ({
					servers: [
						{
							name: "files",
							command: "node",
							args: ["server.js"],
							cwd: "/home/user/mcp-servers/files",
							network: "deny",
							env_keys: [],
							connection: "connected",
						},
					],
				}));
				d.route("DELETE", "/api/mcp/bms/files", () => ({ deleted: true, name: "files" }));
			},
		);
		const d = dom as ReturnType<typeof installDom>;
		d.window.confirm = () => true;
		d.route("GET", "/api/mcp/bms", () => ({ servers: [] }));
		await d.fire(target.querySelector("button.server-row") as Element, "click");
		await d.fire(buttonByText(target, "Remove"), "click");
		await d.settle();
		expect(d.requests.find((r) => r.method === "DELETE")?.path).toBe("/api/mcp/bms/files");
		expect(target.querySelectorAll("button.server-row")).toHaveLength(0);
	});

	it("uploads a BMS bundle, pre-filling launch fields from its manifest (#589)", async () => {
		const { target } = await mountWithRoutes([], [], (d) => {
			d.route("GET", "/api/mcp/bms", () => ({ servers: [] }));
			d.route("POST", "/api/mcp/bms/bundle/inspect", () => ({
				name: "files",
				manifest: {
					name: "files",
					command: "node",
					args: ["/home/user/mcp-servers/files/server/index.js"],
					env: { MODE: "ro" },
					runtimes: ["bun"],
				},
				files: 2,
				total_bytes: 10,
				stripped_prefix: "files-1.0",
				warnings: [],
				exists: false,
			}));
			d.route("POST", "/api/mcp/bms/bundle", () => ({
				server: { name: "files" },
				files: 2,
				stripped_prefix: "files-1.0",
				warnings: [],
			}));
		});
		const d = dom as ReturnType<typeof installDom>;
		await d.fire(buttonByText(target, "Upload BMS bundle"), "click");
		const modal = document.querySelector('[aria-label="Upload BMS server bundle"]') as Element;
		const input = modal.querySelector('input[name="bundle"]') as HTMLInputElement;
		Object.defineProperty(input, "files", {
			value: [new File([new Uint8Array([80, 75, 5, 6])], "files.mcpb")],
		});
		await d.fire(input, "change");
		await d.settle();

		expect(d.requests.some((r) => r.path === "/api/mcp/bms/bundle/inspect")).toBe(true);
		expect((modal.querySelector('input[name="bundleName"]') as HTMLInputElement).value).toBe(
			"files",
		);
		expect((modal.querySelector('input[name="bundleCommand"]') as HTMLInputElement).value).toBe(
			"node",
		);
		expect((modal.querySelector('select[name="bundleNetwork"]') as HTMLSelectElement).value).toBe(
			"deny",
		);
		expect(modal.querySelector('[data-testid="bundle-preview"]')?.textContent).toContain(
			"files-1.0/",
		);

		const runtimes = modal.querySelector('input[name="bundleRuntimes"]') as HTMLInputElement;
		expect(runtimes.value).toBe("bun");
		runtimes.value = "";
		await d.fire(runtimes, "input");
		await d.fire(modal.querySelector("form.bundle-form") as Element, "submit");
		await d.settle();
		const upload = d.requests.find((r) => r.method === "POST" && r.path === "/api/mcp/bms/bundle");
		expect(upload?.body).toBeInstanceOf(FormData);
		const body = upload?.body as FormData;
		expect(body.get("name")).toBe("files");
		expect(body.get("command")).toBe("node");
		expect(JSON.parse(String(body.get("args")))).toEqual([
			"/home/user/mcp-servers/files/server/index.js",
		]);
		expect(JSON.parse(String(body.get("env")))).toEqual({ MODE: "ro" });
		expect(body.get("network")).toBe("deny");
		expect(body.get("runtimes")).toBe("[]");
		expect(document.querySelector('[aria-label="Upload BMS server bundle"]')).toBeNull();
	});

	it("shows the server's reason when a bundle upload is rejected (#589)", async () => {
		const { target } = await mountWithRoutes([], [], (d) => {
			d.route("GET", "/api/mcp/bms", () => ({ servers: [] }));
			d.route(
				"POST",
				"/api/mcp/bms/bundle/inspect",
				() =>
					new Response(
						JSON.stringify({
							error: "invalid_bundle",
							details: "Symlinks are not allowed: link",
						}),
						{ status: 400, headers: { "content-type": "application/json" } },
					),
			);
		});
		const d = dom as ReturnType<typeof installDom>;
		await d.fire(buttonByText(target, "Upload BMS bundle"), "click");
		const modal = document.querySelector('[aria-label="Upload BMS server bundle"]') as Element;
		const input = modal.querySelector('input[name="bundle"]') as HTMLInputElement;
		Object.defineProperty(input, "files", { value: [new File(["x"], "bad.zip")] });
		await d.fire(input, "change");
		await d.settle();
		expect(modal.querySelector(".form-error")?.textContent).toContain("Symlinks are not allowed");
	});

	it("shows syncing instead of divergent for a freshly updated registration", async () => {
		const { target } = await mountView(
			[
				server({
					name: "linear",
					source: "cluster",
					divergence: [{ field: "tools", message: "alpha has 3, beta has 2" }],
				} as McpServer),
			],
			{ remote: [{ ...linearRemote, modified_at: new Date().toISOString() }] },
		);
		const badge = target.querySelector(".syncing-badge");
		expect(badge?.textContent).toContain("syncing");
		expect(badge?.getAttribute("title")).toBe(
			"Configuration updated recently; hosts are still reconnecting.",
		);
		expect(target.querySelector(".divergence-badge")).toBeNull();
		expect(target.textContent).not.toContain("⚠ divergent");
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		const note = target.querySelector('[data-testid="syncing-note"]');
		expect(note?.textContent).toContain("Propagating updated configuration across cluster hosts");
	});

	it("keeps the divergent badge once the propagation window has passed", async () => {
		const { target } = await mountView(
			[
				server({
					name: "linear",
					source: "cluster",
					divergence: [{ field: "tools", message: "alpha has 3, beta has 2" }],
				} as McpServer),
			],
			{ remote: [{ ...linearRemote, modified_at: new Date(Date.now() - 120_000).toISOString() }] },
		);
		expect(target.querySelector(".syncing-badge")).toBeNull();
		expect(target.textContent).toContain("⚠ divergent");
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		expect(target.querySelector('[data-testid="syncing-note"]')).toBeNull();
		expect(target.textContent).toContain("Divergence warnings");
	});

	it("marks a server as propagating immediately after saving an edit", async () => {
		const { target } = await mountWithRoutes(
			[server({ name: "linear", source: "cluster" } as McpServer)],
			[linearRemote],
			(d) => d.route("PUT", "/api/mcp/remote/linear", () => ({ server: linearRemote })),
		);
		expect(target.querySelector(".syncing-badge")).toBeNull();
		await dom?.fire(target.querySelector("button.server-row") as Element, "click");
		await dom?.fire(buttonByText(target, "Edit"), "click");
		const modal = document.querySelector(".modal") as Element;
		await dom?.fire(modal.querySelector("form.remote-form") as Element, "submit");
		await dom?.settle();
		expect(target.querySelector(".syncing-badge")?.textContent).toContain("syncing");
		expect(target.querySelector('[data-testid="syncing-note"]')).toBeTruthy();
	});

	it("shows syncing and connecting… after a pending OAuth challenge resolves while no host has connected", async () => {
		dom = installDom();
		let challengeServers: Record<string, unknown> = {
			linear: {
				challengeId: "chal-1",
				serverName: "linear",
				scopeDemand: "",
				failureReason: null,
				status: "pending",
			},
		};
		const staleRemote = {
			...linearRemote,
			has_headers: false,
			modified_at: new Date(Date.now() - 120_000).toISOString(),
		};
		dom.route("GET", "/api/mcp/servers", () => ({ servers: [] }));
		dom.route("GET", "/api/mcp/remote", () => ({ servers: [staleRemote] }));
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: challengeServers,
			loopback: false,
			canResolve: false,
		}));
		const { client } = await import("../../lib/bound");
		const Component = (await import("../../views/McpServersView.svelte")).default;
		const { target } = await dom.mount(Component, {});
		await dom.settle();
		expect(target.textContent).toContain("needs authorization");
		expect(target.textContent).toContain("not connected yet");
		expect(target.querySelector(".syncing-badge")).toBeNull();

		challengeServers = {};
		(client as unknown as { emit: (event: string, data: unknown) => void }).emit(
			"mcp_challenges:updated",
			{},
		);
		await dom.settle();
		expect(target.textContent).not.toContain("needs authorization");
		expect(target.querySelector(".syncing-badge")?.textContent).toContain("syncing");
		expect(target.textContent).toContain("connecting…");
		expect(target.textContent).not.toContain("not connected yet");
	});
});

describe("McpServersView tool call counts and toggles (#512, #513)", () => {
	async function mountTools(
		tools: McpServer["tools"],
		counts: Record<string, Record<string, number>>,
		putHandler?: (body: unknown) => unknown,
	) {
		dom = installDom();
		dom.route("GET", "/api/mcp/servers", () => ({ servers: [server({ tools })] }));
		dom.route("GET", "/api/mcp/remote", () => ({ servers: [] }));
		dom.route("GET", "/api/mcp/tool-calls", () => ({ counts }));
		dom.route("GET", "/api/mcp-challenges/by-server", () => ({
			servers: {},
			loopback: false,
			canResolve: false,
		}));
		if (putHandler) {
			dom.route("PUT", /^\/api\/mcp\/servers\/github\/tools\//, ({ body }: { body: unknown }) =>
				putHandler(body),
			);
		}
		const Component = (await import("../../views/McpServersView.svelte")).default;
		const mounted = await dom.mount(Component, {});
		await dom.settle();
		await dom.fire(mounted.target.querySelector("button.server-row") as Element, "click");
		await dom.settle();
		return mounted;
	}

	it("shows a tabular call count under each tool, zero when never called", async () => {
		const { target } = await mountTools(
			[
				{ name: "create_issue", annotations: {} },
				{ name: "search", annotations: {} },
			],
			{ github: { search: 1234 } },
		);
		const counts = [...target.querySelectorAll('[data-testid="tool-calls"]')];
		expect(counts.map((el) => el.textContent?.trim())).toEqual([
			"0 calls",
			`${(1234).toLocaleString()} calls`,
		]);
		expect(counts.every((el) => el.classList.contains("tnum"))).toBe(true);
	});

	it("disables a tool through the API and renders the returned state", async () => {
		const { target } = await mountTools(
			[
				{ name: "search", annotations: {} },
				{ name: "write", annotations: {} },
			],
			{},
			() => ({ server: "github", tool: "write", enabled: false, disabled_tools: ["write"] }),
		);
		const toggle = target.querySelector('input[aria-label="Disable write"]') as HTMLInputElement;
		expect(toggle.checked).toBe(true);
		await dom?.fire(toggle, "change");
		await dom?.settle();

		const put = dom?.requests.find((r) => r.method === "PUT");
		expect(put?.path).toBe("/api/mcp/servers/github/tools/write");
		expect(put?.body).toEqual({ enabled: false });
		const reEnable = target.querySelector('input[aria-label="Enable write"]') as HTMLInputElement;
		expect(reEnable.checked).toBe(false);
		expect(reEnable.closest(".tool")?.classList.contains("tool-disabled")).toBe(true);
		expect(reEnable.closest(".tool")?.textContent).toContain("disabled");
		expect(
			(target.querySelector('input[aria-label="Disable search"]') as HTMLInputElement).checked,
		).toBe(true);
	});

	it("re-enables a disabled tool", async () => {
		const { target } = await mountTools(
			[{ name: "write", annotations: {}, disabled: true } as McpServer["tools"][number]],
			{},
			() => ({ server: "github", tool: "write", enabled: true, disabled_tools: [] }),
		);
		await dom?.fire(target.querySelector('input[aria-label="Enable write"]') as Element, "change");
		await dom?.settle();
		expect(dom?.requests.find((r) => r.method === "PUT")?.body).toEqual({ enabled: true });
		expect(
			(target.querySelector('input[aria-label="Disable write"]') as HTMLInputElement).checked,
		).toBe(true);
	});

	it("surfaces a toggle failure and keeps the prior state", async () => {
		const { target } = await mountTools([{ name: "write", annotations: {} }], {});
		await dom?.fire(target.querySelector('input[aria-label="Disable write"]') as Element, "change");
		await dom?.settle();
		expect(target.querySelector('[role="alert"]')?.textContent).toContain(
			"Could not disable write",
		);
		expect(
			(target.querySelector('input[aria-label="Disable write"]') as HTMLInputElement).checked,
		).toBe(true);
	});
});

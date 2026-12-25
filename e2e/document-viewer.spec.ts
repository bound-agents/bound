import { expect, type Page, test } from "@playwright/test";
import { DOCUMENT_VIEWER_HTML } from "../packages/agent/src/builtin-mcp/document-viewer-html";

test.skip(process.env.SKIP_E2E === "1", "SKIP_E2E is set");

/**
 * Browser test for the built-in document viewer MCP App (#553). The page plays
 * the MCP Apps host in isolation: it mounts the viewer in an opaque-origin
 * sandboxed srcdoc iframe, handles `ui/initialize` and tool notifications, and
 * serves page requests from a 1200-line fixture. The SPA integration test below
 * exercises the production frame navigation and response policy.
 */

const LINE_COUNT = 1200;
const PAGE_LINES = 500;

interface Range {
	startLine: number;
	endLine: number;
}

interface PageArgs {
	path: string;
	start?: string;
	end?: string;
	highlights?: Array<{ start: string; end?: string }>;
	offset?: number;
	limit?: number;
}

const lineOf = (anchor: string): number => Number.parseInt(anchor.split(":")[0] ?? "1", 10);

/** Mirror of the server's page cut: explicit offset, else a quarter page above the focus. */
function readPage(args: PageArgs) {
	const limit = args.limit ?? PAGE_LINES;
	const highlights: Range[] = (args.highlights ?? []).map((h) => ({
		startLine: lineOf(h.start),
		endLine: lineOf(h.end ?? h.start),
	}));
	let focus: Range | null = args.start
		? { startLine: lineOf(args.start), endLine: lineOf(args.end ?? args.start) }
		: null;
	if (!focus && highlights[0]) focus = { ...highlights[0] };
	let startLine = args.offset ?? (focus ? focus.startLine - Math.floor(limit / 4) : 1);
	startLine = Math.min(Math.max(1, startLine), LINE_COUNT);
	const endLine = Math.min(LINE_COUNT, startLine + limit - 1);
	const lines = [];
	for (let n = startLine; n <= endLine; n++)
		lines.push({ line: n, hash: "abcd", text: `line ${n}` });
	return {
		content: [{ type: "text", text: `${args.path} lines ${startLine}-${endLine}` }],
		structuredContent: {
			path: args.path,
			lineCount: LINE_COUNT,
			window: { startLine, endLine, limit },
			lines,
			focus,
			highlights,
		},
	};
}

async function mountViewer(page: Page): Promise<void> {
	await page.exposeFunction("readDocumentPage", (args: PageArgs) => readPage(args));
	await page.setContent("<!doctype html><html><body></body></html>");
	await page.evaluate((html) => {
		const w = window as unknown as {
			readDocumentPage(args: unknown): Promise<unknown>;
			__initialized: boolean;
			__toolCalls: string[];
			__send(method: string, params: unknown): void;
		};
		w.__initialized = false;
		w.__toolCalls = [];
		const frame = document.createElement("iframe");
		frame.id = "app";
		frame.setAttribute("sandbox", "allow-scripts");
		frame.style.width = "800px";
		frame.style.height = "600px";
		const reply = (id: unknown, result: unknown) =>
			frame.contentWindow?.postMessage({ jsonrpc: "2.0", id, result }, "*");
		w.__send = (method, params) =>
			frame.contentWindow?.postMessage({ jsonrpc: "2.0", method, params }, "*");
		window.addEventListener("message", async (event) => {
			if (event.source !== frame.contentWindow) return;
			const msg = event.data as { id?: unknown; method?: string; params?: Record<string, unknown> };
			if (msg.method === "ui/initialize") {
				reply(msg.id, {
					protocolVersion: "2026-01-26",
					hostInfo: { name: "e2e-host", version: "1" },
					hostCapabilities: {},
					hostContext: { styles: { variables: { "--color-text-warning": "rgb(200, 100, 0)" } } },
				});
			} else if (msg.method === "ui/notifications/initialized") {
				w.__initialized = true;
			} else if (msg.method === "tools/call") {
				w.__toolCalls.push(String(msg.params?.name));
				reply(msg.id, await w.readDocumentPage(msg.params?.arguments));
			}
		});
		frame.srcdoc = html;
		document.body.appendChild(frame);
	}, DOCUMENT_VIEWER_HTML);
	await page.waitForFunction(() => (window as unknown as { __initialized: boolean }).__initialized);
}

async function showDocument(page: Page, args: PageArgs, result: unknown): Promise<void> {
	await page.evaluate(
		({ args, result }) => {
			const w = window as unknown as { __send(method: string, params: unknown): void };
			w.__send("ui/notifications/tool-input", { arguments: args });
			w.__send("ui/notifications/tool-result", result);
		},
		{ args, result },
	);
}

const SUMMARY = { content: [{ type: "text", text: "Showing /doc.txt in the document viewer." }] };

test.describe("Built-in document viewer (#553)", () => {
	test("handshakes, renders a page, scrolls to the focus, and highlights", async ({ page }) => {
		await mountViewer(page);
		const app = page.frameLocator("#app");
		await expect(app.locator("#path")).toHaveText("Waiting for document…");

		await showDocument(
			page,
			{ path: "/doc.txt", start: "700:abcd", highlights: [{ start: "700:abcd", end: "702:abcd" }] },
			SUMMARY,
		);

		await expect(app.locator("#path")).toHaveText("/doc.txt");
		await expect(app.locator("#meta")).toContainText("1200 lines");
		await expect(app.locator("#meta")).toContainText("showing 575–1074");
		await expect(app.locator("#L700")).toHaveClass(/focus/);
		await expect(app.locator("#L700")).toHaveClass(/hl/);
		await expect(app.locator("#L702")).toHaveClass(/hl/);
		await expect(app.locator("#L703")).not.toHaveClass(/hl/);
		await expect(app.locator("#L1")).toHaveCount(0);
		const scrollTop = await app.locator("#doc").evaluate((el) => el.scrollTop);
		expect(scrollTop).toBeGreaterThan(0);
		// Host styles from ui/initialize reach the viewer.
		const warning = await app
			.locator("html")
			.evaluate((el) => el.style.getPropertyValue("--color-text-warning"));
		expect(warning).toBe("rgb(200, 100, 0)");
		const calls = await page.evaluate(
			() => (window as unknown as { __toolCalls: string[] }).__toolCalls,
		);
		expect(calls).toEqual(["read_document_page"]);
	});

	test("pages through a long document with prev and next", async ({ page }) => {
		await mountViewer(page);
		const app = page.frameLocator("#app");
		await showDocument(page, { path: "/doc.txt" }, SUMMARY);

		await expect(app.locator("#L1")).toBeVisible();
		await expect(app.locator("#prev")).toBeDisabled();
		await app.locator("#next").click();
		await expect(app.locator("#L501")).toBeAttached();
		await expect(app.locator("#L1")).toHaveCount(0);
		await expect(app.locator("#meta")).toContainText("showing 501–1000");
		expect(await app.locator("#doc").evaluate((el) => el.scrollTop)).toBe(0);
		await app.locator("#next").click();
		await expect(app.locator("#L1200")).toBeAttached();
		await expect(app.locator("#next")).toBeDisabled();
		await app.locator("#prev").click();
		await expect(app.locator("#L501")).toBeAttached();
	});

	test("updates the open viewer from a later show_document call (#554)", async ({ page }) => {
		await mountViewer(page);
		const app = page.frameLocator("#app");
		await showDocument(page, { path: "/doc.txt", start: "700:abcd" }, SUMMARY);
		await expect(app.locator("#L700")).toHaveClass(/focus/);

		await showDocument(
			page,
			{ path: "/doc.txt", start: "100:abcd", highlights: [{ start: "105:abcd" }] },
			SUMMARY,
		);
		await expect(app.locator("#L100")).toHaveClass(/focus/);
		await expect(app.locator("#L105")).toHaveClass(/hl/);
		await expect(app.locator("#L700")).toHaveCount(0);
		await expect(app.locator("#meta")).toContainText("focus 100–100");
	});

	test("shows a tool error instead of a document", async ({ page }) => {
		await mountViewer(page);
		const app = page.frameLocator("#app");
		await showDocument(
			page,
			{ path: "/missing.txt" },
			{
				content: [{ type: "text", text: "Cannot read /missing.txt from the VFS: ENOENT" }],
				isError: true,
			},
		);
		await expect(app.locator(".error")).toHaveText("Cannot read /missing.txt from the VFS: ENOENT");
	});
});

/**
 * The same viewer driven through the real web UI (#586): LineView rebuilds the
 * MCP App panel from persisted `show_document` tool_result rows, McpAppPanel
 * mounts the viewer over the AppBridge, and a later `show_document` for the
 * same path folds into the open panel (#554) instead of mounting a second one.
 * The page answers `/api/mcp-apps` and plays the `bound-documents` MCP server
 * over Streamable HTTP (JSON responses) at the advertised proxy path.
 */
const VIEWER_URI = "ui://bound-documents/viewer.html";
const PROXY_PATH = "/e2e-mcp/bound-documents";

interface FakeServerLog {
	resourceReads: number;
	toolCalls: string[];
}

async function routeDocumentsServer(page: Page): Promise<FakeServerLog> {
	const log: FakeServerLog = { resourceReads: 0, toolCalls: [] };
	await page.route("**/api/mcp-apps", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				servers: [
					{
						name: "bound-documents",
						transport: "http",
						proxyPath: PROXY_PATH,
						tools: [{ name: "show_document", uiResourceUri: VIEWER_URI }],
					},
				],
			}),
		}),
	);
	await page.route(`**${PROXY_PATH}**`, async (route) => {
		const req = route.request();
		if (req.method() !== "POST") return route.fulfill({ status: 405 });
		const msg = req.postDataJSON() as {
			id?: number | string;
			method: string;
			params?: Record<string, unknown>;
		};
		if (msg.id === undefined) return route.fulfill({ status: 202 });
		let result: unknown;
		switch (msg.method) {
			case "initialize":
				result = {
					protocolVersion: msg.params?.protocolVersion,
					capabilities: { tools: {}, resources: {} },
					serverInfo: { name: "bound-documents", version: "1" },
				};
				break;
			case "tools/list":
				result = {
					tools: [
						{
							name: "show_document",
							description: "Show a document in the viewer.",
							inputSchema: { type: "object", properties: { path: { type: "string" } } },
							_meta: { ui: { resourceUri: VIEWER_URI } },
						},
						{
							name: "read_document_page",
							description: "Read one page of a document.",
							inputSchema: { type: "object", properties: { path: { type: "string" } } },
							_meta: { ui: { visibility: ["app"] } },
						},
					],
				};
				break;
			case "resources/read":
				log.resourceReads++;
				result = {
					contents: [
						{ uri: VIEWER_URI, mimeType: "text/html;profile=mcp-app", text: DOCUMENT_VIEWER_HTML },
					],
				};
				break;
			case "tools/call":
				log.toolCalls.push(String(msg.params?.name));
				result = readPage(msg.params?.arguments as PageArgs);
				break;
			default:
				return route.fulfill({
					contentType: "application/json",
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						error: { code: -32601, message: `Method not found: ${msg.method}` },
					}),
				});
		}
		return route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }),
		});
	});
	return log;
}

/** The persisted tool_call + tool_result pair for one `show_document` call. */
function showDocumentRows(threadId: string, callId: string, input: PageArgs, at: number) {
	const createdAt = (offsetMs: number) => new Date(at + offsetMs).toISOString();
	return [
		{
			id: `${callId}-call`,
			thread_id: threadId,
			role: "tool_call",
			content: JSON.stringify([
				{
					type: "tool_use",
					id: callId,
					name: "bound-documents",
					input: { subcommand: "show_document", ...input },
				},
			]),
			model_id: "test-model",
			tool_name: null,
			created_at: createdAt(0),
		},
		{
			id: `${callId}-result`,
			thread_id: threadId,
			role: "tool_result",
			content: `Showing ${input.path} in the document viewer.`,
			model_id: null,
			tool_name: callId,
			exit_code: 0,
			metadata: JSON.stringify({
				mcp_app: {
					server: "bound-documents",
					tool: "show_document",
					uiResourceUri: VIEWER_URI,
					input,
				},
			}),
			created_at: createdAt(1),
		},
	];
}

test.describe("Document viewer in the web UI (#586)", () => {
	test("a later show_document for the same path retargets the open viewer in place", async ({
		page,
	}) => {
		const violations: string[] = [];
		page.on("console", (msg) => {
			if (/violates the following Content Security Policy/i.test(msg.text()))
				violations.push(msg.text());
		});
		const log = await routeDocumentsServer(page);
		const popups: Page[] = [];
		page.on("popup", (popup) => popups.push(popup));
		const framePolicies: string[] = [];
		page.on("response", (response) => {
			if (response.url().endsWith("/mcp-app-frame")) {
				framePolicies.push(response.headers()["content-security-policy"] ?? "");
			}
		});
		await page.goto("/");
		const threadId = await page.evaluate(async () => {
			const r = await fetch("/api/threads", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			});
			return r.ok ? ((await r.json()) as { id: string }).id : null;
		});
		expect(threadId).toBeTruthy();
		const id = threadId as string;

		const t0 = Date.now() - 60_000;
		const messages: unknown[] = showDocumentRows(
			id,
			"call-open",
			{ path: "/doc.txt", start: "700:abcd", highlights: [{ start: "700:abcd", end: "702:abcd" }] },
			t0,
		);
		await page.route(new RegExp(`/api/threads/${id}/messages`), (route) =>
			route.request().method() === "GET"
				? route.fulfill({ contentType: "application/json", body: JSON.stringify(messages) })
				: route.fallback(),
		);

		await page.goto(`/#/line/${id}`);
		const panels = page.locator(".mcp-app");
		await expect(panels).toHaveCount(1, { timeout: 15_000 });
		await expect(panels.first().locator(".kicker")).toHaveText("App · bound-documents");
		const iframe = panels.locator("iframe.app-frame");
		const frameName = await iframe.evaluate((element: HTMLIFrameElement) => element.name);
		expect(frameName).toMatch(/^bound-mcp-app-[0-9a-f]{32}$/);
		const app = iframe.contentFrame();
		const frame = await iframe.elementHandle();
		const child = await frame?.contentFrame();
		const frameUrl = new URL("/mcp-app-frame", page.url()).href;
		await expect.poll(() => child?.url(), { timeout: 15_000 }).toBe(frameUrl);
		expect(popups).toEqual([]);
		await expect(app.locator("#path")).toHaveText("/doc.txt", { timeout: 15_000 });
		await expect(app.locator("#L700")).toHaveClass(/focus/);
		await expect(app.locator("#L702")).toHaveClass(/hl/);
		const firstScroll = await app.locator("#doc").evaluate((el) => el.scrollTop);
		expect(firstScroll).toBeGreaterThan(0);

		// The agent shows the same document again with a new focus and highlight.
		messages.push(
			...showDocumentRows(
				id,
				"call-retarget",
				{ path: "/doc.txt", start: "100:abcd", highlights: [{ start: "105:abcd" }] },
				t0 + 10_000,
			),
		);

		// LineView polls every 5s; the new call folds into the open panel.
		await expect(app.locator("#L100")).toHaveClass(/focus/, { timeout: 15_000 });
		await expect(app.locator("#L105")).toHaveClass(/hl/);
		await expect(app.locator("#L700")).toHaveCount(0);
		await expect(app.locator("#meta")).toContainText("focus 100–100");
		await expect(panels).toHaveCount(1);
		await expect(iframe).toHaveCount(1);
		await expect(iframe).toHaveAttribute("name", frameName);
		// Retargeted in place: the viewer HTML was read once and the app re-paged.
		expect(log.resourceReads).toBe(1);
		expect(log.toolCalls).toEqual(["read_document_page", "read_document_page"]);
		const currentFrame = await iframe.elementHandle();
		expect(await currentFrame?.contentFrame()).toBe(child);
		expect(child?.url()).toBe(frameUrl);
		expect(popups).toEqual([]);
		expect(framePolicies).toEqual([expect.stringContaining("connect-src 'none'")]);
		expect(violations).toEqual([]);
	});
});

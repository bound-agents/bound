import { expect, type Page, test } from "@playwright/test";
import { DOCUMENT_VIEWER_HTML } from "../packages/agent/src/builtin-mcp/document-viewer-html";

// Skip E2E tests if SKIP_E2E env var is set (consistent with other e2e tests)
const skipE2E = process.env.SKIP_E2E === "1";
test.describe.configure({ mode: skipE2E ? "skip" : "default" });

/**
 * Browser test for the built-in document viewer MCP App (#553). The page plays
 * the MCP Apps host: it mounts the viewer HTML in the same opaque-origin
 * sandboxed srcdoc iframe the web UI uses, answers `ui/initialize`, delivers
 * `ui/notifications/tool-input` + `tool-result`, and serves the viewer's
 * `tools/call read_document_page` requests from a 1200-line fixture.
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
		await expect(app.locator("#L700")).not.toHaveClass(/focus/);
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

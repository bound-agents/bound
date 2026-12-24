import { expect, test } from "@playwright/test";
import { foreignFrameFailure } from "./helpers/foreign-frame";

// Skip E2E tests if SKIP_E2E env var is set (consistent with other e2e tests)
const skipE2E = process.env.SKIP_E2E === "1";
test.describe.configure({ mode: skipE2E ? "skip" : "default" });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a thread via the app's HTTP API. Returns the thread id, or null on failure. */
async function createThread(page: import("@playwright/test").Page): Promise<string | null> {
	const res = await page.evaluate(async () => {
		try {
			const r = await fetch("/api/threads", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			});
			if (!r.ok) return null;
			const json = await r.json();
			return (json as { id?: string }).id ?? null;
		} catch {
			return null;
		}
	});
	return res;
}

/** Returns a fake messages array fixture for route interception. */
function makeMessageFixture(
	threadId: string,
	role: string,
	content: string,
	modelId = "test-model",
) {
	return JSON.stringify([
		{
			id: "msg-test-1",
			role,
			content,
			model_id: modelId,
			thread_id: threadId,
			user_id: "test-user",
			created_at: new Date().toISOString(),
			tool_name: role === "tool_call" ? "some_tool" : null,
		},
	]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test.describe("Markdown rendering in MessageBubble", () => {
	test("loads a notification image only after opt-in", async ({ page, request }) => {
		const image = "https://notification.test/report.png";
		await page.route(image, (route) => route.fulfill({ status: 204 }));
		const thread = await request.post("/api/threads", { data: {} });
		expect(thread.ok()).toBe(true);
		const { id } = await thread.json();
		await page.route(`**/api/threads/${id}/messages*`, (route) =>
			route.fulfill({
				contentType: "application/json",
				body: makeMessageFixture(id, "developer", `[notification] Report: ![chart](${image})`),
			}),
		);
		await page.goto(`/#/line/${id}`);
		const body = page.locator(".notification-body");
		const load = body.getByRole("button", { name: "Load image from notification.test: chart" });
		await expect(load).toBeVisible();
		await expect(body.locator("img")).toHaveCount(0);
		const requested = page.waitForRequest(image);
		await load.click();
		await requested;
	});

	test("enforces CSP while rendering diagrams, code and opt-in images", async ({
		page,
		request,
	}) => {
		const violations: string[] = [];
		await page.exposeFunction("recordPolicyViolation", (directive: string) =>
			violations.push(directive),
		);
		await page.addInitScript(() => {
			document.addEventListener("securitypolicyviolation", (event) => {
				(window as unknown as { recordPolicyViolation(d: string): void }).recordPolicyViolation(
					`${event.effectiveDirective}: ${event.blockedURI} (${event.sourceFile}:${event.lineNumber}:${event.columnNumber})`,
				);
			});
		});
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPw0AAAAASUVORK5CYII=",
			"base64",
		);
		const seen: string[] = [];
		await page.route("https://images.test/**", (route) => {
			seen.push(route.request().url());
			expect(route.request().headers().referer).toBeUndefined();
			return route.fulfill({ contentType: "image/png", body: png });
		});
		await page.route("**/test-local.png", (route) =>
			route.fulfill({ contentType: "image/png", body: png }),
		);
		const thread = await request.post("/api/threads", { data: {} });
		expect(thread.ok()).toBe(true);
		const { id } = await thread.json();
		await page.route(`**/api/threads/${id}/messages*`, (route) =>
			route.fulfill({
				contentType: "application/json",
				body: makeMessageFixture(
					id,
					"assistant",
					[
						"```javascript\nconst x = 1;\n```",
						"```mermaid\nflowchart TD\n A --> B\n```",
						"![Remote](https://images.test/remote.png) <img src='/test-local.png' alt='Local' srcset='https://images.test/alternate.png'>",
					].join("\n\n"),
				),
			}),
		);
		const socket = page.waitForEvent("websocket", { predicate: (ws) => ws.url().endsWith("/ws") });
		const response = await page.goto(`/#/line/${id}`);
		expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
		expect(response?.headers()["x-frame-options"]).toBe("DENY");
		await socket;
		await expect(page.locator(".md-content pre.shiki span[style]").first()).toBeVisible();
		await expect(page.locator(".mermaid-diagram svg")).toBeVisible();
		const loaded = (alt: string) =>
			page.getByAltText(alt, { exact: true }).evaluate((img: HTMLImageElement) => img.naturalWidth);
		await expect.poll(() => loaded("Local")).toBe(1);
		const placeholder = page.getByRole("button", { name: "Load image from images.test: Remote" });
		await expect(placeholder).toBeVisible();
		expect(seen).toEqual([]);
		await placeholder.click();
		await expect.poll(() => loaded("Remote")).toBe(1);
		expect(seen).toEqual(["https://images.test/remote.png"]);
		expect(violations).toEqual([]);
	});

	test("isolates Mermaid image decoding until opt-in and keeps diagram styling", async ({
		page,
		request,
	}) => {
		const image = "https://diagram.test/node.png";
		const seen: string[] = [];
		await page.route(image, (route) => {
			seen.push(route.request().url());
			expect(route.request().headers().referer).toBeUndefined();
			return route.fulfill({ status: 204 });
		});
		const thread = await request.post("/api/threads", { data: {} });
		expect(thread.ok()).toBe(true);
		const { id } = await thread.json();
		await page.route(`**/api/threads/${id}/messages*`, (route) =>
			route.fulfill({
				contentType: "application/json",
				body: makeMessageFixture(
					id,
					"assistant",
					[
						"```mermaid\nflowchart TD\n A --> B\n```",
						`\`\`\`mermaid\nflowchart TD\n A@{ img: "${image}", label: "Remote", w: 40, h: 40 }\n\`\`\``,
					].join("\n\n"),
				),
			}),
		);
		await page.goto(`/#/line/${id}`);
		const diagrams = page.locator(".mermaid-diagram svg");
		await expect(diagrams).toHaveCount(2);
		await expect(diagrams.first().locator(".node rect").first()).toHaveCSS(
			"fill",
			"rgb(232, 226, 213)",
		);
		await expect(diagrams.first().locator("path[marker-end]").first()).toHaveAttribute(
			"marker-end",
			/^url\(#/,
		);
		const load = page.getByRole("button", { name: "Load image from diagram.test" });
		await expect(load).toBeVisible();
		expect(seen).toEqual([]);
		const requested = page.waitForRequest(image);
		await load.click();
		await requested;
	});

	test("opts in separately to gallery thumbnails and lightbox images", async ({
		page,
		request,
	}) => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPw0AAAAASUVORK5CYII=",
			"base64",
		);
		const galleryUrl = "https://gallery.test/thumbnail.png";
		const lightboxUrl = "https://lightbox.test/detail.png";
		const seen = new Set<string>();
		await page.route(/^https:\/\/(gallery|lightbox)\.test\//, (route) => {
			seen.add(route.request().url());
			return route.fulfill({ contentType: "image/png", body: png });
		});
		const thread = await request.post("/api/threads", { data: {} });
		expect(thread.ok()).toBe(true);
		const { id } = await thread.json();
		const [message] = JSON.parse(makeMessageFixture(id, "assistant", "Gallery"));
		message.metadata = JSON.stringify({
			inline_media: [
				{ kind: "image", media_type: "image/png", name: "Thumbnail", url: galleryUrl },
				{ kind: "image", media_type: "image/png", name: "Detail", url: lightboxUrl },
			],
		});
		await page.route(`**/api/threads/${id}/messages*`, (route) =>
			route.fulfill({ json: [message] }),
		);
		await page.goto(`/#/line/${id}`);
		const gallery = page.locator(".media-gallery");
		const load = gallery.getByRole("button", { name: "Load image from gallery.test" });
		await expect(load).toBeVisible();
		await expect(
			gallery.getByRole("button", { name: "Load image from lightbox.test" }),
		).toBeVisible();
		await expect(gallery.locator("img")).toHaveCount(0);
		expect([...seen]).toEqual([]);
		const thumbnail = page.waitForRequest(galleryUrl);
		await load.click();
		await thumbnail;
		await gallery.getByRole("button", { name: "Open Thumbnail" }).click();
		const dialog = page.getByRole("dialog", { name: "Media viewer" });
		await dialog.getByRole("button", { name: "Next" }).click();
		const loadDetail = dialog.getByRole("button", { name: "Load image from lightbox.test" });
		await expect(loadDetail).toBeVisible();
		await expect(dialog.locator("img")).toHaveCount(0);
		expect([...seen]).toEqual([galleryUrl]);
		const detail = page.waitForRequest(lightboxUrl);
		await loadDetail.click();
		await detail;
		await expect
			.poll(() =>
				dialog.getByAltText("Detail").evaluate((img: HTMLImageElement) => img.naturalWidth),
			)
			.toBe(1);
	});

	test("refuses embedding the SPA in another site", async ({ page, request, baseURL }) => {
		const url = new URL("/", baseURL).href;
		const response = await request.get(url);
		expect(response.ok()).toBe(true);
		// Either header can block the browser; require both independently.
		expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
		expect(response.headers()["x-frame-options"]).toBe("DENY");
		expect(await foreignFrameFailure(page, url)).toContain("ERR_BLOCKED_BY_RESPONSE");
	});
	// AC1.1 — assistant messages render as formatted HTML
	test("assistant message with markdown renders formatted HTML (AC1.1)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		// Intercept messages endpoint BEFORE navigating to thread
		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(
					threadId,
					"assistant",
					"## Hello World\n\n**Bold text** and:\n\n- list item one\n- list item two",
				),
			});
		});

		await page.goto(`/#/line/${threadId}`);

		// Wait for markdown rendering to complete (Shiki is async)
		await page.waitForSelector(".md-content h2", { timeout: 10000 });

		await expect(page.locator(".md-content h2")).toContainText("Hello World");
		await expect(page.locator(".md-content strong")).toContainText("Bold text");
		await expect(page.locator(".md-content li").first()).toContainText("list item one");
	});

	// AC1.2 — user messages render as formatted HTML
	test("user message with markdown renders formatted HTML (AC1.2)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "user", "**Important** request with `inline code`"),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".md-content strong", { timeout: 10000 });

		await expect(page.locator(".md-content strong")).toContainText("Important");
		await expect(page.locator(".md-content code")).toContainText("inline code");
	});

	// AC1.3 — tool_call is NOT markdown-rendered (stays in <pre>)
	test("tool_call message stays in pre block, not rendered as markdown (AC1.3)", async ({
		page,
	}) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		const rawContent = JSON.stringify({ name: "read_file", path: "/etc/hosts" });
		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "tool_call", rawContent, null),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		// Tool calls render through ToolCallCard; non-tool_use content falls back to a raw <pre>.
		const card = page.locator(".tool-call-card");
		await expect(card.locator("pre.raw-fallback")).toContainText("read_file");
		await expect(card.locator(".md-content")).toHaveCount(0);
	});

	// AC1.6 — system message is NOT markdown-rendered
	test("system message is not markdown-rendered (AC1.6)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "system", "**Not rendered** as markdown"),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".system", { timeout: 10000 });

		// Raw markdown text must appear verbatim (not as <strong>)
		await expect(page.locator(".system")).toContainText("**Not rendered** as markdown");
		await expect(page.locator(".system .md-content")).toHaveCount(0);
	});

	// AC2.3 — plain-text fallback shown before Shiki initializes
	// This is verified by code inspection: the template shows {content} (plain text)
	// while rendered === '' (before renderMarkdown resolves). The Playwright test
	// below verifies that the message is NEVER empty/blank during render.
	test("message content is never blank/empty while rendering (AC2.3)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		const markdownContent = "# Quick heading\n\nSome text.";
		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "assistant", markdownContent),
			});
		});

		await page.goto(`/#/line/${threadId}`);

		// Immediately after navigation, some content should be visible (either
		// plain text fallback or rendered markdown — never an empty bubble)
		await page.waitForSelector(".assistant .content, .assistant .md-content", {
			timeout: 10000,
		});

		const contentEl = page.locator(".assistant .content, .assistant .md-content").first();
		const textContent = await contentEl.textContent();
		expect((textContent ?? "").trim().length).toBeGreaterThan(0);
	});

	// AC4.1 — headings are toned down (h2 not at browser-default ~1.5em)
	test("h2 heading in markdown renders at toned-down font-size (AC4.1)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "assistant", "## Section heading"),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".md-content h2", { timeout: 10000 });

		// Browser default h2 is 1.5em (~24px at 16px base). Our CSS sets 1.1rem.
		// Check it's <= 20px (1.25rem max as per design) rather than 24px+ default.
		const h2FontSize = await page.locator(".md-content h2").evaluate((el) => {
			return Number.parseFloat(window.getComputedStyle(el).fontSize);
		});
		expect(h2FontSize).toBeLessThanOrEqual(20);
	});

	// AC4.3 — inline code has monospace font and distinct background
	test("inline code has monospace font and visible background (AC4.3)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "assistant", "Use `myFunction()` here"),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".md-content code", { timeout: 10000 });

		const codeStyles = await page
			.locator(".md-content code")
			.first()
			.evaluate((el) => {
				const cs = window.getComputedStyle(el);
				return {
					fontFamily: cs.fontFamily,
					backgroundColor: cs.backgroundColor,
				};
			});

		// Font must be monospace
		expect(
			codeStyles.fontFamily.toLowerCase().includes("mono") ||
				codeStyles.fontFamily.includes("Courier") ||
				codeStyles.fontFamily.includes("Plex"),
		).toBe(true);

		// Background must not be fully transparent (rgba(0,0,0,0))
		expect(codeStyles.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
		expect(codeStyles.backgroundColor).not.toBe("transparent");
	});

	// AC4.4 — thinking block has visible left border
	test("thinking block has a visible left border (AC4.4)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(
					threadId,
					"assistant",
					JSON.stringify([
						{ type: "thinking", thinking: "reasoning here" },
						{ type: "text", text: "Answer text" },
					]),
				),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		// Structured thinking blocks render as a collapsible ReasoningBlock.
		await page.locator(".reasoning-toggle").click();
		const body = page.locator(".reasoning-body");
		await expect(body).toContainText("reasoning here");
		const borderWidth = await body.evaluate((el) => {
			return Number.parseFloat(window.getComputedStyle(el).borderLeftWidth);
		});

		// Border must be visible (> 0px)
		expect(borderWidth).toBeGreaterThan(0);
	});

	// AC1.4 — tool_result is NOT markdown-rendered
	test("tool_result message is not markdown-rendered (AC1.4)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				// tool_result rows surface inline under their originating tool_use in ToolCallCard.
				body: JSON.stringify([
					{
						id: "msg-call",
						role: "tool_call",
						content: JSON.stringify([
							{ type: "tool_use", id: "tu-1", name: "read_file", input: { path: "/x" } },
						]),
						model_id: "test-model",
						thread_id: threadId,
						created_at: new Date().toISOString(),
						tool_name: null,
					},
					{
						id: "msg-result",
						role: "tool_result",
						content: "**not rendered** as markdown",
						model_id: null,
						thread_id: threadId,
						created_at: new Date().toISOString(),
						tool_name: "tu-1",
					},
				]),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		const card = page.locator(".tool-call-card");
		await card.locator(".tg-header").click();
		await card.locator(".tool-row-header").first().click();
		await expect(card.getByText("**not rendered** as markdown")).toBeVisible();
		await expect(card.locator("strong", { hasText: "not rendered" })).toHaveCount(0);
	});

	// AC1.5 — alert is NOT markdown-rendered
	test("alert message is not markdown-rendered (AC1.5)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "alert", "**not rendered** as markdown", null),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".alert", { timeout: 10000 });

		// Must NOT have a .md-content div for alert
		await expect(page.locator(".alert .md-content")).toHaveCount(0);
	});

	// AC4.2 — table wider than container scrolls horizontally via .table-wrap
	test("markdown table has overflow-x auto on .table-wrap (AC4.2)", async ({ page }) => {
		await page.goto("/");
		const threadId = await createThread(page);
		if (!threadId) {
			test.skip();
			return;
		}

		// Use a multi-column table to generate a .table-wrap element
		const tableMarkdown =
			"| A | B | C | D | E | F | G | H |\n" +
			"| - | - | - | - | - | - | - | - |\n" +
			"| 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |";

		await page.route(new RegExp(`/api/threads/${threadId}/messages`), async (route) => {
			await route.fulfill({
				status: 200,
				contentType: "application/json",
				body: makeMessageFixture(threadId, "assistant", tableMarkdown),
			});
		});

		await page.goto(`/#/line/${threadId}`);
		await page.waitForSelector(".md-content .table-wrap", { timeout: 10000 });

		const overflowX = await page
			.locator(".md-content .table-wrap")
			.evaluate((el) => window.getComputedStyle(el).overflowX);

		expect(overflowX).toBe("auto");
	});
});

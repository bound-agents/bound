import { expect, test } from "@playwright/test";

test("refuses an MCP App frame under a foreign ancestor", async ({ page, request, baseURL }) => {
	const frameUrl = `${baseURL}/mcp-app-frame`;
	const response = await request.post(frameUrl, { form: { html: "<p>App frame fixture</p>" } });
	expect(response.status()).toBe(200);
	expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");

	// A real cross-origin POST is rejected by the origin guard. Deliver the actual
	// successful response to a browser navigation to test the separate framing policy.
	await page.route(frameUrl, (route) => route.fulfill({ response }));
	await page.route("https://embed.test/", (route) =>
		route.fulfill({ contentType: "text/html", body: `<iframe src="${frameUrl}"></iframe>` }),
	);
	const blocked = page.waitForEvent("requestfailed", { predicate: (r) => r.url() === frameUrl });
	await page.goto("https://embed.test/");
	expect((await blocked).failure()?.errorText).toContain("ERR_BLOCKED_BY_RESPONSE");
});

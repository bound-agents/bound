import { expect, test } from "@playwright/test";
import { foreignFrameFailure } from "./helpers/foreign-frame";

test("refuses an MCP App frame under a foreign ancestor", async ({ page, request, baseURL }) => {
	const frameUrl = `${baseURL}/mcp-app-frame`;
	const response = await request.post(frameUrl, { form: { html: "<p>App frame fixture</p>" } });
	expect(response.status()).toBe(200);
	expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'self'");
	expect(response.headers()["x-frame-options"]).toBe("SAMEORIGIN");

	// A real cross-origin POST is rejected by the origin guard. Deliver the actual
	// successful response to a browser navigation to test the separate framing policy.
	await page.route(frameUrl, (route) => route.fulfill({ response }));
	expect(await foreignFrameFailure(page, frameUrl)).toContain("ERR_BLOCKED_BY_RESPONSE");
});

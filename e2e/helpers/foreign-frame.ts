import { createServer } from "node:http";
import type { Page } from "@playwright/test";

/** A different origin in the same loopback address space as the test server. */
export async function foreignFrameFailure(
	page: Page,
	frameUrl: string,
): Promise<string | undefined> {
	const parent = createServer((_request, response) => {
		response.writeHead(200, { "Content-Type": "text/html" });
		response.end(`<iframe src="${frameUrl}"></iframe>`);
	});
	await new Promise<void>((resolve, reject) => {
		parent.once("error", reject);
		parent.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = parent.address();
		if (!address || typeof address === "string") throw new Error("Expected a loopback port");
		const [blocked] = await Promise.all([
			page.waitForEvent("requestfailed", {
				predicate: (request) => request.isNavigationRequest() && request.url() === frameUrl,
			}),
			page.goto(`http://127.0.0.1:${address.port}/`),
		]);
		return blocked.failure()?.errorText;
	} finally {
		await new Promise<void>((resolve, reject) => {
			parent.close((error) => (error ? reject(error) : resolve()));
		});
	}
}

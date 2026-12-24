import { describe, expect, it } from "bun:test";
import { APP_FRAME_SANDBOX, buildAppFrameHtml, frameAllowAttribute } from "../mcp-app-frame";

describe("MCP App frame", () => {
	it("allows script in an opaque frame without permitting forms", () => {
		expect(APP_FRAME_SANDBOX).toBe("allow-scripts");
	});

	it.each([
		"<!doctype html><html><head><title>App</title></head><body>body</body></html>",
		"<p>App</p>",
	])("puts its shims ahead of App markup: %s", (html) => {
		const result = buildAppFrameHtml(html);
		expect(result.startsWith("<!doctype html><script>")).toBe(true);
		expect(result.indexOf('targetOrigin==="null"')).toBeLessThan(result.indexOf("App"));
		expect(result.indexOf('Object.defineProperty(window,"localStorage"')).toBeLessThan(
			result.indexOf("App"),
		);
		expect(result).toContain('Object.defineProperty(window,"sessionStorage"');
	});

	it("sets only the requested Permissions Policy features", () => {
		expect(frameAllowAttribute(undefined)).toBe("");
		const allow = frameAllowAttribute({ camera: {}, clipboardWrite: {} });
		expect(allow).toContain("camera");
		expect(allow).toContain("clipboard-write");
	});
});

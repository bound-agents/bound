import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import {
	checkBrowserOrigin as checkOriginOnRoute,
	isAllowedOrigin,
	isOriginGuardedPath,
} from "../origin-guard";

function req(path: string, headers: Record<string, string>, method = "POST"): Request {
	return new Request(`http://localhost:3001${path}`, { method, headers });
}

const router = new Hono();
function checkBrowserOrigin(request: Request, bindHost: string) {
	return checkOriginOnRoute(request, bindHost, router.getPath(request));
}

describe("origin guard", () => {
	it("guards the API, the Responses API, and /ws on every method", () => {
		for (const path of ["/api", "/api/threads", "/v1/responses", "/ws"]) {
			expect(isOriginGuardedPath(path)).toBe(true);
		}
		for (const path of ["/", "/index.html", "/oauth/mcp/callback", "/apix"]) {
			expect(isOriginGuardedPath(path)).toBe(false);
		}
	});

	it("passes clients that send no Origin or Sec-Fetch-Site", () => {
		expect(checkBrowserOrigin(req("/api/checks", { host: "localhost:3001" }), "localhost")).toBe(
			null,
		);
		expect(checkBrowserOrigin(req("/api/threads", {}), "localhost")).toBe(null);
	});

	it("accepts an Origin that matches the Host authority", () => {
		for (const host of ["localhost:3001", "127.0.0.1:3001", "[::1]:3001"]) {
			expect(
				checkBrowserOrigin(req("/api/threads", { host, origin: `http://${host}` }), "localhost"),
			).toBe(null);
		}
		// Default ports compare equal whether or not the header spells them.
		expect(
			isAllowedOrigin("https://bound.example", new Headers({ host: "bound.example:443" }), "x"),
		).toBe(true);
	});

	it("rejects a foreign Origin, including another localhost port", () => {
		expect(
			checkBrowserOrigin(
				req("/api/threads", { host: "localhost:3001", origin: "https://evil.example" }),
				"localhost",
			),
		).toBe("foreign-origin");
		expect(
			checkBrowserOrigin(
				req("/api/checks", { host: "localhost:3001", origin: "http://localhost:8080" }),
				"localhost",
			),
		).toBe("foreign-origin");
		expect(
			checkBrowserOrigin(
				req("/api/checks", { host: "localhost:3001", origin: "http://localhost:3001.evil" }),
				"localhost",
			),
		).toBe("foreign-origin");
		expect(
			checkBrowserOrigin(
				req("/api/checks", { host: "localhost:3001", origin: "chrome-extension://abc" }),
				"localhost",
			),
		).toBe("foreign-origin");
		expect(
			checkBrowserOrigin(req("/api/checks", { host: "localhost:3001", origin: "::" }), "localhost"),
		).toBe("foreign-origin");
	});

	it("rejects Origin: null from sandboxed frames", () => {
		expect(
			checkBrowserOrigin(
				req("/api/checks", { host: "localhost:3001", origin: "null" }),
				"localhost",
			),
		).toBe("null-origin");
	});

	it("rejects cross-site and same-site fetch metadata even without Origin", () => {
		for (const site of ["cross-site", "same-site"]) {
			expect(
				checkBrowserOrigin(
					req("/api/threads", { host: "localhost:3001", "sec-fetch-site": site }, "GET"),
					"localhost",
				),
			).toBe("cross-site-fetch");
		}
		for (const site of ["same-origin", "none"]) {
			expect(
				checkBrowserOrigin(
					req("/api/threads", { host: "localhost:3001", "sec-fetch-site": site }, "GET"),
					"localhost",
				),
			).toBe(null);
		}
	});

	it("lets a cross-site navigation open the UI or the OAuth callback", () => {
		const headers = {
			host: "localhost:3001",
			"sec-fetch-site": "cross-site",
			origin: "https://auth.example",
		};
		expect(checkBrowserOrigin(req("/", headers, "GET"), "localhost")).toBe(null);
		expect(
			checkBrowserOrigin(req("/oauth/mcp/callback?state=s", headers, "GET"), "localhost"),
		).toBe(null);
		// An unsafe method outside /api is still checked.
		expect(checkBrowserOrigin(req("/oauth/mcp/claim", headers), "localhost")).toBe(
			"cross-site-fetch",
		);
	});

	it("checks a WebSocket upgrade even on a GET", () => {
		const headers = {
			host: "localhost:3001",
			upgrade: "websocket",
			origin: "https://evil.example",
		};
		expect(checkBrowserOrigin(req("/ws", headers, "GET"), "localhost")).toBe("foreign-origin");
	});

	it("accepts the authority a reverse proxy forwards", () => {
		const headers = new Headers({
			host: "localhost:3001",
			"x-forwarded-host": "bound.example.net, inner.proxy",
		});
		expect(isAllowedOrigin("https://bound.example.net", headers, "localhost")).toBe(true);
		expect(isAllowedOrigin("https://inner.proxy", headers, "localhost")).toBe(false);
	});

	it("falls back to the Host allow-list when no Host header is present", () => {
		expect(isAllowedOrigin("http://localhost:5173", new Headers(), "localhost")).toBe(true);
		expect(isAllowedOrigin("http://bound.lan:3001", new Headers(), "bound.lan")).toBe(true);
		expect(isAllowedOrigin("https://evil.example", new Headers(), "localhost")).toBe(false);
	});
});

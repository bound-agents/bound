import { describe, expect, it } from "bun:test";
import {
	fetchValidatedUrl,
	raceAbort,
	readBoundedBody,
	redirectLocation,
	safeFetch,
	validatePublicDestination,
} from "../safe-fetch";

const PUBLIC = "93.184.216.34";
const publicResolver = async () => [PUBLIC];

describe("validatePublicDestination", () => {
	it("refuses non-http schemes", async () => {
		await expect(validatePublicDestination("ftp://example.com/x", { label: "T" })).rejects.toThrow(
			"T URL must use http(s): ftp:",
		);
	});

	it("refuses loopback, private, and link-local literals", async () => {
		for (const url of [
			"http://127.0.0.1/",
			"http://10.0.0.5/",
			"http://192.168.1.1/",
			"http://169.254.169.254/latest/meta-data",
			"http://[::1]/",
		]) {
			await expect(validatePublicDestination(url)).rejects.toThrow("not publicly routable");
		}
	});

	it("refuses a hostname when any resolved address is private", async () => {
		await expect(
			validatePublicDestination("https://rebind.example/", {
				resolveHost: async () => [PUBLIC, "10.1.2.3"],
			}),
		).rejects.toThrow("not publicly routable: rebind.example");
	});

	it("refuses a hostname that resolves to nothing", async () => {
		await expect(
			validatePublicDestination("https://void.example/", { resolveHost: async () => [] }),
		).rejects.toThrow("not publicly routable");
	});

	it("returns the first public address to pin", async () => {
		const dest = await validatePublicDestination("https://ok.example/a", {
			resolveHost: publicResolver,
		});
		expect(dest.address).toBe(PUBLIC);
		expect(dest.url.hostname).toBe("ok.example");
	});
});

describe("safeFetch", () => {
	it("follows redirects and re-validates every hop", async () => {
		const seen: Array<{ url: string; address: string }> = [];
		const result = await safeFetch("https://a.example/start", {
			signal: AbortSignal.timeout(5000),
			maxBodyBytes: 1024,
			resolveHost: publicResolver,
			fetchValidatedUrl: async (url, address) => {
				seen.push({ url: url.href, address });
				if (url.pathname === "/start") {
					return new Response(null, { status: 302, headers: { location: "/next" } });
				}
				return new Response("done");
			},
		});
		expect(await result.response.text()).toBe("done");
		expect(result.url.href).toBe("https://a.example/next");
		expect(result.redirects).toBe(1);
		expect(seen).toEqual([
			{ url: "https://a.example/start", address: PUBLIC },
			{ url: "https://a.example/next", address: PUBLIC },
		]);
	});

	it("refuses a redirect into a private address", async () => {
		await expect(
			safeFetch("https://a.example/", {
				signal: AbortSignal.timeout(5000),
				maxBodyBytes: 1024,
				resolveHost: publicResolver,
				fetchValidatedUrl: async () =>
					new Response(null, { status: 301, headers: { location: "http://127.0.0.1:8080/admin" } }),
			}),
		).rejects.toThrow("not publicly routable: 127.0.0.1");
	});

	it("runs checkUrl on every hop", async () => {
		await expect(
			safeFetch("https://a.example/", {
				signal: AbortSignal.timeout(5000),
				maxBodyBytes: 1024,
				resolveHost: publicResolver,
				checkUrl: (url) => {
					if (url.hostname !== "a.example") throw new Error(`blocked ${url.hostname}`);
				},
				fetchValidatedUrl: async () =>
					new Response(null, { status: 307, headers: { location: "https://b.example/" } }),
			}),
		).rejects.toThrow("blocked b.example");
	});

	it("stops at the redirect limit", async () => {
		let hops = 0;
		await expect(
			safeFetch("https://a.example/0", {
				signal: AbortSignal.timeout(5000),
				maxBodyBytes: 1024,
				maxRedirects: 3,
				label: "Thing",
				resolveHost: publicResolver,
				fetchValidatedUrl: async () => {
					hops++;
					return new Response(null, { status: 302, headers: { location: `/${hops}` } });
				},
			}),
		).rejects.toThrow("Thing exceeded redirect limit");
		expect(hops).toBe(4);
	});

	it("sends method, body, and headers through the transport", async () => {
		let captured: RequestInit | undefined;
		await safeFetch("https://a.example/api", {
			signal: AbortSignal.timeout(5000),
			maxBodyBytes: 1024,
			method: "POST",
			body: '{"q":1}',
			headers: { "content-type": "application/json" },
			maxRedirects: 0,
			resolveHost: publicResolver,
			fetchValidatedUrl: async (_url, _address, init) => {
				captured = init;
				return new Response("{}");
			},
		});
		expect(captured?.method).toBe("POST");
		expect(captured?.body).toBe('{"q":1}');
		expect(captured?.redirect).toBe("manual");
		expect(new Headers(captured?.headers).get("content-type")).toBe("application/json");
	});
});

describe("pinned transport", () => {
	it("connects to the validated address and enforces the body cap", async () => {
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req) =>
				new URL(req.url).pathname === "/big"
					? new Response("x".repeat(2048))
					: new Response(`${req.method} ok`, { headers: { "x-test": "1" } }),
		});
		try {
			const ok = await fetchValidatedUrl(
				new URL(`http://127.0.0.1:${server.port}/small`),
				"127.0.0.1",
				{ method: "POST", body: "{}" },
				{ maxBodyBytes: 1024 },
			);
			expect(await ok.text()).toBe("POST ok");
			expect(ok.headers.get("x-test")).toBe("1");
			await expect(
				fetchValidatedUrl(
					new URL(`http://127.0.0.1:${server.port}/big`),
					"127.0.0.1",
					{},
					{ maxBodyBytes: 1024, label: "Probe" },
				),
			).rejects.toThrow("Probe body exceeds size limit");
		} finally {
			server.stop(true);
		}
	});
});

describe("helpers", () => {
	it("redirectLocation only reports redirect statuses", () => {
		expect(redirectLocation(new Response(null, { status: 302, headers: { location: "/x" } }))).toBe(
			"/x",
		);
		expect(redirectLocation(new Response("", { status: 200, headers: { location: "/x" } }))).toBe(
			null,
		);
	});

	it("readBoundedBody rejects past the cap", async () => {
		expect(new TextDecoder().decode(await readBoundedBody(new Response("abc"), 10))).toBe("abc");
		await expect(readBoundedBody(new Response("abcdef"), 3, "B")).rejects.toThrow(
			"B body exceeds size limit",
		);
	});

	it("raceAbort rejects when the signal fires first", async () => {
		const controller = new AbortController();
		const pending = raceAbort(new Promise<never>(() => {}), controller.signal);
		controller.abort(new Error("deadline"));
		await expect(pending).rejects.toThrow("deadline");
	});
});

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, putStaticCredential, setWebSearchProviderSetting } from "@bound/core";
import { type WebSearchProviderId, webSearchCredentialId } from "@bound/shared";
import {
	extractJsonRpcResponse,
	parseExaText,
	parseRetryAfter,
	WEB_SEARCH_ADAPTERS,
	type WebSearchHttp,
	type WebSearchProviderAdapter,
	WebSearchProviderError,
	type WebSearchResult,
} from "../providers";
import { formatWebSearchResults, WEB_SEARCH_QUOTA_COOLDOWN_MS, WebSearchService } from "../service";

const SITE = "site-ws";
const KEY_ID = `vk_${"a".repeat(32)}`;
const KEY = new Uint8Array(32).fill(7);

type Behavior = (query: string, apiKey: string | undefined) => WebSearchResult[];

function fakeAdapter(
	id: WebSearchProviderId,
	behavior: Behavior,
	calls: string[],
	keyless = true,
): WebSearchProviderAdapter {
	return {
		id,
		keyless,
		search: async (query, apiKey) => {
			calls.push(id);
			return behavior(query, apiKey);
		},
	};
}

const ok =
	(id: string): Behavior =>
	(query) => [{ url: `https://${id}.example/${encodeURIComponent(query)}`, title: id }];

const fail =
	(id: WebSearchProviderId, kind: "rate_limit" | "quota" | "auth" | "failed", retry?: number) =>
	(): WebSearchResult[] => {
		throw new WebSearchProviderError(id, kind, `${kind}!`, retry);
	};

describe("WebSearchService", () => {
	let db: Database;
	let now: number;
	let calls: string[];

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		now = 1_000_000;
		calls = [];
	});

	function service(
		behaviors: Partial<Record<WebSearchProviderId, Behavior>>,
		opts: { env?: Record<string, string>; random?: () => number; vault?: boolean } = {},
	) {
		const adapters: Partial<Record<WebSearchProviderId, WebSearchProviderAdapter>> = {};
		for (const id of ["exa", "firecrawl", "parallel", "tinyfish", "tavily"] as const) {
			adapters[id] = fakeAdapter(id, behaviors[id] ?? fail(id, "failed"), calls, id !== "tavily");
		}
		return new WebSearchService({
			db,
			env: opts.env ?? {},
			now: () => now,
			random: opts.random ?? (() => 0),
			adapters,
			resolveVaultKey: opts.vault ? (id) => (id === KEY_ID ? KEY : null) : null,
		});
	}

	const search = (svc: WebSearchService, threadId?: string) =>
		svc.search({
			query: "bun sqlite",
			threadId,
			policy: "allow",
			signal: AbortSignal.timeout(5000),
		});

	it("defaults to random and keeps a thread on its provider", async () => {
		const svc = service({ exa: ok("exa"), firecrawl: ok("firecrawl") });
		const first = await search(svc, "t1");
		expect(first.ok && first.provider).toBe("exa");
		// Even if the random source would now pick another provider, affinity holds.
		const svc2Random = { value: 0.99 };
		const sticky = new WebSearchService({
			db,
			env: {},
			now: () => now,
			random: () => svc2Random.value,
			adapters: {
				exa: fakeAdapter("exa", ok("exa"), calls),
				firecrawl: fakeAdapter("firecrawl", ok("firecrawl"), calls),
			},
		});
		svc2Random.value = 0;
		await search(sticky, "t9");
		svc2Random.value = 0.99;
		const again = await search(sticky, "t9");
		expect(again.ok && again.provider).toBe("exa");
	});

	it("excludes Tavily from random mode until a key exists", async () => {
		const svc = service({ exa: ok("exa") });
		expect(svc.status().find((s) => s.id === "tavily")?.eligible).toBe(false);
		const keyed = service({ exa: ok("exa") }, { env: { TAVILY_API_KEY: "tv-key" } });
		const tavily = keyed.status().find((s) => s.id === "tavily");
		expect(tavily).toMatchObject({ eligible: true, key: "env" });
	});

	it("fails over on 429 honoring Retry-After, then returns after it lapses", async () => {
		let exaLimited = true;
		const svc = service({
			exa: (q, k) => (exaLimited ? fail("exa", "rate_limit", 30_000)() : ok("exa")(q, k)),
			firecrawl: ok("firecrawl"),
		});
		const first = await search(svc, "t1");
		expect(first.ok && first.provider).toBe("firecrawl");
		expect(first.ok && first.failedOver[0]).toContain("exa");
		const exaStatus = svc.status().find((s) => s.id === "exa");
		expect(exaStatus?.cooldown_until).toBe(new Date(now + 30_000).toISOString());

		// The thread now sticks to firecrawl.
		const second = await search(svc, "t1");
		expect(second.ok && second.provider).toBe("firecrawl");

		exaLimited = false;
		now += 31_000;
		expect(svc.status().find((s) => s.id === "exa")?.cooldown_until).toBeNull();
		const fresh = await search(svc, "t2");
		expect(fresh.ok && fresh.provider).toBe("exa");
	});

	it("puts quota exhaustion on a 15-minute cooldown", async () => {
		const svc = service({ exa: fail("exa", "quota"), firecrawl: ok("firecrawl") });
		await search(svc, "t1");
		expect(svc.status().find((s) => s.id === "exa")?.cooldown_until).toBe(
			new Date(now + WEB_SEARCH_QUOTA_COOLDOWN_MS).toISOString(),
		);
	});

	it("surfaces auth errors without failing over", async () => {
		const svc = service({ exa: fail("exa", "auth"), firecrawl: ok("firecrawl") });
		const out = await search(svc, "t1");
		expect(out).toEqual({ ok: false, error: "exa: auth!" });
		expect(calls).toEqual(["exa"]);
	});

	it("reports when every provider failed", async () => {
		const svc = service({});
		const out = await search(svc, "t1");
		expect(out.ok).toBe(false);
		expect(!out.ok && out.error).toContain("every web search provider failed");
		const again = await search(svc, "t1");
		expect(!again.ok && again.error).toContain("cooling down");
	});

	it("pins a configured provider and never fails over", async () => {
		setWebSearchProviderSetting(db, "firecrawl", SITE);
		const svc = service({ firecrawl: fail("firecrawl", "rate_limit"), exa: ok("exa") });
		const out = await search(svc);
		expect(out).toEqual({ ok: false, error: "firecrawl: rate_limit!" });
		const cooling = await search(svc);
		expect(!cooling.ok && cooling.error).toContain("cooling down");
		expect(calls).toEqual(["firecrawl"]);
	});

	it("is off when the selection is false and fails closed when invalid", async () => {
		setWebSearchProviderSetting(db, false, SITE);
		expect(await search(service({ exa: ok("exa") }))).toEqual({
			ok: false,
			error: "web search is turned off (websearch.provider is false)",
		});
		db.query("UPDATE cluster_config SET value = 'nope' WHERE key = 'websearch.provider'").run();
		const invalid = await search(service({ exa: ok("exa") }));
		expect(!invalid.ok && invalid.error).toContain("invalid");
	});

	it("prefers a replicated credential over the environment for BYOK keys", async () => {
		const sealed = putStaticCredential(
			db,
			SITE,
			{
				id: webSearchCredentialId("tavily"),
				kind: "secret",
				scope_type: "provider",
				scope_id: "websearch:tavily",
				payload: { kind: "secret", value: "from-vault" },
			},
			{ keyId: KEY_ID, key: KEY },
		);
		expect(sealed.ok).toBe(true);
		setWebSearchProviderSetting(db, "tavily", SITE);
		const seen: Array<string | undefined> = [];
		const svc = service(
			{
				tavily: (_q, key) => {
					seen.push(key);
					return [{ url: "https://t.example/" }];
				},
			},
			{ env: { TAVILY_API_KEY: "from-env" }, vault: true },
		);
		expect((await search(svc)).ok).toBe(true);
		expect(seen).toEqual(["from-vault"]);
		expect(svc.status().find((s) => s.id === "tavily")?.key).toBe("credential");

		const envOnly = service(
			{
				tavily: (_q, key) => {
					seen.push(key);
					return [];
				},
			},
			{ env: { TAVILY_API_KEY: "from-env" } },
		);
		await search(envOnly);
		expect(seen.at(-1)).toBe("from-env");
	});

	it("routes provider HTTP through the SSRF guard and allowed_hosts", async () => {
		const requests: string[] = [];
		const svc = new WebSearchService({
			db,
			env: { TAVILY_API_KEY: "k" },
			now: () => now,
			random: () => 0,
			adapters: { exa: WEB_SEARCH_ADAPTERS.tavily },
		});
		setWebSearchProviderSetting(db, "tavily", SITE);
		const blocked = await svc.search({
			query: "q",
			policy: { allowedHosts: ["example.com"] },
			signal: AbortSignal.timeout(5000),
			transport: {
				resolveHost: async () => ["93.184.216.34"],
				fetchValidatedUrl: async (url) => {
					requests.push(url.href);
					return new Response("{}");
				},
			},
		});
		expect(!blocked.ok && blocked.error).toContain("allowed_hosts");
		expect(requests).toHaveLength(0);

		const allowed = await svc.search({
			query: "q",
			policy: { allowedHosts: ["api.tavily.com"] },
			signal: AbortSignal.timeout(5000),
			transport: {
				resolveHost: async () => ["93.184.216.34"],
				fetchValidatedUrl: async (url, _address, init) => {
					requests.push(url.href);
					expect(init.method).toBe("POST");
					return new Response(
						JSON.stringify({ results: [{ url: "https://r.example/", title: "R", content: "c" }] }),
					);
				},
			},
		});
		expect(allowed.ok && allowed.results).toEqual([
			{ url: "https://r.example/", title: "R", content: "c" },
		]);
		expect(requests).toEqual(["https://api.tavily.com/search"]);
	});
});

describe("formatWebSearchResults", () => {
	it("renders Markdown sections with optional Published lines", () => {
		expect(
			formatWebSearchResults("q", [
				{ url: "https://a.example/", title: "A [x]", content: "body", published: "2026-01-01" },
				{ url: "https://b.example/" },
			]),
		).toBe(
			"## [A \\[x\\]](https://a.example/)\nPublished: 2026-01-01\n\nbody\n\n## [https://b.example/](https://b.example/)",
		);
		expect(formatWebSearchResults("q", [])).toBe('No results for "q".');
	});
});

describe("provider adapters", () => {
	function recordingHttp(
		responses: Array<Partial<{ status: number; text: string; headers: Record<string, string> }>>,
	) {
		const sent: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
		const http: WebSearchHttp = async (req) => {
			sent.push(req);
			const next = responses.shift() ?? {};
			return {
				status: next.status ?? 200,
				headers: new Headers(next.headers ?? {}),
				text: next.text ?? "",
			};
		};
		return { http, sent };
	}

	const mcpText = (text: string) =>
		JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } });

	it("exa parses text blocks and passes the key as a query parameter", async () => {
		const { http, sent } = recordingHttp([
			{
				text: `event: message\ndata: ${mcpText(
					"Title: One\nURL: https://one.example/\nPublished: 2026-02-03T00:00:00.000Z\nText: hello\n\n---\n\nTitle: N/A\nURL: https://two.example/\nText: second",
				)}\n\n`,
			},
		]);
		const results = await WEB_SEARCH_ADAPTERS.exa.search("q", "exa-key", http);
		expect(results).toEqual([
			{
				url: "https://one.example/",
				title: "One",
				content: "hello",
				published: "2026-02-03T00:00:00.000Z",
			},
			{ url: "https://two.example/", content: "second" },
		]);
		expect(sent[0].url).toBe("https://mcp.exa.ai/mcp?exaApiKey=exa-key");
		expect(sent[0].headers["user-agent"]).toStartWith("bound/");
		expect(sent[0].body).toMatchObject({
			method: "tools/call",
			params: { name: "web_search_exa" },
		});
	});

	it("firecrawl parses data.web and sends a bearer key", async () => {
		const { http, sent } = recordingHttp([
			{
				text: mcpText(
					JSON.stringify({
						data: { web: [{ url: "https://f.example/", title: "F", description: "d" }] },
					}),
				),
			},
		]);
		expect(await WEB_SEARCH_ADAPTERS.firecrawl.search("q", "fk", http)).toEqual([
			{ url: "https://f.example/", title: "F", content: "d" },
		]);
		expect(sent[0].headers.authorization).toBe("Bearer fk");
	});

	it("parallel reads structuredContent results", async () => {
		const { http } = recordingHttp([
			{
				text: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: {
						content: [{ type: "text", text: "ignored" }],
						structuredContent: {
							results: [
								{
									url: "https://p.example/",
									title: "P",
									publish_date: "2025-05-05",
									excerpts: ["a", "b"],
								},
							],
						},
					},
				}),
			},
		]);
		const [hit] = await WEB_SEARCH_ADAPTERS.parallel.search("q", undefined, http);
		expect(hit).toMatchObject({ url: "https://p.example/", title: "P", content: "a\n\nb" });
		expect(hit.published).toStartWith("2025-05-05");
	});

	it("tinyfish goes keyless without a key and opens a session with one", async () => {
		const keyless = recordingHttp([
			{
				text: mcpText(
					JSON.stringify({ results: [{ url: "https://t.example/", title: "T", snippet: "s" }] }),
				),
			},
		]);
		expect(await WEB_SEARCH_ADAPTERS.tinyfish.search("q", undefined, keyless.http)).toEqual([
			{ url: "https://t.example/", title: "T", content: "s" },
		]);
		expect(keyless.sent[0].headers["x-tinyfish-access-mode"]).toBe("keyless");

		const keyed = recordingHttp([
			{
				text: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
				headers: { "mcp-session-id": "sess" },
			},
			{ status: 202 },
			{ text: mcpText(JSON.stringify({ results: [] })) },
		]);
		await WEB_SEARCH_ADAPTERS.tinyfish.search("q", "tk", keyed.http);
		expect(keyed.sent.map((s) => (s.body as { method: string }).method)).toEqual([
			"initialize",
			"notifications/initialized",
			"tools/call",
		]);
		expect(keyed.sent[2].headers["mcp-session-id"]).toBe("sess");
		expect(keyed.sent[2].headers["x-api-key"]).toBe("tk");
	});

	it("tavily requires a key and parses results", async () => {
		await expect(
			WEB_SEARCH_ADAPTERS.tavily.search("q", undefined, recordingHttp([]).http),
		).rejects.toMatchObject({
			kind: "auth",
		});
		const { http, sent } = recordingHttp([
			{
				text: JSON.stringify({
					results: [{ url: "https://v.example/", title: "V", content: "c" }],
				}),
			},
		]);
		expect(await WEB_SEARCH_ADAPTERS.tavily.search("q", "tv", http)).toEqual([
			{ url: "https://v.example/", title: "V", content: "c" },
		]);
		expect(sent[0].headers.authorization).toBe("Bearer tv");
		expect(sent[0].body).toMatchObject({ query: "q", max_results: 8 });
	});

	it("classifies HTTP and MCP tool failures", async () => {
		const cases: Array<[number, string, string]> = [
			[429, "rate_limit", ""],
			[402, "quota", ""],
			[432, "quota", ""],
			[401, "auth", ""],
			[403, "auth", ""],
			[500, "failed", ""],
		];
		for (const [status, kind] of cases) {
			const { http } = recordingHttp([{ status, text: "x", headers: { "retry-after": "12" } }]);
			const error = await WEB_SEARCH_ADAPTERS.exa.search("q", undefined, http).catch((e) => e);
			expect(error).toBeInstanceOf(WebSearchProviderError);
			expect(error.kind).toBe(kind);
			if (status === 429) expect(error.retryAfterMs).toBe(12_000);
		}
		const toolError = recordingHttp([
			{
				text: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: { isError: true, content: [{ type: "text", text: "quota hit" }] },
				}),
			},
		]);
		await expect(
			WEB_SEARCH_ADAPTERS.exa.search("q", undefined, toolError.http),
		).rejects.toMatchObject({
			kind: "quota",
			message: "quota hit",
		});
		const rpcError = recordingHttp([
			{ text: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "bad" } }) },
		]);
		await expect(
			WEB_SEARCH_ADAPTERS.exa.search("q", undefined, rpcError.http),
		).rejects.toMatchObject({
			kind: "failed",
		});
	});

	it("helpers parse Retry-After, SSE bodies, and Exa text", () => {
		expect(parseRetryAfter("5")).toBe(5000);
		expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
		expect(parseRetryAfter(null)).toBeUndefined();
		expect(
			extractJsonRpcResponse('data: {"jsonrpc":"2.0","method":"note"}\ndata: {"id":1,"result":{}}'),
		).toEqual({
			id: 1,
			result: {},
		});
		expect(extractJsonRpcResponse("garbage")).toBeUndefined();
		expect(parseExaText("no url here")).toEqual([]);
	});
});

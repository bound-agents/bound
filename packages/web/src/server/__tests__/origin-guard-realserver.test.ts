import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { get } from "node:http";
import { BoundClient } from "@bound/client";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { createWebServer, type WebServer } from "../start";

// Cross-origin browser protection against a live Bun.serve listener: the web
// API has no authentication (#21), so a foreign page must not open /ws or
// create threads and checks, while same-origin pages and Origin-less clients
// (boundless, boundctl, curl) keep working.

const FOREIGN = "https://evil.example";

let db: Database;
let server: WebServer;
let base: string;

beforeEach(async () => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", "origin-test-site");
	server = await createWebServer(db, new TypedEventEmitter(), {
		port: 0,
		host: "127.0.0.1",
		operatorUserId: "test-operator",
	});
	await server.start();
	base = `127.0.0.1:${server.port()}`;
});

afterEach(async () => {
	await server.stop();
	db.close();
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
	return fetch(`http://${base}${path}`, {
		method: "POST",
		// text/plain: what a cross-origin page sends to skip the CORS preflight.
		headers: { "content-type": "text/plain", ...headers },
		body: JSON.stringify(body),
	});
}

/** Use a literal request target, without fetch's URL normalization. */
function rawGet(path: string, headers: Record<string, string> = {}) {
	return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
		get({ hostname: "127.0.0.1", port: server.port(), path, headers }, (res) => {
			res.setEncoding("utf8");
			let body = "";
			res.on("data", (chunk: string) => {
				body += chunk;
			});
			res.on("end", () => resolve({ status: res.statusCode, body }));
			res.on("error", reject);
		}).on("error", reject);
	});
}

const foreignHeaders: Array<[string, Record<string, string>]> = [
	["Sec-Fetch-Site", { "sec-fetch-site": "cross-site" }],
	["Origin", { origin: FOREIGN }],
];

const rejected = { status: 403, body: JSON.stringify({ error: "Cross-origin request rejected" }) };
const check = (name: string) => ({
	name,
	command: "true",
	trigger_mode: "on_nonzero",
	interval_seconds: 600,
});

function countRows(table: "threads" | "checks"): number {
	return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** Resolve with "open" or "rejected" once the handshake settles. */
function openSocket(headers?: Record<string, string>): Promise<"open" | "rejected"> {
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://${base}/ws`, headers ? { headers } : undefined);
		ws.onopen = () => {
			ws.close();
			resolve("open");
		};
		ws.onerror = () => resolve("rejected");
	});
}

describe("web server cross-origin guard", () => {
	it("rejects simple cross-origin POSTs to /api/threads and /api/checks", async () => {
		const threads = await post("/api/threads", {}, { origin: FOREIGN });
		expect(threads.status).toBe(403);
		expect(await threads.json()).toEqual({ error: "Cross-origin request rejected" });
		expect((await post("/api/checks", check("evil"), { origin: FOREIGN })).status).toBe(403);
		expect(countRows("threads")).toBe(0);
		expect(countRows("checks")).toBe(0);
	});

	it("rejects Origin: null and cross-site fetch metadata", async () => {
		expect((await post("/api/checks", check("framed"), { origin: "null" })).status).toBe(403);
		const read = await fetch(`http://${base}/api/threads`, {
			headers: { "sec-fetch-site": "cross-site" },
		});
		expect(read.status).toBe(403);
		expect(countRows("checks")).toBe(0);
	});

	for (const [header, headers] of foreignHeaders) {
		for (const path of [
			"/%61pi/threads",
			"/%761/responses",
			"/api/%74hreads",
			"/a/%2e%2e/%61pi/threads",
		]) {
			it(`rejects GET ${path} with cross-origin ${header} before dispatch`, async () => {
				expect(await rawGet(path, headers)).toEqual(rejected);
			});
		}

		it(`does not route other path aliases to API handlers with cross-origin ${header}`, async () => {
			for (const path of ["/%2561pi/threads", "/api%2Fthreads", "//api/threads", "/API/threads"]) {
				expect((await rawGet(path, headers)).status).toBe(404);
			}
		});
	}

	it("allows a valid encoded API GET from a same-origin browser", async () => {
		const plain = await rawGet("/api/threads");
		expect(plain.status).toBe(200);
		expect(await rawGet("/%61pi/threads", { origin: `http://${base}` })).toEqual(plain);
	});

	it("rejects malformed path encodings even without browser headers", async () => {
		for (const path of ["/%61pi%/threads", "/api/threads/%2G", "/api/threads/%FF"]) {
			for (const headers of [{}, ...foreignHeaders.map(([, headers]) => headers)]) {
				expect(await rawGet(path, headers)).toEqual({
					status: 400,
					body: JSON.stringify({ error: "Invalid request path" }),
				});
			}
		}
	});

	it("looks up preview paths without interpreting literal percent sequences", async () => {
		const paths = ["100%.txt", "/nested/50%off.md", "dir/%41.txt", "dir/A.txt", "dir/雪 #?.txt"];
		const now = new Date().toISOString();
		for (const [index, path] of paths.entries()) {
			insertRow(
				db,
				"files",
				{
					id: `file-${index}`,
					path,
					content: `content-${index}`,
					is_binary: 0,
					size_bytes: 9,
					created_at: now,
					modified_at: now,
					host_origin: "origin-test-site",
				},
				"origin-test-site",
			);
		}
		const client = new BoundClient(`http://${base}`);
		for (const [index, path] of paths.entries()) {
			expect(await client.getFile(path)).toMatchObject({ path, content: `content-${index}` });
		}
	});

	it("accepts same-origin browser requests and clients without an Origin", async () => {
		const sameOrigin = await post(
			"/api/threads",
			{},
			{ origin: `http://${base}`, "sec-fetch-site": "same-origin" },
		);
		expect(sameOrigin.status).toBe(201);
		expect((await post("/api/checks", check("cli"))).status).toBe(201);
		expect((await fetch(`http://${base}/api/threads`)).status).toBe(200);
		expect(countRows("threads")).toBeGreaterThanOrEqual(1);
		expect(countRows("checks")).toBe(1);
	});

	it("accepts the public origin a reverse proxy forwards", async () => {
		const proxied = await post(
			"/api/threads",
			{},
			{ origin: "https://bound.example.net", "x-forwarded-host": "bound.example.net" },
		);
		expect(proxied.status).toBe(201);
	});

	it("refuses a /ws upgrade from a foreign or null origin", async () => {
		expect(await openSocket({ origin: FOREIGN })).toBe("rejected");
		expect(await openSocket({ origin: "null" })).toBe("rejected");
		const res = await fetch(`http://${base}/ws`, {
			headers: {
				upgrade: "websocket",
				connection: "Upgrade",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
				origin: FOREIGN,
			},
		});
		expect(res.status).toBe(403);
	});

	it("opens /ws for a same-origin page and for clients without an Origin", async () => {
		expect(await openSocket({ origin: `http://${base}` })).toBe("open");
		expect(await openSocket()).toBe("open");
	});
});

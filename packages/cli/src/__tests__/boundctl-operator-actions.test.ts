import { describe, expect, it } from "bun:test";
import { type CliIO, main } from "../boundctl-main";

/**
 * boundctl entry points for the operator actions: `sync-reconnect` (#377) and
 * `catalog-refresh` (#372). Each POSTs to the local web API; a fake daemon on an
 * ephemeral port records the request and returns the scripted response, so the
 * dispatch, flag, and success/failure exit arms all run through `main()`.
 */

function captureIO(): { io: CliIO; errors: string[] } {
	const errors: string[] = [];
	return { io: { log: () => {}, error: (m) => errors.push(m) }, errors };
}

function json(body: unknown, status: number): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

async function withDaemon(
	path: string,
	response: () => Response,
	run: (url: string, hits: () => Array<{ method: string; path: string }>) => Promise<void>,
): Promise<void> {
	const hits: Array<{ method: string; path: string }> = [];
	const server = Bun.serve({
		port: 0,
		hostname: "localhost",
		fetch(req) {
			const p = new URL(req.url).pathname;
			hits.push({ method: req.method, path: p });
			return p === path ? response() : new Response("not found", { status: 404 });
		},
	});
	try {
		await run(`http://localhost:${server.port}`, () => hits);
	} finally {
		server.stop(true);
	}
}

describe("boundctl sync-reconnect", () => {
	it("POSTs /api/status/sync-reconnect and exits 0 on 202", async () => {
		for (const result of ["cycling", "dialing", "in_progress"]) {
			await withDaemon(
				"/api/status/sync-reconnect",
				() => json({ result }, 202),
				async (url, hits) => {
					const { io, errors } = captureIO();
					expect(await main(["sync-reconnect", "--url", url], io)).toBe(0);
					expect(errors).toEqual([]);
					expect(hits()).toEqual([{ method: "POST", path: "/api/status/sync-reconnect" }]);
				},
			);
		}
	});

	it("exits 1 with the daemon's reason when refused on the hub", async () => {
		await withDaemon(
			"/api/status/sync-reconnect",
			() => json({ error: "This host is the hub", reason: "hub_role" }, 409),
			async (url) => {
				const { io, errors } = captureIO();
				expect(await main(["sync-reconnect", "--url", url], io)).toBe(1);
				const text = errors.join("\n");
				expect(text).toContain("sync-reconnect failed");
				expect(text).toContain("HTTP 409");
				expect(text).toContain("This host is the hub");
			},
		);
	});

	it("exits 1 when the daemon is unreachable", async () => {
		const { io, errors } = captureIO();
		expect(await main(["sync-reconnect", "--url", "http://localhost:1"], io)).toBe(1);
		expect(errors.join("\n")).toContain("sync-reconnect failed");
	});
});

describe("boundctl catalog-refresh", () => {
	it("POSTs /api/status/catalog-refresh and exits 0 on updated / not-modified", async () => {
		for (const status of ["updated", "not-modified"]) {
			await withDaemon(
				"/api/status/catalog-refresh",
				() =>
					json(
						{ status, fetched_at: "2026-12-02T00:00:00.000Z", not_ready: ["bedrock-main-x"] },
						200,
					),
				async (url, hits) => {
					const { io, errors } = captureIO();
					expect(await main(["catalog-refresh", "--url", url], io)).toBe(0);
					expect(errors).toEqual([]);
					expect(hits()).toEqual([{ method: "POST", path: "/api/status/catalog-refresh" }]);
				},
			);
		}
	});

	it("exits 1 when the fetch errored, after the gate re-ran", async () => {
		await withDaemon(
			"/api/status/catalog-refresh",
			() => json({ status: "error", fetched_at: null, not_ready: [] }, 200),
			async (url) => {
				const { io, errors } = captureIO();
				expect(await main(["catalog-refresh", "--url", url], io)).toBe(1);
				expect(errors.join("\n")).toContain("models.dev fetch failed");
			},
		);
	});

	it("exits 1 when the action is unavailable (503)", async () => {
		await withDaemon(
			"/api/status/catalog-refresh",
			() => json({ error: "models.dev refresh not available" }, 503),
			async (url) => {
				const { io, errors } = captureIO();
				expect(await main(["catalog-refresh", "--url", url], io)).toBe(1);
				expect(errors.join("\n")).toContain("HTTP 503");
			},
		);
	});

	it("exits 1 with the daemon's detail when the catalog pass failed, then 0 once it succeeds", async () => {
		let fail = true;
		await withDaemon(
			"/api/status/catalog-refresh",
			() =>
				fail
					? json(
							{
								error: "Catalog resolve/gate/apply/advertise pass failed",
								details: "Error: gate boom",
								status: "not-modified",
								fetched_at: null,
								not_ready: ["stale"],
							},
							500,
						)
					: json({ status: "not-modified", fetched_at: null, not_ready: [] }, 200),
			async (url) => {
				const first = captureIO();
				expect(await main(["catalog-refresh", "--url", url], first.io)).toBe(1);
				const text = first.errors.join("\n");
				expect(text).toContain("HTTP 500");
				expect(text).toContain("gate boom");

				fail = false;
				const second = captureIO();
				expect(await main(["catalog-refresh", "--url", url], second.io)).toBe(0);
				expect(second.errors).toEqual([]);
			},
		);
	});
});

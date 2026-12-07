import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { type CliIO, main } from "../boundctl-main";
import { runMemorySet } from "../commands/memory";

/**
 * `boundctl memory` (#469) is a thin BoundClient over `/api/memory`. These
 * tests drive main() against a fake daemon on an ephemeral port and assert the
 * request each subcommand sends plus the operator-facing output.
 */

interface Recorded {
	method: string;
	path: string;
	query: URLSearchParams;
	body: unknown;
}

function captureIO(): { io: CliIO; logs: string[]; errors: string[] } {
	const logs: string[] = [];
	const errors: string[] = [];
	return { io: { log: (m) => logs.push(m), error: (m) => errors.push(m) }, logs, errors };
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

const ENTRY = {
	key: "ops:rule",
	value: "Always run the gate.",
	tier: "pinned",
	source: "operator",
	agent: null,
	created_at: "2026-12-01T00:00:00.000Z",
	modified_at: "2026-12-02T00:00:00.000Z",
	last_accessed_at: null,
};

let server: ReturnType<typeof Bun.serve>;
let url: string;
let requests: Recorded[];
let handlers: Map<string, (r: Recorded) => Response>;

beforeEach(() => {
	requests = [];
	handlers = new Map();
	server = Bun.serve({
		port: 0,
		hostname: "localhost",
		async fetch(req) {
			const u = new URL(req.url);
			const body = req.headers.get("content-type")?.includes("json")
				? await req.json().catch(() => undefined)
				: undefined;
			const rec = { method: req.method, path: u.pathname, query: u.searchParams, body };
			requests.push(rec);
			const handler = handlers.get(`${req.method} ${u.pathname}`);
			return handler ? handler(rec) : new Response("not found", { status: 404 });
		},
	});
	url = `http://localhost:${server.port}`;
});

afterEach(() => {
	server.stop(true);
});

describe("boundctl memory", () => {
	it("list forwards filters and prints a table", async () => {
		handlers.set("GET /api/memory/entries", () =>
			json({ entries: [ENTRY], total: 3, limit: 1, offset: 0 }),
		);
		const { io, logs } = captureIO();
		const code = await main(
			[
				"memory",
				"list",
				"--tier",
				"pinned",
				"--prefix",
				"ops:",
				"--search",
				"gate",
				"--agent",
				"scout",
				"--limit",
				"1",
				"--url",
				url,
			],
			io,
		);
		expect(code).toBe(0);
		const q = requests[0]?.query;
		expect(q?.get("tier")).toBe("pinned");
		expect(q?.get("prefix")).toBe("ops:");
		expect(q?.get("q")).toBe("gate");
		expect(q?.get("agent")).toBe("scout");
		expect(q?.get("limit")).toBe("1");
		expect(logs.join("\n")).toContain("ops:rule");
		expect(logs.at(-1)).toContain("Showing 1-1 of 3");
	});

	it("list rejects an unknown tier before calling the daemon", async () => {
		const { io, errors } = captureIO();
		expect(await main(["memory", "list", "--tier", "hot", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("--tier must be one of");
		expect(requests).toHaveLength(0);
	});

	it("search joins its words into the substring query", async () => {
		handlers.set("GET /api/memory/entries", () =>
			json({ entries: [], total: 0, limit: 100, offset: 0 }),
		);
		const { io, logs } = captureIO();
		expect(await main(["memory", "search", "run", "gate", "--url", url], io)).toBe(0);
		expect(requests[0]?.query.get("q")).toBe("run gate");
		expect(logs).toContain("No memories found.");
	});

	it("get prints metadata, edges, and the value", async () => {
		handlers.set("GET /api/memory/entry", () =>
			json({
				entry: ENTRY,
				edges: [
					{
						source_key: "ops:rule",
						target_key: "ops:why",
						relation: "informs",
						weight: 1,
						context: null,
						direction: "out",
						modified_at: ENTRY.modified_at,
					},
				],
			}),
		);
		const { io, logs } = captureIO();
		expect(await main(["memory", "get", "ops:rule", "--url", url], io)).toBe(0);
		expect(requests[0]?.query.get("key")).toBe("ops:rule");
		const out = logs.join("\n");
		expect(out).toContain("Tier:          pinned");
		expect(out).toContain("--> [informs, w=1] ops:why");
		expect(out).toContain("Always run the gate.");
	});

	it("get maps a 404 to a failure", async () => {
		handlers.set("GET /api/memory/entry", () => json({ error: "Memory not found: x" }, 404));
		const { io, errors } = captureIO();
		expect(await main(["memory", "get", "x", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("memory get failed: Memory not found: x");
	});

	it("set reads the value from --file and sends tier + agent", async () => {
		handlers.set("PUT /api/memory/entry", () => json({ entry: ENTRY, created: true }, 201));
		const dir = mkdtempSync(join(tmpdir(), "memory-cli-"));
		try {
			const file = join(dir, "value.md");
			writeFileSync(file, "Always run the gate.");
			const { io, logs } = captureIO();
			const code = await main(
				[
					"memory",
					"set",
					"ops:rule",
					"--file",
					file,
					"--tier",
					"pinned",
					"--agent",
					"scout",
					"--url",
					url,
				],
				io,
			);
			expect(code).toBe(0);
			expect(requests[0]?.body).toEqual({
				key: "ops:rule",
				value: "Always run the gate.",
				tier: "pinned",
				agent: "scout",
			});
			expect(logs.at(-1)).toContain("Memory created: ops:rule [pinned]");
		} finally {
			cleanupTmpDirSync(dir);
		}
	});

	it("set surfaces a pinned-cap 409 from the daemon", async () => {
		handlers.set("PUT /api/memory/entry", () =>
			json({ error: "pinned-memory count cap reached (10/10)." }, 409),
		);
		const logs: string[] = [];
		await expect(
			runMemorySet(
				"k",
				{ url, tier: "pinned" },
				(l) => logs.push(l),
				async () => "value",
			),
		).rejects.toThrow("count cap reached");
	});

	it("set refuses an empty stdin value", async () => {
		await expect(
			runMemorySet(
				"k",
				{ url },
				() => {},
				async () => "",
			),
		).rejects.toThrow("Refusing to store an empty value");
		expect(requests).toHaveLength(0);
	});

	it("tier sends a tier-only update", async () => {
		handlers.set("PUT /api/memory/entry", () =>
			json({ entry: { ...ENTRY, tier: "default" }, created: false }),
		);
		const { io, logs } = captureIO();
		expect(await main(["memory", "tier", "ops:rule", "default", "--url", url], io)).toBe(0);
		expect(requests[0]?.body).toEqual({ key: "ops:rule", tier: "default" });
		expect(logs.at(-1)).toBe("Memory ops:rule is now default.");
	});

	it("tier requires both a key and a tier", async () => {
		const { io, errors } = captureIO();
		expect(await main(["memory", "tier", "ops:rule", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("Usage: boundctl memory tier");
	});

	it("forget deletes one key, or prunes a prefix", async () => {
		handlers.set("DELETE /api/memory/entry", () =>
			json({ deleted: 1, edges_removed: 2, keys: ["ops:rule"] }),
		);
		handlers.set("POST /api/memory/forget", () => json({ deleted: 4, edges_removed: 0, keys: [] }));
		const one = captureIO();
		expect(await main(["memory", "forget", "ops:rule", "--url", url], one.io)).toBe(0);
		expect(requests[0]?.method).toBe("DELETE");
		expect(one.logs.at(-1)).toBe("Memory deleted: ops:rule (2 edge(s) also removed)");

		const many = captureIO();
		expect(await main(["memory", "forget", "--prefix", "tmp:", "--url", url], many.io)).toBe(0);
		expect(requests[1]?.body).toEqual({ prefix: "tmp:" });
		expect(many.logs.at(-1)).toBe("Deleted 4 memories with prefix: tmp:");
	});

	it("forget needs exactly one of key or --prefix", async () => {
		const none = captureIO();
		expect(await main(["memory", "forget", "--url", url], none.io)).toBe(1);
		expect(none.errors.join("\n")).toContain("A key or --prefix is required");
		const both = captureIO();
		expect(await main(["memory", "forget", "k", "--prefix", "p", "--url", url], both.io)).toBe(1);
		expect(both.errors.join("\n")).toContain("not both");
	});

	it("reports an unreachable daemon and unknown subcommands", async () => {
		const down = captureIO();
		expect(await main(["memory", "list", "--url", "http://127.0.0.1:1"], down.io)).toBe(1);
		expect(down.errors.join("\n")).toContain("Cannot reach bound at http://127.0.0.1:1");

		const unknown = captureIO();
		expect(await main(["memory", "frobnicate"], unknown.io)).toBe(1);
		expect(unknown.errors.join("\n")).toContain("unknown memory subcommand 'frobnicate'");

		const missing = captureIO();
		expect(await main(["memory"], missing.io)).toBe(1);
		expect(missing.errors.join("\n")).toContain(
			"boundctl memory {list|search|get|set|tier|forget}",
		);
	});
});

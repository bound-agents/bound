import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type CliIO, main } from "../boundctl-main";
import { parseScope, readCredentialPayload } from "../commands/credential";

/**
 * `boundctl credential` (#493) is a thin BoundClient over `/api/credentials`.
 * These tests drive main() against a fake daemon on an ephemeral port and
 * assert the request each subcommand sends, the operator-facing output, and
 * that no secret value is ever printed (R-CS6).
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

const META = {
	id: "custom:a",
	kind: "secret",
	scope_type: "custom",
	scope_id: "a",
	key_id: "vk_0123456789abcdef0123456789abcdef",
	generation: 2,
	updated_by: "site-a",
	refresh_owner: null,
	expires_at: null,
	status: "active",
	last_refreshed_at: null,
	last_error: null,
	created_at: "2026-12-07T00:00:00.000Z",
	modified_at: "2026-12-07T00:00:00.000Z",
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

describe("boundctl credential", () => {
	it("list forwards --scope and prints metadata only", async () => {
		handlers.set("GET /api/credentials", () =>
			json({ credentials: [META], vault_ready: true, active_key_id: META.key_id }),
		);
		const { io, logs } = captureIO();
		expect(await main(["credential", "list", "--scope", "custom", "--url", url], io)).toBe(0);
		expect(requests[0]?.query.get("scope_type")).toBe("custom");
		const out = logs.join("\n");
		expect(out).toContain("Vault: ready");
		expect(out).toContain("custom:a");
		expect(out).toContain(META.key_id);
	});

	it("list rejects an unknown scope before calling the daemon", async () => {
		const { io, errors } = captureIO();
		expect(await main(["credential", "list", "--scope", "bogus", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("scope type must be one of");
		expect(requests).toHaveLength(0);
	});

	it("set rejects a malformed --scope before calling the daemon", async () => {
		const { io, errors } = captureIO();
		expect(
			await main(
				["credential", "set", "custom:a", "--kind", "secret", "--scope", "custom", "--url", url],
				io,
			),
		).toBe(1);
		expect(errors.join("\n")).toContain("--scope must be <type>:<id>");
		expect(requests).toHaveLength(0);
	});

	it("delete, set-owner, rotate-key, and prune-keys hit the daemon routes", async () => {
		handlers.set("DELETE /api/credentials/custom%3Aa", () =>
			json({ deleted: true, credential: { ...META, generation: 3 } }),
		);
		handlers.set("GET /api/status/network", () =>
			json({
				hosts: [{ site_id: "site-laptop", host_name: "laptop" }],
				hub: null,
				syncState: [],
				localSiteId: "site-a",
			}),
		);
		handlers.set("POST /api/credentials/custom%3Aoauth/owner", (r) =>
			json({
				...META,
				id: "custom:oauth",
				kind: "oauth_bundle",
				refresh_owner: (r.body as { target_site_id: string }).target_site_id,
			}),
		);
		handlers.set("POST /api/credentials/rotate-key", () =>
			json({ key_id: "vk_ffffffffffffffffffffffffffffffff", re_sealed: ["custom:a"], failed: [] }),
		);
		handlers.set("POST /api/credentials/prune-keys", () => json({ pruned_key_ids: [META.key_id] }));

		const { io, logs } = captureIO();
		expect(await main(["credential", "delete", "custom:a", "--url", url], io)).toBe(0);
		expect(
			await main(["credential", "set-owner", "custom:oauth", "laptop", "--url", url], io),
		).toBe(0);
		expect(requests.find((r) => r.path.endsWith("/owner"))?.body).toEqual({
			target_site_id: "site-laptop",
		});
		expect(await main(["credential", "rotate-key", "--url", url], io)).toBe(0);
		expect(
			await main(["credential", "prune-keys", "--key-id", META.key_id, "--url", url], io),
		).toBe(0);
		expect(requests.find((r) => r.path.endsWith("/prune-keys"))?.body).toEqual({
			key_id: META.key_id,
		});
		const out = logs.join("\n");
		expect(out).toContain("Deleted custom:a (tombstone generation 3)");
		expect(out).toContain("owner site-laptop");
		expect(out).toContain("active key is now vk_ffffffffffffffffffffffffffffffff");
		expect(out).toContain(`Pruned ${META.key_id}`);
	});

	it("prune-keys surfaces key_in_use as a failure", async () => {
		handlers.set("POST /api/credentials/prune-keys", () =>
			json({ status: "rejected", error: "key_in_use", count: 2 }, 409),
		);
		const { io, errors } = captureIO();
		expect(await main(["credential", "prune-keys", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("key_in_use (HTTP 409)");
	});

	it("rotate-key exits non-zero when a credential failed to re-seal", async () => {
		handlers.set("POST /api/credentials/rotate-key", () =>
			json({
				key_id: "vk_ffffffffffffffffffffffffffffffff",
				re_sealed: [],
				failed: [{ id: "custom:oauth", error: "owner_unreachable" }],
			}),
		);
		const { io, logs, errors } = captureIO();
		expect(await main(["credential", "rotate-key", "--url", url], io)).toBe(1);
		expect(logs.join("\n")).toContain("failed: custom:oauth (owner_unreachable)");
		expect(errors.join("\n")).toContain("not re-sealed");
	});

	it("reports an unreachable daemon", async () => {
		server.stop(true);
		const { io, errors } = captureIO();
		expect(await main(["credential", "list", "--url", url], io)).toBe(1);
		expect(errors.join("\n")).toContain("Cannot reach bound");
	});
});

describe("credential payload input", () => {
	const SECRET = "s3cr3t-never-printed";

	it("parses <type>:<id> scopes whose id contains colons", () => {
		expect(parseScope("mcp:server:one")).toEqual({ scope_type: "mcp", scope_id: "server:one" });
		expect(() => parseScope("mcp:")).toThrow();
		expect(() => parseScope(":x")).toThrow();
	});

	it("reads a --stdin JSON payload and defaults its kind", async () => {
		const payload = await readCredentialPayload("header_map", true, {
			readStdin: async () => JSON.stringify({ headers: { Authorization: SECRET } }),
		});
		expect(payload).toEqual({ kind: "header_map", headers: { Authorization: SECRET } });
	});

	it("prompts for a secret value without --stdin", async () => {
		const payload = await readCredentialPayload("secret", false, {
			promptSecret: async () => SECRET,
		});
		expect(payload).toEqual({ kind: "secret", value: SECRET });
	});

	it("requires --stdin for structured kinds and never echoes values on validation errors", async () => {
		await expect(readCredentialPayload("oauth_bundle", false)).rejects.toThrow("needs --stdin");
		const failure = readCredentialPayload("secret", true, {
			readStdin: async () => JSON.stringify({ value: 42, note: SECRET }),
		});
		await expect(failure).rejects.toThrow("invalid secret payload");
		await failure.catch((error: Error) => expect(error.message).not.toContain(SECRET));
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	findFileByPathActive,
	getClusterBmsMcpServer,
	isMcpServerDisabled,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { zipSync } from "fflate";
import { Hono } from "hono";
import type { BmsBundleFile } from "../../bms-bundle";
import { createBmsBundleWriter } from "../../bms-bundle-store";
import { createMcpRoutes } from "../mcp";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

function mount(bms: Parameters<typeof createMcpRoutes>[2] = {}): Hono {
	return new Hono().route(
		"/api/mcp",
		createMcpRoutes(db, { siteId: SITE, credentialService: null }, bms),
	);
}

describe("/api/mcp/bms (#467)", () => {
	it("lists servers with metadata and live connection", async () => {
		upsertClusterBmsMcpServer(
			db,
			{ name: "files", transport: "bms", command: "node", args: ["s.js"], env: { TOKEN: "x" } },
			SITE,
		);
		const app = mount({ connectionOf: () => "idle" });
		const res = await app.request("/api/mcp/bms");
		expect(res.status).toBe(200);
		const body = (await res.json()) as { servers: Array<Record<string, unknown>> };
		expect(body.servers).toHaveLength(1);
		expect(body.servers[0]).toMatchObject({
			name: "files",
			transport: "bms",
			command: "node",
			args: ["s.js"],
			cwd: "/home/user/mcp-servers/files",
			network: "deny",
			env_keys: ["TOKEN"],
			connection: "idle",
		});
		expect(JSON.stringify(body)).not.toContain('"x"');
	});

	it("inspects one server with directory and tool status", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, mcp_servers, mcp_capabilities, work_spool_capable, credentials_capable) VALUES (?, 'h', 't', '[\"files\"]', ?, 1, 1)",
			[SITE, JSON.stringify({ files: { tools: [{ name: "read" }] } })],
		);
		const app = mount({ connectionOf: () => "connected", directoryExists: async () => true });
		const res = await app.request("/api/mcp/bms/files");
		expect(res.status).toBe(200);
		const { server } = (await res.json()) as { server: Record<string, unknown> };
		expect(server).toMatchObject({
			connection: "connected",
			directory_exists: true,
			tools: ["read"],
		});

		const noDeps = await mount().request("/api/mcp/bms/files");
		expect(((await noDeps.json()) as { server: Record<string, unknown> }).server).toMatchObject({
			connection: "unknown",
			directory_exists: null,
		});
		const failing = await mount({
			directoryExists: async () => {
				throw new Error("nope");
			},
		}).request("/api/mcp/bms/files");
		expect(
			((await failing.json()) as { server: { directory_exists: boolean } }).server.directory_exists,
		).toBe(false);

		expect((await app.request("/api/mcp/bms/missing")).status).toBe(404);
		expect((await app.request("/api/mcp/bms/bad%20name")).status).toBe(400);
	});

	it("deletes a server", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		const app = mount();
		const res = await app.request("/api/mcp/bms/files", { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ deleted: true, name: "files" });
		expect(getClusterBmsMcpServer(db, "files")).toBeNull();
		expect((await app.request("/api/mcp/bms/files", { method: "DELETE" })).status).toBe(404);
		expect((await app.request("/api/mcp/bms/bad%20name", { method: "DELETE" })).status).toBe(400);
	});

	it("keeps the operator's switch across removal and registration", async () => {
		const server = { name: "files", transport: "bms" as const, command: "node" };
		upsertClusterBmsMcpServer(db, server, SITE);
		const app = mount();
		const toggle = (enabled: boolean) =>
			app.request("/api/mcp/servers/files/enabled", {
				method: "PUT",
				body: JSON.stringify({ enabled }),
			});
		expect((await toggle(false)).status).toBe(200);
		expect((await app.request("/api/mcp/bms/files", { method: "DELETE" })).status).toBe(200);
		upsertClusterBmsMcpServer(db, server, SITE);
		expect(isMcpServerDisabled(db, "files")).toBe(true);
		expect((await toggle(true)).status).toBe(200);
		expect(isMcpServerDisabled(db, "files")).toBe(false);
	});

	it("sets and explicitly clears a policy even while a registration is absent", async () => {
		const app = mount();
		const put = (body: unknown) =>
			app.request("/api/mcp/bms/files/policy", {
				method: "PUT",
				body: JSON.stringify(body),
			});
		expect((await put({ allow_tools: [1] })).status).toBe(400);
		expect((await put({ allow_tools: [], confirm: ["write"] })).status).toBe(200);
		const server = { name: "files", transport: "bms" as const, command: "node" };
		upsertClusterBmsMcpServer(db, server, SITE);
		expect(getClusterBmsMcpServer(db, "files")?.server).toMatchObject({
			allow_tools: [],
			confirm: ["write"],
		});
		expect((await app.request("/api/mcp/bms/files", { method: "DELETE" })).status).toBe(200);
		expect((await put({})).status).toBe(200);
		upsertClusterBmsMcpServer(db, server, SITE);
		expect(getClusterBmsMcpServer(db, "files")?.server).toEqual(server);
	});

	it("tags BMS servers with source bms in /servers, before any host connects", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "node" }, SITE);
		upsertClusterBmsMcpServer(db, { name: "live", transport: "bms", command: "node" }, SITE);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, mcp_servers, work_spool_capable, credentials_capable) VALUES (?, 'h', 't', '[\"live\"]', 1, 1)",
			[SITE],
		);
		const res = await mount().request("/api/mcp/servers");
		const body = (await res.json()) as { servers: Array<{ name: string; source: string }> };
		expect(body.servers.map((s) => `${s.name}:${s.source}`)).toEqual(["files:bms", "live:bms"]);
	});
});

const enc = new TextEncoder();

function bundleZip(entries: Record<string, string>): Uint8Array {
	const input: Record<string, Uint8Array> = {};
	for (const [path, value] of Object.entries(entries)) input[path] = enc.encode(value);
	return zipSync(input);
}

function uploadBody(
	bytes: Uint8Array,
	fields: Record<string, string> = {},
	filename = "server.zip",
): FormData {
	const form = new FormData();
	form.append("bundle", new File([bytes], filename));
	for (const [key, value] of Object.entries(fields)) form.append(key, value);
	return form;
}

const MCPB_MANIFEST = JSON.stringify({
	manifest_version: "0.2",
	name: "files",
	server: {
		type: "node",
		entry_point: "server/index.js",
		mcp_config: { command: "node", args: ["${__dirname}/server/index.js"], env: { MODE: "ro" } },
	},
});

describe("/api/mcp/bms/bundle (#589)", () => {
	let writes: Array<{ dir: string; files: BmsBundleFile[] }>;
	const writeBundle = async (dir: string, files: BmsBundleFile[]) => {
		writes.push({ dir, files });
	};
	beforeEach(() => {
		writes = [];
	});

	const post = (app: Hono, form: FormData, path = "/api/mcp/bms/bundle") =>
		app.request(path, { method: "POST", body: form });

	it("installs an MCPB bundle from its manifest with network denied", async () => {
		const bytes = bundleZip({
			"files-1.0/manifest.json": MCPB_MANIFEST,
			"files-1.0/server/index.js": "console.log(1)",
		});
		const res = await post(mount({ writeBundle }), uploadBody(bytes, {}, "files.mcpb"));
		expect(res.status).toBe(201);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toMatchObject({ files: 2, stripped_prefix: "files-1.0" });
		expect(writes).toHaveLength(1);
		expect(writes[0]?.dir).toBe("/home/user/mcp-servers/files");
		expect(writes[0]?.files.map((f) => f.path).sort()).toEqual([
			"manifest.json",
			"server/index.js",
		]);
		expect(getClusterBmsMcpServer(db, "files")?.server).toEqual({
			name: "files",
			transport: "bms",
			command: "node",
			args: ["/home/user/mcp-servers/files/server/index.js"],
			env: { MODE: "ro" },
			network: "deny",
		});
	});

	it("previews and persists a runtime not inferred from the command", async () => {
		const bytes = bundleZip({
			"manifest.json": JSON.stringify({
				name: "runner",
				command: "sh",
				runtimes: [" bun ", "bun"],
			}),
			"run.sh": "exec bun server.js",
		});
		const app = mount({ writeBundle });
		const preview = await post(app, uploadBody(bytes), "/api/mcp/bms/bundle/inspect");
		expect(preview.status).toBe(200);
		expect(await preview.json()).toMatchObject({ manifest: { command: "sh", runtimes: ["bun"] } });
		expect(writes).toHaveLength(0);
		const res = await post(app, uploadBody(bytes));
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ server: { command: "sh", runtimes: ["bun"] } });
		expect(getClusterBmsMcpServer(db, "runner")?.server.runtimes).toEqual(["bun"]);
	});

	it.each([
		['[" node ","node","uv"]', ["node", "uv"]],
		["[]", []],
	])(
		"uses the multipart runtime override %s instead of the manifest",
		async (runtimes, expected) => {
			const bytes = bundleZip({
				"manifest.json": JSON.stringify({ name: "runner", command: "sh", runtimes: ["bun"] }),
			});
			const res = await post(mount({ writeBundle }), uploadBody(bytes, { runtimes }));
			expect(res.status).toBe(201);
			expect(await res.json()).toMatchObject({ server: { runtimes: expected } });
			expect(getClusterBmsMcpServer(db, "runner")?.server.runtimes ?? []).toEqual(expected);
		},
	);

	it.each(['["ruby"]', "[1]", '"bun"', "null", "["])(
		"rejects invalid multipart runtimes %s before writing files or registering",
		async (runtimes) => {
			const bytes = bundleZip({
				"manifest.json": JSON.stringify({ name: "runner", command: "sh", runtimes: ["bun"] }),
			});
			const res = await post(mount({ writeBundle }), uploadBody(bytes, { runtimes }));
			expect(res.status).toBe(400);
			expect(await res.json()).toMatchObject({
				error: "invalid_request",
				details: expect.stringContaining("runtimes"),
			});
			expect(writes).toHaveLength(0);
			expect(getClusterBmsMcpServer(db, "runner")).toBeNull();
		},
	);

	it("rejects an invalid manifest runtime before writing files or registering", async () => {
		const bytes = bundleZip({
			"manifest.json": JSON.stringify({ name: "runner", command: "sh", runtimes: ["ruby"] }),
		});
		const res = await post(mount({ writeBundle }), uploadBody(bytes));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "invalid_bundle",
			details: expect.stringContaining("runtimes"),
		});
		expect(writes).toHaveLength(0);
		expect(getClusterBmsMcpServer(db, "runner")).toBeNull();
	});

	it("accepts the minimal manifest form and lets form fields override it", async () => {
		const bytes = bundleZip({
			"manifest.json": JSON.stringify({ command: "python3", args: ["a.py"], env: { A: "1" } }),
			"a.py": "print(1)",
		});
		const res = await post(
			mount({ writeBundle }),
			uploadBody(bytes, { name: "py", args: '["b.py"]', network: "allow" }),
		);
		expect(res.status).toBe(201);
		expect(getClusterBmsMcpServer(db, "py")?.server).toEqual({
			name: "py",
			transport: "bms",
			command: "python3",
			args: ["b.py"],
			env: { A: "1" },
			network: "allow",
		});
	});

	it("installs a plain zip from manual fields and requires a command without a manifest", async () => {
		const bytes = bundleZip({ "srv/main.js": "x" });
		const app = mount({ writeBundle });
		const missing = await post(app, uploadBody(bytes, { name: "plain" }));
		expect(missing.status).toBe(400);
		expect(((await missing.json()) as { details: string }).details).toContain("command");
		const noName = await post(app, uploadBody(bytes, { command: "node" }));
		expect(noName.status).toBe(400);

		const res = await post(
			app,
			uploadBody(bytes, { name: "plain", command: "node", args: '["main.js"]', env: '{"K":"v"}' }),
		);
		expect(res.status).toBe(201);
		expect(getClusterBmsMcpServer(db, "plain")?.server).toMatchObject({
			command: "node",
			args: ["main.js"],
			env: { K: "v" },
			network: "deny",
		});
		expect(writes[0]?.files.map((f) => f.path)).toEqual(["main.js"]);
	});

	it("rejects reserved and invalid names, bad fields, and unsafe archives", async () => {
		const bytes = bundleZip({ "main.js": "x" });
		const app = mount({ writeBundle });
		for (const fields of [
			{ name: "bound-documents", command: "node" },
			{ name: "bad name", command: "node" },
			{ name: "ok", command: "node", network: "open" },
			{ name: "ok", command: "node", args: '"main.js"' },
			{ name: "ok", command: "node", env: '{"bad-key":"v"}' },
		]) {
			expect((await post(app, uploadBody(bytes, fields))).status).toBe(400);
		}
		const slip = zipSync({ "../evil.js": enc.encode("x") });
		const res = await post(app, uploadBody(slip, { name: "ok", command: "node" }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ error: "invalid_bundle" });
		const wrongType = await post(app, uploadBody(bytes, { name: "ok", command: "node" }, "a.tar"));
		expect(wrongType.status).toBe(400);
		const tooBig = await post(
			mount({
				writeBundle,
				bundleLimits: {
					maxArchiveBytes: 10,
					maxTotalBytes: 1e6,
					maxFileBytes: 1e6,
					maxEntries: 10,
				},
			}),
			uploadBody(bytes, { name: "ok", command: "node" }),
		);
		expect(tooBig.status).toBe(400);
		expect(writes).toHaveLength(0);
		expect(getClusterBmsMcpServer(db, "ok")).toBeNull();
	});

	it("refuses to overwrite an existing server unless replace is set", async () => {
		upsertClusterBmsMcpServer(db, { name: "files", transport: "bms", command: "old" }, SITE);
		const bytes = bundleZip({ "manifest.json": MCPB_MANIFEST, "server/index.js": "x" });
		const app = mount({ writeBundle });
		const conflict = await post(app, uploadBody(bytes));
		expect(conflict.status).toBe(409);
		expect(getClusterBmsMcpServer(db, "files")?.server.command).toBe("old");
		const replaced = await post(app, uploadBody(bytes, { replace: "true" }));
		expect(replaced.status).toBe(201);
		expect(getClusterBmsMcpServer(db, "files")?.server.command).toBe("node");
	});

	it("is unavailable without a workspace filesystem", async () => {
		const bytes = bundleZip({ "main.js": "x" });
		const res = await post(mount(), uploadBody(bytes, { name: "a", command: "node" }));
		expect(res.status).toBe(503);
	});

	it("inspects a bundle without installing it", async () => {
		const bytes = bundleZip({
			"pkg/manifest.json": MCPB_MANIFEST,
			"pkg/server/index.js": "x",
		});
		const res = await post(
			mount({ writeBundle }),
			uploadBody(bytes),
			"/api/mcp/bms/bundle/inspect",
		);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			name: "files",
			manifest: {
				name: "files",
				command: "node",
				args: ["/home/user/mcp-servers/files/server/index.js"],
				env: { MODE: "ro" },
			},
			files: 2,
			total_bytes: MCPB_MANIFEST.length + 1,
			stripped_prefix: "pkg",
			warnings: [],
			exists: false,
		});
		expect(writes).toHaveLength(0);
		expect(getClusterBmsMcpServer(db, "files")).toBeNull();
	});

	it("writes the bundle into the ClusterFs and the replicated files table", async () => {
		const { fs } = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: SITE });
		const writer = createBmsBundleWriter(db, SITE, new TypedEventEmitter(), fs);
		await fs.writeFile("/home/user/mcp-servers/files/stale.js", "old");
		const app = mount({ writeBundle: writer });
		const bytes = bundleZip({
			"manifest.json": MCPB_MANIFEST,
			"server/index.js": "console.log(1)",
		});
		expect((await post(app, uploadBody(bytes))).status).toBe(201);

		expect(await fs.readFile("/home/user/mcp-servers/files/server/index.js")).toBe(
			"console.log(1)",
		);
		expect(await fs.exists("/home/user/mcp-servers/files/stale.js")).toBe(false);
		expect(findFileByPathActive(db, "/home/user/mcp-servers/files/server/index.js")?.content).toBe(
			"console.log(1)",
		);
		expect(findFileByPathActive(db, "/home/user/mcp-servers/files/manifest.json")).not.toBeNull();
		const changes = db
			.query("SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'files'")
			.get() as { n: number };
		expect(changes.n).toBeGreaterThanOrEqual(2);
	});
});

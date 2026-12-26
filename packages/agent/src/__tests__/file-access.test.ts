/**
 * #865: a stored media path contains a URL its creator chose. Normalizing it must
 * never make another user's file theirs, and a search must not rescan per file.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import {
	type ClusterFsResult,
	type CommandContext,
	createClusterFs,
	hydrateWorkspace,
} from "@bound/sandbox";
import { createBuiltInTools } from "../built-in-tools";
import { createCallerFs, type ToolFileSystem } from "../file-access";
import { generateMCPCommands } from "../mcp-bridge";
import type { MCPClient } from "../mcp-client";
import { persistBinaryResource } from "../tool-result-images";
import { createWebFetchTool } from "../tools/web-fetch";
import type { ToolContext } from "../types";

const NOW = "2026-01-01T00:00:00.000Z";
const SECRET = "needle: hidden";
const UPLOAD = "/home/user/uploads/report.txt";
const CAPTURE = "/home/user/.refusal-captures/host/a.body";
const ALICE_MEDIA = "/shown-media/alice-id/a.txt";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const UP = "/../../../../..";

let db: Database;
let cluster: ClusterFsResult;

function seed(path: string, owner: string | null, content = SECRET, deleted = 0): void {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)",
		[path, path, content, content.length, NOW, NOW, deleted, owner],
	);
}

const callerFs = (user: string, fs = cluster.fs) =>
	createCallerFs(fs, db, { threadId: `t-${user}`, operatorUserId: "operator" });

const search = async (fs: ToolFileSystem, input: Record<string, unknown> = {}) =>
	String(
		await createBuiltInTools(fs)
			.get("bms_search")
			?.execute({ pattern: "needle", ...input }),
	);

beforeEach(async () => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const user of ["alice", "bob", "operator"]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'h', ?, ?, ?, 0)",
			[`t-${user}`, user, NOW, NOW, NOW],
		);
	}
	seed(UPLOAD, "alice");
	seed(CAPTURE, null);
	seed("shown-media/alice-id/a.txt", "alice");
	cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "site" });
	await hydrateWorkspace(cluster.fs, db);
});

afterEach(() => db.close());

async function expectHidden(path: string): Promise<void> {
	const fs = callerFs("bob");
	await expectRejected(fs.readFile(path));
	await expectRejected(fs.readFileBuffer(path));
	await expectRejected(fs.stat(path));
	await expectRejected(fs.writeFile(path, "stolen"));
	expect(await fs.exists(path)).toBe(false);
	expect(fs.getAllPaths()).not.toContain(path);
	expect(await search(fs)).not.toContain(path);
	expect(await search(fs, { path })).not.toContain(path);
	expect(await cluster.fs.readFile(path)).toBe(SECRET);
}

async function expectRejected(promise: Promise<unknown>): Promise<void> {
	const outcome = await promise.then(
		() => "resolved",
		(error: { code?: string }) => error.code,
	);
	expect(["ENOENT", "EACCES"]).toContain(outcome as string);
}

describe("stored paths that normalize onto another user's file (#865)", () => {
	// Rows are added after hydration, so only the ownership rule protects the file.
	it.each([UPLOAD, CAPTURE, ALICE_MEDIA])("do not reveal %s", async (path) => {
		seed(`mcp-resource/bob-id#https://h/?q=${UP}${path}`, "bob", "bob's");
		seed(`connector-attachment/bob-id/..${UP}${path}`, "bob", "bob's");
		seed(`shown-media/bob-id/..${UP}${path}`, "bob", "bob's");
		await expectHidden(path);
	});

	it("do not count through a non-canonical path under /home/user", async () => {
		seed("/home/user/uploads/x/../report.txt", "bob", "bob's");
		await expectHidden(UPLOAD);
	});

	it("do not list a file whose own row is deleted", async () => {
		// Only the escaping row is active, so no second owner contradicts it.
		db.run("UPDATE files SET deleted = 1 WHERE path = ?", [UPLOAD]);
		seed(`mcp-resource/bob-id#https://h/?q=${UP}${UPLOAD}`, "bob", "bob's");
		await expectHidden(UPLOAD);
	});

	// One sorts before Alice's row and one after it.
	it.each(["shown-media/alice-id//a.txt", "shown-media/alice-id/b/../a.txt"])(
		"hide a location that two owners' rows share: %s",
		async (stored) => {
			seed(stored, "bob", "bob's");
			await expectHidden(ALICE_MEDIA);
		},
	);

	it("do not hide the directory that holds the caller's own files", async () => {
		seed("shown-media/bob-id/b.txt", "bob");
		await hydrateWorkspace(cluster.fs, db);
		const fs = callerFs("bob");
		expect((await fs.stat("/shown-media/bob-id")).isDirectory).toBe(true);
		expect(await fs.exists("/shown-media/alice-id")).toBe(false);
	});
});

const target = (path: string) => `https://example.com/i.png?q=${UP}${path}`;

const writers: Array<[string, (url: string) => Promise<unknown>]> = [
	[
		"web_fetch",
		async (url) =>
			createWebFetchTool({
				db,
				siteId: "site",
				threadId: "t-bob",
				eventBus: { on: () => {}, off: () => {}, emit: () => {} },
				logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				webTransport: {
					resolveHost: async () => ["93.184.216.34"],
					fetchValidatedUrl: async () =>
						new Response(PNG, { headers: { "content-type": "image/png" } }),
				},
			} as unknown as ToolContext).execute?.({ url }),
	],
	[
		"an MCP resource",
		async (uri) => {
			const client = {
				isConnected: () => true,
				listTools: async () => [{ name: "get", description: "", inputSchema: { properties: {} } }],
				listResources: async () => [],
				listPrompts: async () => [],
				getServerDescription: () => undefined,
				getServerInstructions: () => undefined,
				getConfig: () => ({ name: "docs", transport: "stdio", command: "x" }),
				callTool: async () => ({
					content: "ok",
					documents: [{ media_type: "image/png", data: PNG.toString("base64"), uri }],
					isError: false,
				}),
			} as unknown as MCPClient;
			const { commands } = await generateMCPCommands(new Map([["docs", client]]));
			return commands
				.find((command) => command.name === "docs")
				?.handler({ subcommand: "get" }, {
					db,
					siteId: "site",
					threadId: "t-bob",
					logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
				} as unknown as CommandContext);
		},
	],
];

describe.each(writers)("a hostile URL stored by %s (#865)", (_name, store) => {
	it.each([UPLOAD, CAPTURE])("neither reveals nor replaces %s", async (path) => {
		await store(target(path));
		const row = db.query("SELECT path, created_by FROM files WHERE created_by = 'bob'").get();
		expect(row).not.toBeNull();
		await expectHidden(path);
		await hydrateWorkspace(cluster.fs, db);
		await expectHidden(path);
		// The row has a location of its own, which its owner can read.
		const own = callerFs("bob")
			.getAllPaths()
			.filter((p) => p.startsWith("/mcp-resource/") && p.includes("report.txt"));
		if (path === UPLOAD) {
			expect(own).toHaveLength(1);
			expect(Buffer.from(await callerFs("bob").readFileBuffer(own[0])).equals(PNG)).toBe(true);
		}
	});
});

it("a stored URL keeps its file name, and one that ends in a slash stays readable (#865)", async () => {
	const stored = (uri: string) => {
		const id = persistBinaryResource(db, "site", PNG.toString("base64"), "bob", uri);
		return (db.query("SELECT path FROM files WHERE id = ?").get(id) as { path: string }).path;
	};
	expect(stored("https://h/dir/a..b/report.pdf")).toEndWith("#https://h/dir/a..b/report.pdf");
	stored("https://h/");
	await hydrateWorkspace(cluster.fs, db);
	const fs = callerFs("bob");
	const path = fs.getAllPaths().find((p) => p.endsWith("#https:/h"));
	expect(path).toBeDefined();
	expect(await fs.exists(path as string)).toBe(true);
});

describe("cost of a scoped search (#865)", () => {
	function counted() {
		let scans = 0;
		const fs = new Proxy(cluster.fs, {
			get(inner, key) {
				if (key === "getAllPaths") scans++;
				const value = Reflect.get(inner, key, inner);
				return typeof value === "function" ? value.bind(inner) : value;
			},
		});
		return { fs, scans: () => scans };
	}

	it("scans the workspace once, however many directories the caller owns", async () => {
		for (let i = 0; i < 40; i++) seed(`shown-media/m${i}/a.txt`, "bob");
		await hydrateWorkspace(cluster.fs, db);
		const { fs, scans } = counted();
		const out = await search(callerFs("bob", fs));
		expect(out).toContain("/shown-media/m39/a.txt");
		expect(scans()).toBe(1);
	});

	it("checks each file by its own row, even one the operation has already listed", async () => {
		db.run("UPDATE files SET created_by = 'bob' WHERE path = ?", [UPLOAD]);
		const view = callerFs("bob").forOneOperation?.() as ToolFileSystem;
		expect(view.getAllPaths()).toContain(UPLOAD);
		db.run("UPDATE files SET created_by = 'alice' WHERE path = ?", [UPLOAD]);
		await expectRejected(view.readFile(UPLOAD));
	});

	it("sees a change of owner in the next operation", async () => {
		const fs = callerFs("bob");
		expect(await search(fs)).not.toContain(UPLOAD);
		db.run("UPDATE files SET created_by = 'bob' WHERE path = ?", [UPLOAD]);
		expect(await search(fs)).toContain(UPLOAD);
		db.run("UPDATE files SET created_by = 'alice' WHERE path = ?", [UPLOAD]);
		expect(await search(fs)).not.toContain(UPLOAD);
	});
});

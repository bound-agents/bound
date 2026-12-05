import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { BuiltInToolResult } from "@bound/llm";
import { ModelRouter } from "@bound/llm";
import { checkUnkernelSupport, createClusterFs, createSandbox } from "@bound/sandbox";
import type { Logger } from "@bound/shared";
import { RESOURCE_READ_ENVELOPE_MARKER, TypedEventEmitter } from "@bound/shared";
import { createBuiltInTools } from "../built-in-tools";
import { formatResourceLink, generateMCPCommands } from "../mcp-bridge";
import { MCPClient, type Resource, type ResourceContent } from "../mcp-client";
import {
	createRelayResourceReader,
	decodeResourceReadStdout,
	McpResourceFs,
} from "../mcp-resource-fs";
import { RelayProcessor } from "../relay-processor";

// 1x1 transparent PNG.
const PNG_B64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
// Non-image binary with an embedded NUL.
const BIN_B64 = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x7f, 0x00, 0x41]).toString("base64");

interface FakeResource {
	resource: Resource;
	content: ResourceContent;
}

/** Minimal MCPClient double that can fire resource notifications on demand. */
class FakeMcpClient {
	connected = true;
	readCount = 0;
	subscribed: string[] = [];
	private listListeners = new Set<() => void>();
	private updatedListeners = new Set<(uri: string) => void>();
	constructor(
		public items: Map<string, FakeResource>,
		private caps: Record<string, unknown> = { resources: { subscribe: true, listChanged: true } },
	) {}
	isConnected() {
		return this.connected;
	}
	getServerCapabilities() {
		return this.caps;
	}
	async listResources(): Promise<Resource[]> {
		return [...this.items.values()].map((i) => i.resource);
	}
	async readResource(uri: string): Promise<ResourceContent> {
		this.readCount++;
		const item = this.items.get(uri);
		if (!item) throw new Error(`no resource ${uri}`);
		return item.content;
	}
	async subscribeResource(uri: string) {
		this.subscribed.push(uri);
	}
	onResourcesListChanged(l: () => void) {
		this.listListeners.add(l);
		return () => this.listListeners.delete(l);
	}
	onResourceUpdated(l: (uri: string) => void) {
		this.updatedListeners.add(l);
		return () => this.updatedListeners.delete(l);
	}
	fireListChanged() {
		for (const l of this.listListeners) l();
	}
	fireUpdated(uri: string) {
		for (const l of this.updatedListeners) l(uri);
	}
	getConfig() {
		return { name: "fake", transport: "stdio" as const };
	}
	async listTools() {
		return [];
	}
	async listPrompts() {
		return [];
	}
	getServerDescription() {
		return undefined;
	}
	getServerInstructions() {
		return undefined;
	}
}

function text(uri: string, body: string, mimeType = "text/plain"): FakeResource {
	return {
		resource: { uri, name: uri, mimeType },
		content: { uri, mimeType, content: body, isBinary: false },
	};
}

function blob(uri: string, b64: string, mimeType: string): FakeResource {
	return {
		resource: { uri, name: uri, mimeType },
		content: { uri, mimeType, content: b64, isBinary: true },
	};
}

const silentLogger: Logger = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
} as unknown as Logger;

let db: Database;

beforeEach(() => {
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
});

afterEach(() => {
	db.close();
});

function insertHost(siteId: string, fields: { mcpTools?: string[]; capabilities?: unknown }): void {
	insertRow(
		db,
		"hosts",
		{
			site_id: siteId,
			host_name: siteId,
			version: "test",
			sync_url: null,
			mcp_servers: fields.mcpTools ? JSON.stringify(fields.mcpTools) : null,
			mcp_tools: fields.mcpTools ? JSON.stringify(fields.mcpTools) : null,
			models: null,
			online_at: new Date().toISOString(),
			platforms: null,
			mcp_tool_annotations: null,
			commit_hash: null,
			mcp_capabilities: fields.capabilities ? JSON.stringify(fields.capabilities) : null,
			work_spool_capable: 1,
			deleted: 0,
			modified_at: new Date().toISOString(),
		},
		siteId,
	);
}

async function setup(
	clients: Map<string, MCPClient>,
	extra: Partial<ConstructorParameters<typeof McpResourceFs>[0]> = {},
) {
	const cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "local-site" });
	const mcpFs = new McpResourceFs({ clients, db, siteId: "local-site", ...extra });
	await mcpFs.syncClients();
	cluster.fs.mount("/mcp", mcpFs);
	const tools = createBuiltInTools(cluster.fs);
	const run = (name: string, input: Record<string, unknown>): Promise<BuiltInToolResult> =>
		(
			tools.get(name) as { execute: (i: Record<string, unknown>) => Promise<BuiltInToolResult> }
		).execute(input);
	return { cluster, mcpFs, run };
}

function localClients(fake: FakeMcpClient, name = "docs"): Map<string, MCPClient> {
	return new Map([[name, fake as unknown as MCPClient]]);
}

describe("McpResourceFs — local resources through the sandbox tools", () => {
	const items = () =>
		new Map<string, FakeResource>([
			["file:///guide/intro.md", text("file:///guide/intro.md", "# Intro\nhello needle\n")],
			["file:///img/logo.png", blob("file:///img/logo.png", PNG_B64, "image/png")],
			["file:///bin/blob.dat", blob("file:///bin/blob.dat", BIN_B64, "application/octet-stream")],
			["memo:notes", text("memo:notes", "opaque needle note")],
		]);

	it("bms_read returns text in hashline form", async () => {
		const { run } = await setup(localClients(new FakeMcpClient(items())));
		const out = await run("bms_read", { path: "/mcp/docs/file/_/guide/intro.md" });
		expect(typeof out).toBe("string");
		expect(out as string).toContain("|# Intro");
		expect(out as string).toContain("|hello needle");
	});

	it("bms_read returns an image block for a binary PNG resource", async () => {
		const { run } = await setup(localClients(new FakeMcpClient(items())));
		const out = await run("bms_read", { path: "/mcp/docs/file/_/img/logo.png" });
		expect(Array.isArray(out)).toBe(true);
		const blocks = out as Array<{ type: string; source?: { media_type: string; data: string } }>;
		const image = blocks.find((b) => b.type === "image");
		expect(image?.source?.media_type).toBe("image/png");
		expect(image?.source?.data).toBe(PNG_B64);
	});

	it("bms_read rejects a non-image binary resource", async () => {
		const { run } = await setup(localClients(new FakeMcpClient(items())));
		const out = await run("bms_read", { path: "/mcp/docs/file/_/bin/blob.dat" });
		expect(out).toBe(
			"Error: binary content not supported by read tool; use bash with appropriate tooling",
		);
	});

	it("readFile/readFileBuffer/readFileBytes expose exact binary bytes", async () => {
		const { cluster } = await setup(localClients(new FakeMcpClient(items())));
		const expected = Buffer.from(BIN_B64, "base64");
		const raw = await cluster.fs.readFile("/mcp/docs/file/_/bin/blob.dat");
		expect(Buffer.from(raw, "latin1").equals(expected)).toBe(true);
		const buf = await cluster.fs.readFileBuffer("/mcp/docs/file/_/bin/blob.dat");
		expect(Buffer.from(buf).equals(expected)).toBe(true);
		const bytes = (await cluster.fs.readFileBytes(
			"/mcp/docs/file/_/bin/blob.dat",
		)) as unknown as string;
		expect(Buffer.from(bytes, "latin1").equals(expected)).toBe(true);
	});

	it("bms_write and bms_edit reject /mcp paths, and /mcp is not a writable root", async () => {
		const { run } = await setup(localClients(new FakeMcpClient(items())));
		const write = await run("bms_write", { path: "/mcp/docs/new.txt", content: "x" });
		expect(write as string).toContain("Error: read-only sandbox VFS path");
		const writeOther = await run("bms_write", { path: "/nope/x.txt", content: "x" });
		expect(writeOther as string).toContain("writable roots: /home/user, /tmp)");
		expect(writeOther as string).not.toContain("/mcp");
		const edit = await run("bms_edit", {
			path: "/mcp/docs/file/_/guide/intro.md",
			edits: [{ start: "1:0000", end: "1:0000", content: "x" }],
		});
		expect(edit as string).toContain("Error: read-only sandbox VFS path");
	});

	it("every mutating IFileSystem method throws EROFS", async () => {
		const { mcpFs } = await setup(localClients(new FakeMcpClient(items())));
		const p = "/docs/file/_/guide/intro.md";
		const ops: Array<() => Promise<unknown>> = [
			() => mcpFs.writeFile(p, "x"),
			() => mcpFs.appendFile(p, "x"),
			() => mcpFs.mkdir("/docs/new"),
			() => mcpFs.rm(p),
			() => mcpFs.cp(p, "/docs/copy"),
			() => mcpFs.mv(p, "/docs/moved"),
			() => mcpFs.chmod(p, 0o777),
			() => mcpFs.symlink(p, "/docs/link"),
			() => mcpFs.link(p, "/docs/hard"),
			() => mcpFs.utimes(p, new Date(), new Date()),
		];
		for (const op of ops) {
			let error: unknown;
			try {
				await op();
			} catch (err) {
				error = err;
			}
			expect((error as Error).message.startsWith("EROFS: read-only file system")).toBe(true);
			expect((error as { code?: string }).code).toBe("EROFS");
		}
	});

	it("bms_search matches text under /mcp and skips binary resources", async () => {
		const { run } = await setup(localClients(new FakeMcpClient(items())));
		const out = (await run("bms_search", { pattern: "needle", path: "/mcp" })) as string;
		expect(out).toContain("/mcp/docs/file/_/guide/intro.md:2:");
		expect(out).toContain("/mcp/docs/memo/_/notes:1:");
		const bin = (await run("bms_search", { pattern: "A", path: "/mcp/docs/file/_/bin" })) as string;
		expect(bin).not.toContain("blob.dat");
	});

	it.skipIf(!checkUnkernelSupport().supported)(
		"bms_bash ls/cat/grep/find work and writes fail",
		async () => {
			const { cluster, mcpFs } = await setup(localClients(new FakeMcpClient(items())));
			const sandbox = await createSandbox({
				clusterFs: cluster.fs,
				unkernel: { readOnlyMounts: { "/mcp": mcpFs } },
			});
			try {
				const ls = await sandbox.executor.exec("ls /mcp/docs/file/_");
				expect(ls.stdout.split("\n").filter(Boolean).sort()).toEqual(["bin", "guide", "img"]);
				const cat = await sandbox.executor.exec("cat /mcp/docs/memo/_/notes");
				expect(cat.stdout).toBe("opaque needle note");
				const grep = await sandbox.executor.exec("grep -rl needle /mcp/docs");
				expect(grep.stdout).toContain("/mcp/docs/file/_/guide/intro.md");
				const find = await sandbox.executor.exec("find /mcp -name '*.png'");
				expect(find.stdout.trim()).toBe("/mcp/docs/file/_/img/logo.png");
				const bytes = await sandbox.executor.exec("cat /mcp/docs/file/_/bin/blob.dat | base64");
				expect(bytes.stdout.trim()).toBe(BIN_B64);
				const write = await sandbox.executor.exec("echo hi > /mcp/docs/x.txt");
				expect(write.exitCode).not.toBe(0);
				const rm = await sandbox.executor.exec("rm /mcp/docs/memo/_/notes");
				expect(rm.exitCode).not.toBe(0);
			} finally {
				await sandbox.dispose();
			}
		},
	);

	it("never persists /mcp into the workspace snapshot", async () => {
		const { cluster } = await setup(localClients(new FakeMcpClient(items())));
		await cluster.fs.writeFile("/home/user/a.txt", "a");
		const snap = await cluster.snapshot();
		expect([...snap.hashes.keys()]).toEqual(["/home/user/a.txt"]);
		expect(cluster.getInMemoryPaths().some((p) => p.startsWith("/mcp"))).toBe(false);
		// The mount is still visible to enumeration-based tools.
		expect(cluster.fs.getAllPaths()).toContain("/mcp/docs/memo/_/notes");
	});
});

describe("McpResourceFs — runtime notifications", () => {
	it("list_changed re-lists, updates listings live, and republishes the inventory", async () => {
		const fake = new FakeMcpClient(new Map([["memo:a", text("memo:a", "A")]]));
		const republished: string[] = [];
		const { cluster } = await setup(localClients(fake), {
			onLocalInventoryChanged: (s) => {
				republished.push(s);
			},
		});
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["a"]);
		fake.items.set("memo:b", text("memo:b", "B"));
		fake.fireListChanged();
		await new Promise((r) => setTimeout(r, 10));
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["a", "b"]);
		expect(await cluster.fs.readFile("/mcp/docs/memo/_/b")).toBe("B");
		expect(republished).toEqual(["docs"]);
		// Subscribed to every listed resource on a subscribe-capable server.
		expect(fake.subscribed.sort()).toEqual(["memo:a", "memo:b"]);
	});

	it("updated invalidates the cached content so the next read is fresh", async () => {
		const fake = new FakeMcpClient(new Map([["memo:a", text("memo:a", "v1")]]));
		const { cluster } = await setup(localClients(fake), { contentCacheTtlMs: 60_000 });
		expect(await cluster.fs.readFile("/mcp/docs/memo/_/a")).toBe("v1");
		fake.items.set("memo:a", text("memo:a", "v2"));
		// Cached until the server says otherwise.
		expect(await cluster.fs.readFile("/mcp/docs/memo/_/a")).toBe("v1");
		fake.fireUpdated("memo:a");
		expect(await cluster.fs.readFile("/mcp/docs/memo/_/a")).toBe("v2");
	});

	it("picks up hot-reloaded clients and drops disconnected ones", async () => {
		const clients = localClients(new FakeMcpClient(new Map([["memo:a", text("memo:a", "A")]])));
		const { cluster, mcpFs } = await setup(clients);
		clients.set(
			"extra",
			new FakeMcpClient(new Map([["memo:z", text("memo:z", "Z")]])) as unknown as MCPClient,
		);
		await mcpFs.syncClients();
		expect(await cluster.fs.readdir("/mcp")).toEqual(["docs", "extra"]);
		(clients.get("docs") as unknown as FakeMcpClient).connected = false;
		expect(await cluster.fs.readdir("/mcp")).toEqual(["extra"]);
	});

	it("re-lists a server after an in-place reconnect (same client, new generation)", async () => {
		const fake = new FakeMcpClient(new Map([["memo:a", text("memo:a", "A")]]));
		let generation = 1;
		(fake as unknown as { getConnectionGeneration: () => number }).getConnectionGeneration = () =>
			generation;
		const { cluster } = await setup(localClients(fake));
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["a"]);
		fake.items.set("memo:b", text("memo:b", "B"));
		// Same generation: the cached inventory stands.
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["a"]);
		generation = 2;
		await cluster.fs.readdir("/mcp");
		await new Promise((r) => setTimeout(r, 0));
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["a", "b"]);
	});
});

describe("McpResourceFs — remote hosts", () => {
	it("lists remote inventories from hosts.mcp_capabilities and refreshes on row change", async () => {
		insertHost("local-site", {});
		insertHost("remote-site", {
			mcpTools: ["wiki"],
			capabilities: { wiki: { resources: [{ uri: "memo:one", mimeType: "text/plain" }] } },
		});
		const { cluster } = await setup(new Map());
		expect(await cluster.fs.readdir("/mcp/wiki/memo/_")).toEqual(["one"]);
		db.run("UPDATE hosts SET mcp_capabilities = ? WHERE site_id = 'remote-site'", [
			JSON.stringify({ wiki: { resources: [{ uri: "memo:one" }, { uri: "memo:two" }] } }),
		]);
		expect(await cluster.fs.readdir("/mcp/wiki/memo/_")).toEqual(["one", "two"]);
	});

	it("relays text and binary reads to the owning host via resource_read", async () => {
		insertHost("local-site", {});
		insertHost("remote-site", {
			mcpTools: ["wiki"],
			capabilities: {
				wiki: {
					resources: [
						{ uri: "file:///page.md", mimeType: "text/markdown" },
						{ uri: "file:///logo.png", mimeType: "image/png" },
					],
				},
			},
		});
		const remoteFake = new FakeMcpClient(
			new Map([
				["file:///page.md", text("file:///page.md", "remote page needle", "text/markdown")],
				["file:///logo.png", blob("file:///logo.png", PNG_B64, "image/png")],
			]),
		);
		// The remote host's relay processor, sharing the DB as a loopback peer.
		const processor = new RelayProcessor(
			db,
			"remote-site",
			new Map([["wiki", remoteFake as unknown as MCPClient]]),
			new ModelRouter(new Map(), "none"),
			silentLogger,
			new TypedEventEmitter(),
		);
		let stop = false;
		const pump = (async () => {
			while (!stop) {
				await (
					processor as unknown as { processPendingDurableWork: () => Promise<void> }
				).processPendingDurableWork();
				await new Promise((r) => setTimeout(r, 10));
			}
		})();
		try {
			const { cluster, run } = await setup(new Map(), {
				remoteReader: createRelayResourceReader({
					db,
					siteId: "local-site",
					timeoutMs: 5000,
					pollIntervalMs: 10,
				}),
			});
			expect(await cluster.fs.readFile("/mcp/wiki/file/_/page.md")).toBe("remote page needle");
			const buf = await cluster.fs.readFileBuffer("/mcp/wiki/file/_/logo.png");
			expect(Buffer.from(buf).equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
			const read = await run("bms_read", { path: "/mcp/wiki/file/_/logo.png" });
			const image = (read as Array<{ type: string; source?: { data: string } }>).find(
				(b) => b.type === "image",
			);
			expect(image?.source?.data).toBe(PNG_B64);
			expect(remoteFake.readCount).toBeGreaterThanOrEqual(2);
		} finally {
			stop = true;
			await pump;
		}
	});

	it("local servers shadow a remote server of the same name", async () => {
		insertHost("remote-site", {
			mcpTools: ["docs"],
			capabilities: { docs: { resources: [{ uri: "memo:remote-only" }] } },
		});
		const { cluster } = await setup(
			localClients(new FakeMcpClient(new Map([["memo:local", text("memo:local", "L")]]))),
		);
		expect(await cluster.fs.readdir("/mcp/docs/memo/_")).toEqual(["local"]);
	});
});

/** A real MCPClient over a stubbed SDK client that pages its inventory. */
function pagedClient(pages: string[][]): { client: MCPClient; cursors: Array<string | undefined> } {
	const client = new MCPClient({ name: "paged", transport: "stdio", command: "true" } as never);
	const cursors: Array<string | undefined> = [];
	const internals = client as unknown as { connected: boolean; client: Record<string, unknown> };
	internals.connected = true;
	internals.client = {
		...internals.client,
		getServerCapabilities: () => ({ resources: {} }),
		listResources: async (params?: { cursor?: string }) => {
			cursors.push(params?.cursor);
			const index = params?.cursor ? Number(params.cursor.slice(1)) : 0;
			const uris = pages[index] ?? [];
			return {
				resources: uris.map((uri) => ({ uri, name: uri })),
				...(index + 1 < pages.length ? { nextCursor: `p${index + 1}` } : {}),
			};
		},
		readResource: async ({ uri }: { uri: string }) => ({
			contents: [{ uri, mimeType: "text/plain", text: `body of ${uri}` }],
		}),
	};
	return { client, cursors };
}

describe("MCPClient.listResources pagination", () => {
	it("walks every nextCursor page so page-2+ resources appear under /mcp", async () => {
		const { client, cursors } = pagedClient([["memo:a"], ["memo:b"], ["memo:c"]]);
		const { cluster } = await setup(new Map([["paged", client]]));
		expect(await cluster.fs.readdir("/mcp/paged/memo/_")).toEqual(["a", "b", "c"]);
		expect(await cluster.fs.readFile("/mcp/paged/memo/_/c")).toBe("body of memo:c");
		expect(cursors).toEqual([undefined, "p1", "p2"]);
	});

	it("stops when a server repeats a cursor", async () => {
		const client = new MCPClient({ name: "loop", transport: "stdio", command: "true" } as never);
		const internals = client as unknown as { connected: boolean; client: Record<string, unknown> };
		let calls = 0;
		internals.connected = true;
		internals.client = {
			...internals.client,
			listResources: async () => {
				calls++;
				return { resources: [{ uri: `memo:${calls}`, name: "x" }], nextCursor: "same" };
			},
		};
		const resources = await client.listResources();
		// First page, then the "same" cursor once; the repeat ends the walk.
		expect(calls).toBe(2);
		expect(resources.map((r) => r.uri)).toEqual(["memo:1", "memo:2"]);
	});
});

describe("resource_read stdout decoding across host versions", () => {
	const envelope = (fields: Record<string, unknown>) =>
		JSON.stringify({ [RESOURCE_READ_ENVELOPE_MARKER]: 1, ...fields });

	it("decodes a v1 text envelope and a v1 binary envelope", () => {
		expect(
			decodeResourceReadStdout(
				"memo:x",
				envelope({ uri: "memo:x", content: "hi", isBinary: false, mimeType: "text/plain" }),
			),
		).toEqual({ uri: "memo:x", content: "hi", isBinary: false, mimeType: "text/plain" });
		expect(
			decodeResourceReadStdout(
				"memo:png",
				envelope({ uri: "memo:png", content: PNG_B64, isBinary: true, mimeType: "image/png" }),
			),
		).toEqual({ uri: "memo:png", content: PNG_B64, isBinary: true, mimeType: "image/png" });
	});

	it("treats legacy raw stdout — including JSON documents — as resource text", () => {
		expect(decodeResourceReadStdout("memo:t", "plain legacy text")).toEqual({
			uri: "memo:t",
			content: "plain legacy text",
			isBinary: false,
		});
		// A JSON resource shaped exactly like an unmarked envelope stays raw.
		const lookalike = JSON.stringify({ uri: "other", content: "x", isBinary: true });
		expect(decodeResourceReadStdout("memo:j", lookalike)).toEqual({
			uri: "memo:j",
			content: lookalike,
			isBinary: false,
		});
		// Marker present but extra keys: not a strict envelope, stays raw.
		const marked = envelope({ uri: "u", content: "c", isBinary: false, extra: 1 });
		expect(decodeResourceReadStdout("memo:m", marked).content).toBe(marked);
	});

	it("createRelayResourceReader reads a legacy owner's raw response", async () => {
		insertHost("local-site", {});
		insertHost("remote-site", {
			mcpTools: ["wiki"],
			capabilities: { wiki: { resources: [{ uri: "file:///doc.json" }] } },
		});
		const legacyJson = JSON.stringify({
			uri: "file:///elsewhere",
			content: "Zm9v",
			isBinary: true,
		});
		const processor = new RelayProcessor(
			db,
			"remote-site",
			new Map(),
			new ModelRouter(new Map(), "none"),
			silentLogger,
			new TypedEventEmitter(),
		);
		// Simulate an owner that predates named reads: it ignores server_name and
		// answers with the raw resource text, here a JSON document.
		(
			processor as unknown as { executeResourceRead: (p: unknown) => Promise<string> }
		).executeResourceRead = async () =>
			JSON.stringify({ stdout: legacyJson, stderr: "", exit_code: 0, execution_ms: 0 });
		let stop = false;
		const pump = (async () => {
			while (!stop) {
				await (
					processor as unknown as { processPendingDurableWork: () => Promise<void> }
				).processPendingDurableWork();
				await new Promise((r) => setTimeout(r, 10));
			}
		})();
		try {
			const read = createRelayResourceReader({
				db,
				siteId: "local-site",
				timeoutMs: 5000,
				pollIntervalMs: 10,
			});
			expect(await read("wiki", "file:///doc.json", "remote-site")).toEqual({
				uri: "file:///doc.json",
				content: legacyJson,
				isBinary: false,
			});
		} finally {
			stop = true;
			await pump;
		}
	});
});

describe("mcp-bridge resource surface", () => {
	it("no longer registers the resources/resource commands but keeps prompts/prompt", async () => {
		const { commands } = await generateMCPCommands(
			new Map([["docs", new FakeMcpClient(new Map()) as unknown as MCPClient]]),
		);
		const names = commands.map((c) => c.name);
		expect(names).not.toContain("resources");
		expect(names).not.toContain("resource");
		expect(names).toContain("prompts");
		expect(names).toContain("prompt");
	});

	it("formatResourceLink names the /mcp path when the server is known", () => {
		const withServer = formatResourceLink({ uri: "file:///a/b.md", name: "b" }, "docs");
		expect(withServer).toContain("Read with: bms_read /mcp/docs/file/_/a/b.md");
		const without = formatResourceLink({ uri: "file:///a/b.md" });
		expect(without).toContain("mounted read-only under /mcp/<server>/");
		expect(without).not.toContain("Load with: resource");
	});
});

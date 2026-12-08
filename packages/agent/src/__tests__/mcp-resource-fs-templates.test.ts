/**
 * McpResourceFs resource templates and subscription lifecycle (#519) plus
 * prompt-inventory republish on `prompts/list_changed` (#522).
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow } from "@bound/core";
import type { MCPClient, Resource, ResourceContent, ResourceTemplate } from "../mcp-client";
import { candidateUrisForSegments, McpResourceFs } from "../mcp-resource-fs";
import { resourceUriToSegments } from "../mcp-resource-paths";

class TemplateFakeClient {
	connected = true;
	generation = 1;
	reads: string[] = [];
	subscribed: string[] = [];
	unsubscribed: string[] = [];
	private listListeners = new Set<() => void>();
	private promptListeners = new Set<() => void>();
	constructor(
		public resources: Resource[],
		public templates: ResourceTemplate[],
		private caps: Record<string, unknown> = { resources: { subscribe: true, listChanged: true } },
	) {}
	isConnected() {
		return this.connected;
	}
	getConnectionGeneration() {
		return this.generation;
	}
	getServerCapabilities() {
		return this.caps;
	}
	async listResources() {
		return this.resources;
	}
	async listResourceTemplates() {
		return this.templates;
	}
	async readResource(uri: string): Promise<ResourceContent> {
		this.reads.push(uri);
		return { uri, content: `body of ${uri}`, isBinary: false, mimeType: "text/plain" };
	}
	async subscribeResource(uri: string) {
		this.subscribed.push(uri);
	}
	async unsubscribeResource(uri: string) {
		this.unsubscribed.push(uri);
	}
	onResourcesListChanged(l: () => void) {
		this.listListeners.add(l);
		return () => this.listListeners.delete(l);
	}
	onResourceUpdated() {
		return () => {};
	}
	onPromptsListChanged(l: () => void) {
		this.promptListeners.add(l);
		return () => this.promptListeners.delete(l);
	}
	fireListChanged() {
		for (const l of this.listListeners) l();
	}
	firePromptsChanged() {
		for (const l of this.promptListeners) l();
	}
}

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

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5));
}

function clientsOf(fake: TemplateFakeClient, name = "logs"): Map<string, MCPClient> {
	return new Map([[name, fake as unknown as MCPClient]]);
}

describe("candidateUrisForSegments", () => {
	for (const uri of [
		"file:///logs/2026-12-08.txt",
		"logs://app/2026-12-08",
		"memo:notes",
		"https://h/img.png?size=2",
		"https://h/docs/",
		"user://42/profile",
	]) {
		it(`inverts ${uri}`, () => {
			expect(candidateUrisForSegments(resourceUriToSegments(uri))).toContain(uri);
		});
	}

	it("returns nothing for paths too short to name a resource", () => {
		expect(candidateUrisForSegments(["file"])).toEqual([]);
	});
});

describe("McpResourceFs resource templates", () => {
	it("reads an expanded template URI that is absent from resources/list", async () => {
		const fake = new TemplateFakeClient(
			[],
			[{ uriTemplate: "logs://app/{date}", name: "daily log" }],
			{ resources: {} },
		);
		const fs = new McpResourceFs({ clients: clientsOf(fake), db, siteId: "local" });
		await fs.syncClients();
		const path = "/logs/logs/app/2026-12-08";
		expect(await fs.exists(path)).toBe(true);
		expect((await fs.stat(path)).isFile).toBe(true);
		expect(await fs.readFile(path)).toBe("body of logs://app/2026-12-08");
		expect(fake.reads).toEqual(["logs://app/2026-12-08"]);
		// Template reads are on demand: they never enter the static listing.
		expect(await fs.readdir("/logs")).toEqual([]);
	});

	it("matches multi-variable and query-expression templates", async () => {
		const fake = new TemplateFakeClient(
			[],
			[
				{ uriTemplate: "user://{id}/profile", name: "profile" },
				{ uriTemplate: "https://h/search{?q}", name: "search" },
			],
			{ resources: {} },
		);
		const fs = new McpResourceFs({ clients: clientsOf(fake), db, siteId: "local" });
		await fs.syncClients();
		expect(await fs.readFile("/logs/user/42/profile")).toBe("body of user://42/profile");
		expect(await fs.readFile("/logs/https/h/search%3Fq=bound")).toBe(
			"body of https://h/search?q=bound",
		);
	});

	it("rejects a path that matches no template with ENOENT", async () => {
		const fake = new TemplateFakeClient([], [{ uriTemplate: "user://{id}/profile", name: "p" }], {
			resources: {},
		});
		const fs = new McpResourceFs({ clients: clientsOf(fake), db, siteId: "local" });
		await fs.syncClients();
		expect(await fs.exists("/logs/user/42/settings")).toBe(false);
		await expect(fs.readFile("/logs/user/42/settings")).rejects.toThrow("ENOENT");
		await expect(fs.readFile("/other/user/42/profile")).rejects.toThrow("ENOENT");
	});

	it("resolves remote servers' templates from synced hosts.mcp_capabilities", async () => {
		insertRow(
			db,
			"hosts",
			{
				site_id: "peer",
				host_name: "peer",
				version: "test",
				sync_url: null,
				mcp_servers: JSON.stringify(["wiki"]),
				mcp_tools: JSON.stringify(["wiki"]),
				models: null,
				online_at: new Date().toISOString(),
				platforms: null,
				mcp_tool_annotations: null,
				commit_hash: null,
				mcp_capabilities: JSON.stringify({
					wiki: { resources: [], resourceTemplates: [{ uriTemplate: "wiki://page/{title}" }] },
				}),
				work_spool_capable: 1,
				deleted: 0,
				modified_at: new Date().toISOString(),
			},
			"peer",
		);
		const remoteReads: Array<[string, string, string | undefined]> = [];
		const fs = new McpResourceFs({
			clients: new Map(),
			db,
			siteId: "local",
			remoteReader: async (server, uri, owner) => {
				remoteReads.push([server, uri, owner]);
				return { uri, content: "remote page", isBinary: false };
			},
		});
		expect(await fs.readFile("/wiki/wiki/page/Home")).toBe("remote page");
		expect(remoteReads).toEqual([["wiki", "wiki://page/Home", "peer"]]);
	});
});

describe("McpResourceFs subscriptions", () => {
	it("unsubscribes resources removed on list_changed", async () => {
		const fake = new TemplateFakeClient(
			[
				{ uri: "mem://a", name: "a" },
				{ uri: "mem://b", name: "b" },
			],
			[],
		);
		const republished: string[] = [];
		const fs = new McpResourceFs({
			clients: clientsOf(fake),
			db,
			siteId: "local",
			onLocalInventoryChanged: (server) => {
				republished.push(server);
			},
		});
		await fs.syncClients();
		expect(fake.subscribed).toEqual(["mem://a", "mem://b"]);

		fake.resources = [
			{ uri: "mem://b", name: "b" },
			{ uri: "mem://c", name: "c" },
		];
		fake.fireListChanged();
		await settle();
		expect(fake.unsubscribed).toEqual(["mem://a"]);
		expect(fake.subscribed).toEqual(["mem://a", "mem://b", "mem://c"]);
		expect(republished).toEqual(["logs"]);
	});

	it("resubscribes after a reconnect starts a new session generation", async () => {
		const fake = new TemplateFakeClient([{ uri: "mem://a", name: "a" }], []);
		const fs = new McpResourceFs({ clients: clientsOf(fake), db, siteId: "local" });
		await fs.syncClients();
		fake.generation = 2;
		await fs.syncClients();
		expect(fake.subscribed).toEqual(["mem://a", "mem://a"]);
		expect(fake.unsubscribed).toEqual([]);
	});
});

describe("McpResourceFs prompt inventory republish (#522)", () => {
	it("republishes capabilities on prompts/list_changed", async () => {
		const fake = new TemplateFakeClient([], [], { prompts: { listChanged: true } });
		const republished: string[] = [];
		const fs = new McpResourceFs({
			clients: clientsOf(fake),
			db,
			siteId: "local",
			onLocalInventoryChanged: (server) => {
				republished.push(server);
			},
		});
		await fs.syncClients();
		fake.firePromptsChanged();
		await settle();
		expect(republished).toEqual(["logs"]);
	});
});

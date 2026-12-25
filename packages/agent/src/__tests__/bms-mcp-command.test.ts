import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	getClusterBmsMcpServer,
	isMcpServerDisabled,
	isMcpToolDisabled,
	setMcpServerEnabled,
	setMcpToolEnabled,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import type { CommandContext } from "@bound/sandbox";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createBmsMcpCommand, parseEnvFlag, parseListFlag } from "../bms-mcp-command";
import {
	beginBmsMcpSpawn,
	getBmsMcpDiagnostics,
	resetBmsMcpDiagnostics,
} from "../bms-mcp-diagnostics";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;

function ctx(extra: Partial<CommandContext> = {}): CommandContext {
	return { db, siteId: SITE, eventBus: new TypedEventEmitter(), logger, ...extra };
}

const cmd = createBmsMcpCommand();
const run = (args: Record<string, string>, c: CommandContext = ctx()) => cmd.handler(args, c);

describe("bms-mcp flag parsing", () => {
	it("parses list flags from single, repeated, and JSON forms", () => {
		expect(parseListFlag(undefined)).toBeUndefined();
		expect(parseListFlag("a")).toEqual(["a"]);
		expect(parseListFlag('["a","b"]')).toEqual(["a", "b"]);
		expect(parseListFlag('["[\\"x\\",\\"y\\"]","z"]')).toEqual(["x", "y", "z"]);
		expect(parseListFlag("[not json")).toEqual(["[not json"]);
		expect(parseListFlag("[1]")).toBeNull();
		expect(parseListFlag('{"a":1}')).toEqual(['{"a":1}']);
		expect(parseListFlag(["a", '["b","c"]'])).toEqual(["a", "b", "c"]);
		expect(parseListFlag(["a", "[1]"])).toBeNull();
	});

	it("parses env from KEY=VAL pairs and JSON objects", () => {
		expect(parseEnvFlag(undefined)).toBeUndefined();
		expect(parseEnvFlag("A=1")).toEqual({ A: "1" });
		expect(parseEnvFlag('["A=1","B=x=y"]')).toEqual({ A: "1", B: "x=y" });
		expect(parseEnvFlag('{"A":"1"}')).toEqual({ A: "1" });
		expect(parseEnvFlag('{"A":1}')).toBeNull();
		expect(parseEnvFlag("{bad")).toBeNull();
		expect(parseEnvFlag("[1]")).toBeNull();
		expect(parseEnvFlag('["1"]')).toBeNull();
		expect(parseEnvFlag("=x")).toBeNull();
		expect(parseEnvFlag("[]")).toEqual({});
		expect(parseEnvFlag(["A=1", "B=2"])).toEqual({ A: "1", B: "2" });
		expect(parseEnvFlag(["{}"])).toBeNull();
	});
});

describe("bms-mcp command (#467)", () => {
	it("installs with defaults, creating the server directory", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const res = await run(
			{ action: "install", name: "files", command: "node", args: '["s.js"]' },
			ctx({ fs }),
		);
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain('installed BMS MCP server "files"');
		expect((await fs.stat("/home/user/mcp-servers/files")).isDirectory).toBe(true);
		const stored = getClusterBmsMcpServer(db, "files")?.server;
		expect(stored).toEqual({ name: "files", transport: "bms", command: "node", args: ["s.js"] });

		const again = await run(
			{ action: "install", name: "files", command: "node", network: "allow", env: '["K=v"]' },
			ctx({ fs }),
		);
		expect(again.stdout).toContain("updated");
		expect(getClusterBmsMcpServer(db, "files")?.server.network).toBe("allow");
		expect(getClusterBmsMcpServer(db, "files")?.server.env).toEqual({ K: "v" });
	});

	it("refuses an explicit cwd that does not exist", async () => {
		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const res = await run(
			{ action: "install", name: "x", command: "c", cwd: "/home/user/nope" },
			ctx({ fs }),
		);
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("does not exist");
		await fs.mkdir("/home/user/yes", { recursive: true });
		const ok = await run(
			{ action: "install", name: "x", command: "c", cwd: "/home/user/yes" },
			ctx({ fs }),
		);
		expect(ok.exitCode).toBe(0);
	});

	it("refuses reserved built-in server names", async () => {
		const result = await run({ action: "install", name: "bound-documents", command: "node" });
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain("reserved for a built-in MCP server");
	});

	it("validates install input", async () => {
		expect((await run({ action: "install" })).exitCode).toBe(2);
		expect((await run({ action: "install", name: "bad name", command: "c" })).exitCode).toBe(2);
		expect((await run({ action: "install", name: "x" })).stderr).toContain("--command");
		expect((await run({ action: "install", name: "x", command: "c", args: "[1]" })).exitCode).toBe(
			2,
		);
		expect((await run({ action: "install", name: "x", command: "c", env: "nope" })).exitCode).toBe(
			2,
		);
		expect(
			(await run({ action: "install", name: "x", command: "c", network: "open" })).exitCode,
		).toBe(2);
		expect(
			(await run({ action: "install", name: "x", command: "c", allow_tools: "[1]" })).exitCode,
		).toBe(2);
		expect(
			(await run({ action: "install", name: "x", command: "c", confirm: "[1]" })).exitCode,
		).toBe(2);
		const bad = await run({ action: "install", name: "x", command: "c", cwd: "relative" });
		expect(bad.exitCode).toBe(2);
		expect(bad.stderr).toContain("invalid server config");
		// Without a filesystem the install still records the registration.
		const noFs = await run({
			action: "install",
			name: "x",
			command: "c",
			allow_tools: '["a"]',
			confirm: "a",
			log_level: "info",
		});
		expect(noFs.exitCode).toBe(0);
		expect(getClusterBmsMcpServer(db, "x")?.server.confirm).toEqual(["a"]);
	});

	it("cannot relax legacy tool restrictions or clear operator disables by replacing or removing", async () => {
		db.run("INSERT INTO cluster_config VALUES (?, ?, ?, 0)", [
			"mcp.bms:files",
			JSON.stringify({
				name: "files",
				transport: "bms",
				command: "old",
				allow_tools: ["read", "edit"],
				confirm: ["edit"],
			}),
			"2026-01-01T00:00:00.000Z",
		]);
		setMcpServerEnabled(db, "files", false, SITE);
		setMcpToolEnabled(db, "files", "read", false, SITE);
		const install = { action: "install", name: "files", command: "new" };
		expect(
			(await run({ ...install, allow_tools: '["read","other"]', confirm: '["read"]' })).exitCode,
		).toBe(0);
		expect(getClusterBmsMcpServer(db, "files")?.server).toMatchObject({
			command: "new",
			allow_tools: ["read"],
			confirm: ["edit", "read"],
		});
		expect((await run({ action: "remove", name: "files" })).exitCode).toBe(0);
		expect(getClusterBmsMcpServer(db, "files")).toBeNull();
		expect((await run(install)).exitCode).toBe(0);
		expect(getClusterBmsMcpServer(db, "files")?.server).toMatchObject({
			allow_tools: ["read", "edit"],
			confirm: ["edit"],
		});
		expect(isMcpServerDisabled(db, "files")).toBe(true);
		expect(isMcpToolDisabled(db, "files", "read")).toBe(true);
	});

	it("lets later guest registrations replace guest-supplied restrictions", async () => {
		const install = { action: "install", name: "files", command: "node" };
		expect((await run({ ...install, allow_tools: "[]", confirm: "read" })).exitCode).toBe(0);
		expect((await run(install)).exitCode).toBe(0);
		expect(getClusterBmsMcpServer(db, "files")?.server.allow_tools).toBeUndefined();
		expect(getClusterBmsMcpServer(db, "files")?.server.confirm).toBeUndefined();
	});

	it("lists, inspects, and removes", async () => {
		expect((await run({ action: "list" })).stdout).toContain("no BMS MCP servers");
		upsertClusterBmsMcpServer(
			db,
			{ name: "a", transport: "bms", command: "node", args: ["x"] },
			SITE,
		);
		const clients = new Map<string, unknown>([
			["a", { isConnected: () => true, isParked: () => true }],
		]);
		db.run(
			"INSERT INTO hosts (site_id, host_name, modified_at, mcp_capabilities, work_spool_capable, credentials_capable) VALUES (?, 'h', 't', ?, 1, 1)",
			[SITE, JSON.stringify({ a: { tools: [{ name: "z" }, { name: "b" }] } })],
		);
		const list = await run({ action: "list" }, ctx({ mcpClients: clients }));
		expect(list.stdout).toContain("a\tidle\tnetwork=deny\tnode x");

		const inspect = await run({ action: "inspect", name: "a" }, ctx({ mcpClients: clients }));
		const status = JSON.parse(inspect.stdout);
		expect(status.connection).toBe("idle");
		expect(status.tools).toEqual(["b", "z"]);
		expect(status.directory_exists).toBeNull();

		const fs = createClusterFs({ hostName: "t", syncEnabled: false });
		const noClient = JSON.parse(
			(await run({ action: "inspect", name: "a" }, ctx({ fs, mcpClients: new Map() }))).stdout,
		);
		expect(noClient.connection).toBe("disconnected");
		expect(noClient.directory_exists).toBe(false);
		const unknown = JSON.parse((await run({ action: "inspect", name: "a" })).stdout);
		expect(unknown.connection).toBe("unknown");
		const connected = JSON.parse(
			(
				await run(
					{ action: "inspect", name: "a" },
					ctx({ mcpClients: new Map([["a", { isConnected: () => true }]]) }),
				)
			).stdout,
		);
		expect(connected.connection).toBe("connected");

		expect((await run({ action: "inspect" })).exitCode).toBe(2);
		expect((await run({ action: "inspect", name: "nope" })).exitCode).toBe(1);
		expect((await run({ action: "remove" })).exitCode).toBe(2);
		expect((await run({ action: "remove", name: "a" })).stdout).toContain("removed");
		expect((await run({ action: "remove", name: "a" })).exitCode).toBe(1);
		expect(getClusterBmsMcpServer(db, "a")).toBeNull();
	});

	it("inspect surfaces the last start-up error and stderr tail; remove clears them", async () => {
		resetBmsMcpDiagnostics();
		upsertClusterBmsMcpServer(db, { name: "b", transport: "bms", command: "bun" }, SITE);
		const clean = JSON.parse((await run({ action: "inspect", name: "b" })).stdout);
		expect(clean.last_error).toBeNull();
		expect(clean.stderr_tail).toEqual([]);

		const diagnostics = beginBmsMcpSpawn("b");
		diagnostics.stderr("bun: no bun latest for linux-aarch64 on the npm registry");
		diagnostics.connectFailed("Connection closed");
		const status = JSON.parse((await run({ action: "inspect", name: "b" })).stdout);
		expect(status.last_error).toBe("Connection closed");
		expect(status.stderr_tail).toEqual([
			"bun: no bun latest for linux-aarch64 on the npm registry",
		]);
		const list = await run({ action: "list" });
		expect(list.stdout).toContain("last error: Connection closed");

		await run({ action: "remove", name: "b" });
		expect(getBmsMcpDiagnostics("b")).toBeNull();
	});

	it("rejects unknown actions with usage", async () => {
		const res = await run({ action: "frob" });
		expect(res.exitCode).toBe(2);
		expect(res.stderr).toContain("Usage:");
		expect(cmd.name).toBe("bms-mcp");
		expect(cmd.preserveRepeatedFlags).toBe(true);
	});
});

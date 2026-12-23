import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getClusterBmsMcpServer } from "@bound/core";
import type { CommandContext } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { createBmsMcpCommand } from "../bms-mcp-command";

let db: Database;
beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;
const ctx = (): CommandContext => ({
	db,
	siteId: "site-a",
	eventBus: new TypedEventEmitter(),
	logger,
});
const cmd = createBmsMcpCommand();

describe("bms-mcp install --runtimes (#817)", () => {
	it("stores declared runtimes from a comma list, deduplicated", async () => {
		const res = await cmd.handler(
			{
				action: "install",
				name: "booth",
				command: "bun",
				args: "server.js",
				runtimes: "bun,node,bun",
			},
			ctx(),
		);
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain("runtimes: bun, node");
		expect(getClusterBmsMcpServer(db, "booth")?.server.runtimes).toEqual(["bun", "node"]);
	});

	it("rejects an unknown runtime", async () => {
		const res = await cmd.handler(
			{ action: "install", name: "x", command: "c", runtimes: "ruby" },
			ctx(),
		);
		expect(res.exitCode).toBe(2);
		expect(res.stderr).toContain("runtimes");
		expect(getClusterBmsMcpServer(db, "x")).toBeNull();
	});
});

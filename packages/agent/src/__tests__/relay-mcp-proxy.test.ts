/**
 * Tests for remote MCP proxy commands via relay.
 *
 * Regression: the sandbox reduces command return values to
 * { stdout, stderr, exitCode }, stripping extra fields like
 * outboxEntryId. This caused isRelayRequest() to always return false,
 * so the agent loop never entered RELAY_WAIT for remote MCP tool calls.
 * The tool result was "Command completed successfully" (empty stdout).
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { CommandContext } from "@bound/sandbox";
import { loopContextStorage, runCommandDefinition } from "@bound/sandbox";
import type { Logger } from "@bound/shared";
import { TypedEventEmitter } from "@bound/shared";
import {
	generateRemoteMCPProxyCommands,
	isRelayRequest,
	type RelayToolCallRequest,
} from "../mcp-bridge";

let db: Database;

beforeEach(() => {
	// In-memory: these tests pass `db` directly and never reopen it from a path.
	// A file-backed DB per test cost seconds per test on Windows (NTFS + Defender + WAL).
	const sqlite3 = require("bun:sqlite");
	db = new sqlite3.Database(":memory:");
	applySchema(db);

	// Seed a remote host with MCP tools
	db.run(
		`INSERT INTO hosts (site_id, host_name, mcp_tools, online_at, modified_at, work_spool_capable, deleted)
		 VALUES (?, ?, ?, ?, ?, 1, 0)`,
		[
			"remote-spoke-1",
			"remote-spoke",
			JSON.stringify(["github", "atproto"]),
			new Date().toISOString(),
			new Date().toISOString(),
		],
	);
});

afterEach(() => {
	try {
		db.close();
	} catch {
		/* already closed */
	}
});

function createTestContext(overrides?: Partial<CommandContext>): CommandContext {
	const logger: Logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
	};
	return {
		db,
		siteId: "local-hub-site",
		eventBus: new TypedEventEmitter(),
		logger,
		...overrides,
	};
}

describe("Remote MCP proxy commands via relay", () => {
	it("generates proxy commands for remote MCP servers", () => {
		const { commands, remoteServerNames } = generateRemoteMCPProxyCommands(
			db,
			"local-hub-site",
			new Set(), // no local servers
		);

		expect(remoteServerNames.size).toBe(2);
		expect(remoteServerNames.has("github")).toBe(true);
		expect(remoteServerNames.has("atproto")).toBe(true);
		expect(commands.length).toBe(2);
	});

	it("proxy command handler writes relay outbox entry and returns RelayToolCallRequest", async () => {
		const { commands } = generateRemoteMCPProxyCommands(db, "local-hub-site", new Set());
		const githubCmd = commands.find((c) => c.name === "github");
		if (!githubCmd) throw new Error("expected github command");

		const ctx = createTestContext();
		const result = await githubCmd.handler(
			{ subcommand: "list_commits", owner: "karashiiro", repo: "bound" },
			ctx,
		);

		// Direct handler call should return RelayToolCallRequest
		expect(isRelayRequest(result)).toBe(true);
		const relayReq = result as RelayToolCallRequest;
		expect(relayReq.outboxEntryId).toBeDefined();
		expect(relayReq.targetSiteId).toBe("remote-spoke-1");
		expect(relayReq.toolName).toBe("github");

		// Should have written a durable_work request row.
		const durable = db
			.query("SELECT kind FROM durable_work WHERE kind = 'tool_call'")
			.all() as Array<{ kind: string }>;
		expect(durable.length).toBe(1);
		expect(durable[0].kind).toBe("tool_call");
	});

	it("proxy command handler attaches target host annotations to the relay request", async () => {
		// Update the seeded remote host with mcp_tool_annotations so the proxy
		// can look them up at dispatch time and attach to the relay request.
		db.run("UPDATE hosts SET mcp_tool_annotations = ? WHERE site_id = ?", [
			JSON.stringify({
				github: {
					list_commits: { idempotentHint: true, readOnlyHint: true },
					create_issue: { idempotentHint: false, readOnlyHint: false },
				},
			}),
			"remote-spoke-1",
		]);

		const { commands } = generateRemoteMCPProxyCommands(db, "local-hub-site", new Set());
		const githubCmd = commands.find((c) => c.name === "github");
		if (!githubCmd) throw new Error("expected github command");

		const ctx = createTestContext();

		// Read-only subcommand: annotations should propagate as readOnly=true.
		const readResult = (await githubCmd.handler(
			{ subcommand: "list_commits", owner: "k", repo: "b" },
			ctx,
		)) as RelayToolCallRequest;
		expect(readResult.annotations).toEqual({ idempotent: true, readOnly: true });

		// Mutating subcommand: annotations should propagate as both false.
		const writeResult = (await githubCmd.handler(
			{ subcommand: "create_issue", title: "x" },
			ctx,
		)) as RelayToolCallRequest;
		expect(writeResult.annotations).toEqual({ idempotent: false, readOnly: false });

		// Unknown subcommand: empty object (no info).
		const unknownResult = (await githubCmd.handler(
			{ subcommand: "mystery_op" },
			ctx,
		)) as RelayToolCallRequest;
		expect(unknownResult.annotations).toEqual({});
	});

	it("exec wrapper returns relay request instead of empty result", async () => {
		// This is the end-to-end test matching the production exec wrapper.
		// The wrapper should detect store.relayRequest and return it as the result,
		// overriding the stripped command result.
		const { commands } = generateRemoteMCPProxyCommands(db, "local-hub-site", new Set());
		const ctx = createTestContext();
		const run = (cmd: string) => {
			const [name, ...argv] = cmd.split(" ");
			const def = commands.find((c) => c.name === name);
			if (!def) throw new Error(`no command ${name}`);
			return runCommandDefinition(def, ctx, argv);
		};

		// Replicate the production exec wrapper from agent-factory.ts
		const execWithRelay = async (cmd: string) => {
			const store = {
				threadId: "test-thread",
				taskId: undefined,
				relayRequest: undefined as unknown,
			};
			const result = await loopContextStorage.run(store, () => run(cmd));
			// The wrapper should detect and return the relay request
			if (store.relayRequest && isRelayRequest(store.relayRequest)) {
				const req = store.relayRequest;
				store.relayRequest = undefined;
				return req;
			}
			return result;
		};

		const result = await execWithRelay("github list_commits --owner karashiiro --repo bound");
		expect(isRelayRequest(result)).toBe(true);
		const relayReq = result as RelayToolCallRequest;
		expect(relayReq.outboxEntryId).toBeDefined();
		expect(relayReq.targetSiteId).toBe("remote-spoke-1");
	});

	it("relays a JSON flag value verbatim and repeated flags as arrays (#781)", async () => {
		const { commands } = generateRemoteMCPProxyCommands(db, "local-hub-site", new Set());
		const def = commands.find((c) => c.name === "github");
		if (!def) throw new Error("expected github command");
		const elements = '[{"type":"rectangle"}]';
		await loopContextStorage.run({ threadId: "test-thread" }, () =>
			runCommandDefinition(def, createTestContext(), [
				"create_view",
				"--elements",
				elements,
				"--tag",
				"a",
				"--tag",
				"b",
			]),
		);
		const row = db.query("SELECT payload FROM durable_work WHERE kind = 'tool_call'").get() as {
			payload: string;
		};
		expect(JSON.parse(row.payload).args).toEqual({
			subcommand: "create_view",
			elements,
			tag: ["a", "b"],
		});
	});
});

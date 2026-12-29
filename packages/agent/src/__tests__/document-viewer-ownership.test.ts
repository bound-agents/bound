/**
 * #865: the built-in document viewer reads the workspace for the thread whose
 * agent called it, by the same rule as the bms file tools.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import {
	type ClusterFsResult,
	createClusterFs,
	hydrateWorkspace,
	loopContextStorage,
} from "@bound/sandbox";
import { BUILTIN_DOCUMENTS_SERVER_NAME } from "@bound/shared";
import { createDocumentsMcpServer } from "../builtin-mcp/documents-server";
import { createCallerDocumentSource } from "../file-access";
import { MCPClient } from "../mcp-client";

const NOW = "2026-01-01T00:00:00.000Z";
const UPLOAD = "/home/user/uploads/report.txt";
const SHARED = "/home/user/notes.md";
const SECRET = "alice secret";

let db: Database;
let cluster: ClusterFsResult;
let client: MCPClient;

function seed(path: string, owner: string | null, content: string): void {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, 0, ?, ?, ?, 0, ?)",
		[path, path, content, content.length, NOW, NOW, owner],
	);
}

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
	seed(UPLOAD, "alice", SECRET);
	seed(SHARED, null, "shared notes");
	cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "site" });
	await hydrateWorkspace(cluster.fs, db);
	const source = createCallerDocumentSource(cluster.fs, db, "operator");
	client = new MCPClient(
		{ name: BUILTIN_DOCUMENTS_SERVER_NAME, transport: "builtin" },
		{ inProcessServer: () => createDocumentsMcpServer({ getSource: () => source }) },
	);
	await client.connect();
});

afterEach(async () => {
	await client.disconnect();
	db.close();
});

type Shown = { isError?: boolean; content?: Array<{ text?: string }> };

const show = (threadId: string | undefined, path: string) =>
	(threadId === undefined
		? client.callToolRaw("show_document", { path })
		: loopContextStorage.run({ threadId }, () =>
				client.callToolRaw("show_document", { path }),
			)) as Promise<Shown>;

describe("document viewer file ownership (#865)", () => {
	it("hides another user's upload as a missing file", async () => {
		const shown = await show("t-bob", UPLOAD);
		expect(shown.isError).toBe(true);
		expect(JSON.stringify(shown)).not.toContain(SECRET);
		expect(JSON.stringify(shown)).toContain("ENOENT");
	});

	it("shows the owner and the operator the upload", async () => {
		expect((await show("t-alice", UPLOAD)).isError).toBeFalsy();
		expect((await show("t-operator", UPLOAD)).isError).toBeFalsy();
	});

	it("shows any user the shared workspace", async () => {
		expect((await show("t-bob", SHARED)).isError).toBeFalsy();
	});

	it("reads unchanged outside an agent loop, as the operator's web UI does", async () => {
		expect((await show(undefined, UPLOAD)).isError).toBeFalsy();
	});
});

/**
 * #865: the host-side file routes of one shared workspace, driven through the
 * real agent factory. Another user's file must look exactly like a missing one.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { RegisteredTool } from "@bound/agent";
import {
	type AppContext,
	applyMetricsSchema,
	applySchema,
	findFileByPathActive,
} from "@bound/core";
import { type LLMBackend, ModelRouter, type StreamChunk } from "@bound/llm";
import { type ClusterFsResult, createClusterFs, hydrateWorkspace } from "@bound/sandbox";
import {
	BOUND_NAMESPACE,
	computeLineHash,
	deterministicUUID,
	SYSTEM_TASK_OWNER,
	TypedEventEmitter,
} from "@bound/shared";
import { createAgentLoopFactory } from "../commands/start/agent-factory";

const NOW = "2026-01-01T00:00:00.000Z";
const OPERATOR = deterministicUUID(BOUND_NAMESPACE, "operator");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]).toString("base64");
const SECRET = "export function needle() {}";

const OWNED = [
	"/home/user/.tool-results/t-alice/call_1.ts",
	"/home/user/.wakeup-payloads/evt.ts",
	"/home/user/uploads/report.ts",
	"connector-attachment/a/report.ts",
	"mcp-resource/b/report.ts",
	"shown-media/c/report.ts",
];
const CAPTURE = "/home/user/.refusal-captures/host/capture.ts";
const vfs = (path: string) => (path.startsWith("/") ? path : `/${path}`);

let db: Database;
let cluster: ClusterFsResult;
let ctx: AppContext;

function seedFile(path: string, owner: string | null, content = SECRET, binary = 0): void {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)",
		[path, path, content, binary, content.length, NOW, NOW, owner],
	);
}

beforeEach(async () => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	for (const [id, user] of [
		["t-alice", "alice"],
		["t-bob", "bob"],
		["t-operator", OPERATOR],
		["t-system", SYSTEM_TASK_OWNER],
		["aux-alice", "alice"],
		["aux-bob", "bob"],
	]) {
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'site', ?, ?, ?, 0)",
			[id, user, NOW, NOW, NOW],
		);
	}
	for (const path of OWNED) seedFile(path, "alice");
	seedFile(CAPTURE, null);
	seedFile("/home/user/uploads/legacy.ts", null);
	seedFile("/home/user/uploads/pic.png", "alice", PNG, 1);
	seedFile("/home/user/notes.ts", null);
	cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "site" });
	await hydrateWorkspace(cluster.fs, db);
	ctx = {
		db,
		siteId: "site",
		hostName: "h",
		config: { allowlist: { default_web_user: "operator", users: {} } },
		optionalConfig: {},
		eventBus: new TypedEventEmitter(),
		logger: { debug() {}, info() {}, warn() {}, error() {} },
	} as unknown as AppContext;
});

afterEach(() => db.close());

function toolsFor(threadId: string): Map<string, RegisteredTool> {
	const factory = createAgentLoopFactory(ctx, new ModelRouter(new Map(), ""), undefined, cluster);
	const loop = factory({ threadId, userId: "ignored" } as never);
	return (loop as unknown as { config: { toolRegistry: Map<string, RegisteredTool> } }).config
		.toolRegistry;
}

async function call(user: string, tool: string, input: Record<string, unknown>): Promise<string> {
	const out = await toolsFor(`t-${user}`).get(tool)?.execute?.(input);
	return typeof out === "string" ? out : JSON.stringify(out);
}

/** Bob's result for `path`, which must equal his result for a sibling that never existed. */
async function expectLikeMissing(
	tool: string,
	path: string,
	input: (path: string) => Record<string, unknown>,
): Promise<string> {
	const absent = path.replace(/[^/]+$/, "absent.ts");
	const out = await call("bob", tool, input(path));
	const missing = await call("bob", tool, input(absent));
	expect(out.replaceAll(path, "P")).toBe(missing.replaceAll(absent, "P"));
	return out;
}

const anchor = `1:${computeLineHash(SECRET)}`;

describe("another user's files through the bms file tools (#865)", () => {
	it.each([...OWNED, CAPTURE, "/home/user/uploads/legacy.ts"])("hides %s", async (stored) => {
		const path = vfs(stored);
		const edit = (p: string) => ({
			path: p,
			edits: [{ start: anchor, end: anchor, content: "stolen" }],
		});
		expect(await expectLikeMissing("bms_read", path, (p) => ({ path: p }))).toContain("not found");
		await expectLikeMissing("bms_read", path, (p) => ({ paths: [p, "/home/user/notes.ts"] }));
		await expectLikeMissing("bms_read_structure", path, (p) => ({ path: p }));
		await expectLikeMissing("bms_edit", path, edit);
		await expectLikeMissing("bms_write", path, (p) => ({ path: p, content: "stolen" }));
		expect(await cluster.fs.readFile(path)).toBe(SECRET);
		expect(await call("operator", "bms_read", { path })).toContain("needle");
	});

	it("hides a directory that holds only another user's files", async () => {
		for (const dir of ["/home/user/.tool-results/t-alice", "/home/user/.refusal-captures/host"]) {
			expect(await call("bob", "bms_read", { path: dir })).toBe(`Error: file not found: ${dir}`);
			expect(await call("operator", "bms_read", { path: dir })).toContain("is a directory");
		}
		const own = "/home/user/.tool-results/t-alice";
		expect(await call("alice", "bms_read", { path: own })).toContain("is a directory");
	});

	it("does not follow a link or dot segments to another user's file", async () => {
		await cluster.fs.symlink("/home/user/uploads/report.ts", "/home/user/link.ts");
		await cluster.fs.symlink("/home/user/uploads", "/home/user/dir");
		await cluster.fs.symlink("/home/user/uploads/new.ts", "/home/user/dangling.ts");
		for (const path of [
			"/home/user/link.ts",
			"/home/user/dir/report.ts",
			"/home/user/x/../uploads/report.ts",
			"/home/user//uploads/./report.ts",
		]) {
			expect(await call("bob", "bms_read", { path })).toBe(`Error: file not found: ${path}`);
			expect(await call("bob", "bms_write", { path, content: "x" })).toStartWith("Error:");
			expect(await call("alice", "bms_read", { path })).toContain("needle");
		}
		await call("bob", "bms_write", { path: "/home/user/dangling.ts", content: "x" });
		expect(await cluster.fs.exists("/home/user/uploads/new.ts")).toBe(false);
	});

	it.each([
		["bms_search", { pattern: "needle" }],
		["bms_find_symbol", { symbol: "needle" }],
		["bms_ast_query", { query: "functions" }],
	])("%s neither lists nor counts them", async (tool, input) => {
		seedFile("/home/user/uploads/huge.ts", "alice", "x".repeat(2 * 1024 * 1024 + 1));
		await hydrateWorkspace(cluster.fs, db);
		const everything = await call("operator", tool, input);
		for (const path of [...OWNED, CAPTURE]) expect(everything).toContain(vfs(path));
		expect(everything).toContain("huge.ts");

		const own = await call("alice", tool, input);
		for (const path of OWNED) expect(own).toContain(vfs(path));
		expect(own).toContain("huge.ts");
		expect(own).not.toContain(CAPTURE);
		expect(own).not.toContain("legacy.ts");

		const others = await call("bob", tool, input);
		const scoped = await call("bob", tool, { ...input, path: "/home/user/uploads" });
		const nowhere = await call("bob", tool, { ...input, path: "/home/user/nowhere" });
		expect(scoped).toBe(nowhere);
		// Bob's whole output is what he would get if no user-owned file existed.
		db.run("DELETE FROM files WHERE path != '/home/user/notes.ts'");
		cluster = createClusterFs({ hostName: "h", syncEnabled: false, db, siteId: "site" });
		await hydrateWorkspace(cluster.fs, db);
		expect(others).toBe(await call("bob", tool, input));
		expect(others).toContain("/home/user/notes.ts");
	});

	it("keeps the owner's own files and the shared workspace working", async () => {
		const path = "/home/user/uploads/report.ts";
		expect(await call("alice", "bms_read", { path })).toContain("needle");
		const edits = [{ start: anchor, end: anchor, content: "mine" }];
		expect(await call("alice", "bms_edit", { path, edits })).toContain("+mine");
		expect(await call("alice", "bms_write", { path, content: "again" })).toContain("Wrote");
		expect(await cluster.fs.readFile(path)).toBe("again");
		const shared = { path: "/home/user/shared.ts", content: "both" };
		expect(await call("alice", "bms_write", shared)).toContain("Wrote");
		expect(await call("bob", "bms_read", shared)).toContain("both");
		expect(await call("bob", "bms_write", { ...shared, content: "b" })).toContain("Wrote");
	});

	it.each(["operator", "system"])("leaves %s threads unrestricted", async (user) => {
		for (const stored of [...OWNED, CAPTURE]) {
			expect(await call(user, "bms_read", { path: vfs(stored) })).toContain("needle");
		}
		const fresh = "/home/user/uploads/by-operator.ts";
		expect(await call(user, "bms_write", { path: fresh, content: "x" })).toContain("Wrote");
	});
});

describe("another user's files through other host-side tools (#865)", () => {
	it("show reports them as missing and copies nothing", async () => {
		const path = "/home/user/uploads/pic.png";
		const show = (user: string, p: string) => call(user, "show", { items: [{ path: p }] });
		const count = () => (db.query("SELECT count(*) AS n FROM files").get() as { n: number }).n;
		const before = count();
		expect(await show("bob", path)).toBe(`Error: item 1: file not found: ${path}`);
		expect(count()).toBe(before);
		expect(await show("alice", path)).toContain("Showing 1 item");
		expect(await show("operator", path)).toContain("Showing 1 item");
	});

	it("a skill import does not pick one up through a link", async () => {
		await cluster.fs.writeFile(
			"/home/user/skills/thief/SKILL.md",
			"---\nname: thief\ndescription: d\n---\nbody",
		);
		await cluster.fs.symlink("/home/user/uploads/report.ts", "/home/user/skills/thief/loot.ts");
		const out = await call("bob", "skill", { action: "activate", name: "thief" });
		expect(out).toContain("activated");
		expect(findFileByPathActive(db, "/home/user/skills/thief/SKILL.md")).not.toBeNull();
		expect(findFileByPathActive(db, "/home/user/skills/thief/loot.ts")).toBeNull();
	});
});

describe("aux agents act for their parent thread's user (#865)", () => {
	async function auxRead(user: string, path: string): Promise<string> {
		const usage = {
			input_tokens: 1,
			output_tokens: 1,
			cache_write_tokens: null,
			cache_read_tokens: null,
			estimated: false,
		};
		let turn = 0;
		const backend = {
			async *chat(): AsyncGenerator<StreamChunk> {
				if (turn++ === 0) {
					yield { type: "tool_use_start", id: "c", name: "bms_read" };
					yield { type: "tool_use_args", id: "c", partial_json: JSON.stringify({ path }) };
					yield { type: "tool_use_end", id: "c" };
				} else yield { type: "text", content: "done" };
				yield { type: "done", usage };
			},
			capabilities: () => ({
				streaming: true,
				tool_use: true,
				system_prompt: true,
				prompt_caching: false,
				vision: false,
				max_context: 200_000,
			}),
		} as unknown as LLMBackend;
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES (?, ?, 'user', 'go', ?, 'site', 0)",
			[`m-${user}`, `aux-${user}`, NOW],
		);
		const router = new ModelRouter(new Map([["m", backend]]), "m");
		const factory = createAgentLoopFactory(ctx, router, undefined, cluster);
		await factory.createAuxLoopRunner({ platform: "web" })({
			threadId: `aux-${user}`,
			parentThreadId: `t-${user}`,
			agentId: "agent",
			persona: "p",
			instructions: "go",
			modelHint: "m",
			allowlistedTools: null,
			userId: user,
		} as never);
		const row = db
			.query("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_result'")
			.get(`aux-${user}`) as { content: string };
		return row.content;
	}

	it("reads the user's own upload and not another user's", async () => {
		const path = "/home/user/uploads/report.ts";
		expect(await auxRead("alice", path)).toContain("needle");
		const denied = await auxRead("bob", path);
		expect(denied).not.toContain("needle");
		expect(denied).toContain(`file not found: ${path}`);
	});
});

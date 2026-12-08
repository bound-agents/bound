import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, createDatabase, setSkillEnabled } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";
import type { MCPClient } from "../../mcp-client";
import type { ToolContext } from "../../types";
import { createSkillTool } from "../skill";
import { collectThreadPinnedSkills, deleteSkill, importSkillFromFiles } from "../skill-utils";

const SITE = "site-self";
const URI = "skill://github/triage/SKILL.md";
const SKILL_MD = "---\nname: triage\ndescription: Triage issues\n---\n\nDo triage.\n";
const BIN = Buffer.from([0xff, 0x00, 0x81]);

let db: Database;
let readCalls: number;

function seedCatalog(mode: "verified" | "dynamic" = "dynamic"): void {
	db.run(
		"INSERT INTO hosts (site_id, host_name, modified_at, deleted, mcp_capabilities) VALUES (?, 'self', '2026-01-01', 0, ?)",
		[
			SITE,
			JSON.stringify({
				github: { skills: [{ uri: URI, name: "triage", description: "Triage issues", mode }] },
			}),
		],
	);
}

function client(connected = true): MCPClient {
	const entry = {
		uri: URI,
		frontmatter: { name: "triage", description: "Triage issues" },
		resources: [
			{ uri: URI, digest: "sha256:x", size: 1 },
			{ uri: "skill://github/triage/assets/logo.bin", digest: "sha256:y", size: 3 },
		],
	};
	return {
		isConnected: () => connected,
		supportsSkills: () => true,
		getSkill: async () => entry,
		readSkillFile: async (_s: unknown, ref?: string) => {
			readCalls++;
			return ref
				? { uri: ref, bytes: BIN, verified: true }
				: { uri: URI, bytes: Buffer.from(SKILL_MD), text: SKILL_MD, verified: true };
		},
	} as unknown as MCPClient;
}

function ctx(mcpClients?: Map<string, MCPClient>): ToolContext {
	return {
		db,
		siteId: SITE,
		threadId: "thread-1",
		eventBus: { on() {}, off() {}, emit() {}, once() {} } as never,
		logger: { debug() {}, info() {}, warn() {}, error() {} },
		mcpClients,
	};
}

async function run(c: ToolContext, args: Record<string, unknown>): Promise<string> {
	const execute = createSkillTool(c).execute;
	if (!execute) throw new Error("no execute");
	return (await execute(args)) as string;
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	readCalls = 0;
});
afterEach(() => db.close());

describe("skill tool — MCP skills (#514)", () => {
	it("lists MCP catalog skills by qualified name and hides disabled ones", async () => {
		seedCatalog();
		await importSkillFromFiles(
			db,
			SITE,
			[{ path: "SKILL.md", content: "---\nname: local-a\ndescription: Local A\n---\nx" }],
			{},
		);
		const listed = await run(ctx(), { action: "list" });
		expect(listed).toContain("local-a");
		expect(listed).toContain("MCP skills");
		expect(listed).toContain("github/triage");
		expect(listed).toContain("dynamic");

		setSkillEnabled(db, "github/triage", false, SITE);
		setSkillEnabled(db, "local-a", false, SITE);
		expect(await run(ctx(), { action: "list" })).toBe("No skills found.");
	});

	it("reads an un-snapshotted MCP skill on demand", async () => {
		seedCatalog();
		const out = await run(ctx(new Map([["github", client()]])), {
			action: "read",
			name: "github/triage",
		});
		expect(out).toContain("--- Skill: github/triage ---");
		expect(out).toContain("MCP server 'github'");
		expect(out).toContain("(verified)");
		expect(out).toContain("Do triage.");
		expect(await run(ctx(), { action: "read", name: "github/missing" })).toContain("not found");
	});

	it("activates a snapshot under the qualified name, pins it, and records provenance", async () => {
		seedCatalog("verified");
		const c = ctx(new Map([["github", client()]]));
		const out = await run(c, { action: "activate", name: "github/triage" });
		expect(out).toBe("Skill 'github/triage' activated successfully.");

		const row = db
			.query("SELECT name, skill_root, metadata_json FROM skills WHERE id = ?")
			.get(deterministicUUID(BOUND_NAMESPACE, "github/triage")) as {
			name: string;
			skill_root: string;
			metadata_json: string;
		};
		expect(row.name).toBe("github/triage");
		expect(row.skill_root).toBe("/home/user/skills/.mcp/github/triage");
		expect(JSON.parse(row.metadata_json)).toMatchObject({
			name: "triage",
			source: "mcp",
			mcp_server: "github",
			mcp_uri: URI,
			mcp_verified: true,
			mcp_served_by: SITE,
		});
		const bin = db
			.query("SELECT is_binary, size_bytes FROM files WHERE path = ?")
			.get("/home/user/skills/.mcp/github/triage/assets/logo.bin") as {
			is_binary: number;
			size_bytes: number;
		};
		expect(bin).toEqual({ is_binary: 1, size_bytes: 3 });

		// The snapshot is now a regular row: read comes from the store and the
		// per-thread pin works off the tool-call log as for local skills.
		expect(await run(c, { action: "read", name: "github/triage" })).toContain("Activations: 1");
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted) VALUES ('thread-1', 'u', 'web', 'h', '2026-01-01', '2026-01-01', '2026-01-01', 0)",
		);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, host_origin, deleted) VALUES ('m1', 'thread-1', 'tool_call', ?, '2026-01-01', 'h', 0)",
			[
				JSON.stringify([
					{ type: "tool_use", name: "skill", input: { action: "activate", name: "github/triage" } },
				]),
			],
		);
		expect(collectThreadPinnedSkills(db, "thread-1").pinnedNames).toEqual(["github/triage"]);
		setSkillEnabled(db, "github/triage", false, SITE);
		expect(collectThreadPinnedSkills(db, "thread-1").pinnedNames).toEqual([]);

		expect(await run(c, { action: "deactivate", name: "github/triage" })).toContain(
			"deactivated for this thread",
		);
	});

	it("notes dynamic skills as unverified and falls back to the snapshot when offline", async () => {
		seedCatalog("dynamic");
		const online = ctx(
			new Map([
				[
					"github",
					{
						...client(),
						readSkillFile: async () => ({
							uri: URI,
							bytes: Buffer.from(SKILL_MD),
							text: SKILL_MD,
							verified: false,
						}),
					} as unknown as MCPClient,
				],
			]),
		);
		expect(await run(online, { action: "activate", name: "github/triage" })).toContain(
			"dynamic skill: files are unverified",
		);
		// Server gone (not connected, no peer owner): reuse the stored snapshot.
		const offline = await run(ctx(new Map([["github", client(false)]])), {
			action: "activate",
			name: "github/triage",
		});
		expect(offline).toContain("reactivated the stored snapshot");
		// Catalog entry gone entirely: still reactivates from the snapshot.
		db.run("UPDATE hosts SET mcp_capabilities = NULL");
		expect(await run(ctx(), { action: "activate", name: "github/triage" })).toContain(
			"no MCP server currently serves it",
		);
	});

	it("refuses disabled, unknown, unreachable, and malformed MCP activations", async () => {
		seedCatalog();
		setSkillEnabled(db, "github/triage", false, SITE);
		expect(await run(ctx(), { action: "activate", name: "github/triage" })).toContain(
			"disabled by the operator",
		);
		setSkillEnabled(db, "github/triage", true, SITE);
		expect(await run(ctx(), { action: "activate", name: "github/nope" })).toBe(
			"Error: Skill 'github/nope' not found.",
		);
		expect(await run(ctx(), { action: "activate", name: "github/triage" })).toContain(
			"is not connected",
		);
		expect(await run(ctx(), { action: "activate", name: "a/b/c" })).toContain(
			"Invalid MCP skill name",
		);
		for (const bad of ["./triage", "../triage"]) {
			expect(await run(ctx(), { action: "activate", name: bad })).toContain(
				"Invalid MCP skill name",
			);
		}
		expect(await run(ctx(), { action: "deactivate", name: "github/unknown" })).toContain(
			"not found; nothing to deactivate",
		);
		expect(readCalls).toBe(0);
	});

	it("keeps an MCP snapshot separate from a local skill named after its server", async () => {
		seedCatalog("verified");
		const c = ctx(new Map([["github", client()]]));
		expect(await run(c, { action: "activate", name: "github/triage" })).toBe(
			"Skill 'github/triage' activated successfully.",
		);
		const local = await importSkillFromFiles(
			db,
			SITE,
			[{ path: "SKILL.md", content: "---\nname: github\ndescription: Local GitHub\n---\nlocal" }],
			{},
		);
		expect(local.ok).toBe(true);

		const snapshotPaths = (): string[] =>
			(
				db
					.query("SELECT path FROM files WHERE path LIKE ? AND deleted = 0 ORDER BY path")
					.all("/home/user/skills/.mcp/github/triage/%") as Array<{ path: string }>
			).map((r) => r.path);
		const before = snapshotPaths();
		expect(before).toEqual([
			"/home/user/skills/.mcp/github/triage/SKILL.md",
			"/home/user/skills/.mcp/github/triage/assets/logo.bin",
		]);

		// Re-activating the local skill reads only its own files.
		expect(await run(ctx(), { action: "activate", name: "github" })).toBe(
			"Skill 'github' activated successfully.",
		);
		const localFiles = (
			db
				.query("SELECT path FROM files WHERE path LIKE ? AND deleted = 0 ORDER BY path")
				.all("/home/user/skills/github/%") as Array<{ path: string }>
		).map((r) => r.path);
		expect(localFiles).toEqual(["/home/user/skills/github/SKILL.md"]);

		// Deleting the local skill leaves the snapshot row and files intact.
		const del = deleteSkill(db, SITE, "github");
		expect(del).toMatchObject({ ok: true, filesDeleted: 1 });
		expect(snapshotPaths()).toEqual(before);
		expect(await run(c, { action: "read", name: "github/triage" })).toContain("Do triage.");
		expect(await run(c, { action: "activate", name: "github/triage" })).toBe(
			"Skill 'github/triage' activated successfully.",
		);
	});

	it("refuses activating a disabled local skill", async () => {
		setSkillEnabled(db, "local-a", false, SITE);
		expect(await run(ctx(), { action: "activate", name: "local-a" })).toContain(
			"disabled by the operator",
		);
	});
});

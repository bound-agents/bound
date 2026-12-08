import {
	findActiveSkillIdAndRootByName,
	findFileContentByPathActive,
	findSkillByName,
	getDisabledSkillKeys,
	listFilePathContentBinaryByPrefixActive,
	listSkills,
} from "@bound/core";
import type { SkillFileEntry } from "@bound/shared";
import { z } from "zod";
import { createRelayResourceReader } from "../mcp-resource-fs";
import {
	fetchMcpSkill,
	findMcpSkill,
	listMcpSkillCatalog,
	type McpSkillFetchDeps,
	type McpSkillRef,
} from "../mcp-skills";
import type { RegisteredTool, ToolContext } from "../types";
import {
	importSkillFromFiles,
	isValidStoredSkillName,
	MAX_SKILL_NAME_LENGTH,
	mcpSkillRoot,
	QUALIFIED_SKILL_NAME_REGEX,
	SKILL_NAME_REGEX,
} from "./skill-utils.js";
import { defineToolSchema } from "./tool-schema";

const skillSchema = z.object({
	action: z.enum(["activate", "list", "read", "deactivate"]).describe("Skill operation to perform"),
	name: z
		.string()
		.optional()
		.describe(
			"Skill name (for activate, read, deactivate). MCP-served skills are qualified as <server>/<name>.",
		),
	verbose: z.boolean().optional().describe("Show extra columns (for list)"),
});

export function createSkillTool(ctx: ToolContext): RegisteredTool {
	const toolSchema = defineToolSchema(
		"skill",
		"Manage skills: activate, list, read, or deactivate. Lists local skills and skills served by connected MCP servers (named <server>/<name>).",
		skillSchema,
	);

	return {
		kind: "builtin",
		toolDefinition: toolSchema.definition,
		// Per-action idempotency. list/read are pure queries. activate
		// flips a status flag — running it twice with the same skill name
		// leaves the same final state.
		resolveAnnotations: (args: Record<string, unknown>) => {
			switch (args.action) {
				case "list":
				case "read":
					return { idempotent: true, readOnly: true };
				case "activate":
					return { idempotent: true, readOnly: false };
				case "deactivate":
					// No DB mutation — the deactivation is observed from this
					// thread's tool-call log at the next context rebuild. Not
					// readOnly: false would let dedup collapse repeated calls,
					// but it writes nothing, so mark readOnly true / idempotent.
					return { idempotent: true, readOnly: true };
				default:
					return {};
			}
		},
		execute: async (raw: Record<string, unknown>): Promise<string> => {
			const parsed = toolSchema.safeParse(raw);
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			try {
				switch (input.action) {
					case "activate":
						return await handleActivate(ctx, input);
					case "list":
						return handleList(ctx, input);
					case "read":
						return await handleRead(ctx, input);
					case "deactivate":
						return handleDeactivate(ctx, input);
					default:
						return `Error: Invalid action '${input.action}'. Valid actions: activate, list, read, deactivate`;
				}
			} catch (error) {
				return `Error: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	};
}

function isQualifiedName(name: string): boolean {
	return name.includes("/");
}

function fetchDeps(ctx: ToolContext): McpSkillFetchDeps {
	return {
		siteId: ctx.siteId,
		clients: ctx.mcpClients,
		remoteReader: createRelayResourceReader({
			db: ctx.db,
			siteId: ctx.siteId,
			topologyRole: ctx.topologyRole,
		}),
	};
}

/** Files of a stored skill, read from the canonical `files` table (text or base64 binary). */
function storedSkillFiles(ctx: ToolContext, skillRoot: string): SkillFileEntry[] {
	return (
		listFilePathContentBinaryByPrefixActive(ctx.db, `${skillRoot}/%`)
			// LIKE treats `_` as a wildcard, so confirm the literal prefix too.
			.filter((r) => r.path.startsWith(`${skillRoot}/`))
			.filter((r): r is typeof r & { content: string } => r.content !== null)
			.map((r) => ({
				path: r.path.slice(skillRoot.length + 1),
				content: r.content,
				...(r.is_binary === 1 ? { isBinary: true } : {}),
			}))
	);
}

async function handleActivate(
	ctx: ToolContext,
	input: z.infer<typeof skillSchema>,
): Promise<string> {
	if (!input.name) {
		return "Error: 'name' is required for activate action";
	}
	if (getDisabledSkillKeys(ctx.db).has(input.name)) {
		return `Error: Skill '${input.name}' is disabled by the operator.`;
	}
	if (isQualifiedName(input.name)) {
		return activateMcpSkill(ctx, input.name);
	}

	// Early name validation — to maintain consistent error message order with tests
	// (The shared service will re-validate, but tests expect this check first)
	if (!SKILL_NAME_REGEX.test(input.name)) {
		return `Error: Invalid skill name '${input.name}': must match ^[a-z0-9]+(-[a-z0-9]+)*$ (lowercase alphanumeric, hyphens allowed between segments)`;
	}
	if (input.name.length > MAX_SKILL_NAME_LENGTH) {
		return `Error: Skill name '${input.name}' exceeds maximum length of ${MAX_SKILL_NAME_LENGTH} characters`;
	}

	// Two activation modes, distinguished by whether the skill is already in the DB:
	//   - Re-activation of an existing skill: its files are the canonical copy in the
	//     `files` table at the stored `skill_root` (which may use either the
	//     `skills/<name>` or `/home/user/skills/<name>` convention — both exist in the
	//     wild). Read from there, NOT the VFS — re-activation must not depend on the
	//     session's VFS being hydrated with the skill's source files.
	//   - Fresh import of a newly-authored skill: collect from the VFS under the
	//     conventional `/home/user/skills/<name>/` path.
	const existing = findActiveSkillIdAndRootByName(ctx.db, input.name);

	let files: SkillFileEntry[];

	if (existing?.skill_root) {
		files = storedSkillFiles(ctx, existing.skill_root);
	} else {
		if (!ctx.fs) {
			return "Error: Filesystem unavailable: ctx.fs is not set";
		}
		const skillRoot = `/home/user/skills/${input.name}`;

		// Collect all files from VFS under skillRoot
		const allPaths = ctx.fs.getAllPaths().filter((p) => p.startsWith(`${skillRoot}/`));
		files = [];

		for (const filePath of allPaths) {
			let content: string;
			try {
				content = await ctx.fs.readFile(filePath);
			} catch {
				continue; // skip unreadable entries (e.g., directories)
			}
			const relativePath = filePath.slice(skillRoot.length + 1); // strip "skills/name/" prefix
			files.push({ path: relativePath, content });
		}
	}

	// Call shared import service
	const result = await importSkillFromFiles(ctx.db, ctx.siteId, files, {
		threadId: ctx.threadId,
	});

	if (result.ok) {
		return `Skill '${result.name}' activated successfully.`;
	}
	return `Error: ${result.error}`;
}

/**
 * Activate an MCP-served skill: snapshot its (verified or fetched) tree into
 * `skills` / `files` under its source-qualified name, so per-thread pinning
 * and deactivation work exactly as for local skills. A server that is
 * unreachable falls back to the last snapshot, if one exists.
 */
async function activateMcpSkill(ctx: ToolContext, name: string): Promise<string> {
	if (!QUALIFIED_SKILL_NAME_REGEX.test(name)) {
		return `Error: Invalid MCP skill name '${name}': expected <server>/<name>`;
	}
	const ref = findMcpSkill(ctx.db, name, ctx.siteId);
	const snapshot = findActiveSkillIdAndRootByName(ctx.db, name);

	let files: SkillFileEntry[];
	let metadata: Record<string, unknown> | undefined;
	let note = "";
	if (ref) {
		try {
			const fetched = await fetchMcpSkill(fetchDeps(ctx), ref, "all");
			files = fetched.files;
			metadata = mcpMetadata(ref, fetched.verified, fetched.servedBy);
			if (!fetched.verified) note = " (dynamic skill: files are unverified)";
		} catch (error) {
			if (!snapshot?.skill_root) throw error;
			files = storedSkillFiles(ctx, snapshot.skill_root);
			note = ` (MCP server unreachable; reactivated the stored snapshot: ${
				error instanceof Error ? error.message : String(error)
			})`;
		}
	} else if (snapshot?.skill_root) {
		files = storedSkillFiles(ctx, snapshot.skill_root);
		note = " (no MCP server currently serves it; reactivated the stored snapshot)";
	} else {
		return `Error: Skill '${name}' not found.`;
	}

	const result = await importSkillFromFiles(ctx.db, ctx.siteId, files, {
		threadId: ctx.threadId,
		name,
		skillRoot: mcpSkillRoot(name),
		...(metadata ? { metadata } : {}),
	});
	if (result.ok) return `Skill '${result.name}' activated successfully${note}.`;
	return `Error: ${result.error}`;
}

function mcpMetadata(
	ref: McpSkillRef,
	verified: boolean,
	servedBy: string,
): Record<string, unknown> {
	return {
		source: "mcp",
		mcp_server: ref.serverName,
		mcp_uri: ref.skill.uri,
		mcp_name: ref.skill.name,
		mcp_mode: ref.skill.mode,
		mcp_verified: verified,
		mcp_served_by: servedBy,
	};
}

function handleList(ctx: ToolContext, input: z.infer<typeof skillSchema>): string {
	const disabled = getDisabledSkillKeys(ctx.db);
	const allRows = listSkills(ctx.db);
	const localNames = new Set(allRows.map((r) => r.name));
	const rows = allRows
		.filter((r) => !disabled.has(r.name))
		.sort(
			(a, b) =>
				(b.last_activated_at ?? "").localeCompare(a.last_activated_at ?? "") ||
				a.name.localeCompare(b.name),
		);
	const virtual = listMcpSkillCatalog(ctx.db, ctx.siteId).filter(
		(ref) => !localNames.has(ref.key) && !disabled.has(ref.key),
	);

	if (rows.length === 0 && virtual.length === 0) {
		return "No skills found.";
	}

	const lines: string[] = [];

	// Header
	if (input.verbose) {
		lines.push(
			"NAME             ACTIVATIONS LAST USED            DESCRIPTION                     ALLOWED_TOOLS        COMPATIBILITY   CONTENT_HASH",
		);
		lines.push("-".repeat(140));
	} else {
		lines.push("NAME             ACTIVATIONS LAST USED            DESCRIPTION");
		lines.push("-".repeat(80));
	}

	for (const row of rows) {
		const name = row.name.padEnd(16);
		const activations = String(row.activation_count ?? 0).padEnd(11);
		const lastUsed = (row.last_activated_at?.slice(0, 19) ?? "never").padEnd(20);
		const desc = row.description.slice(0, 33).padEnd(33);

		if (input.verbose) {
			const tools = (row.allowed_tools ?? "").slice(0, 20).padEnd(20);
			const compatibility = (row.compatibility ?? "").slice(0, 15).padEnd(15);
			const hash = (row.content_hash ?? "").slice(0, 16).padEnd(16);
			lines.push(`${name} ${activations} ${lastUsed} ${desc} ${tools} ${compatibility} ${hash}`);
		} else {
			lines.push(`${name} ${activations} ${lastUsed} ${desc}`);
		}
	}

	if (virtual.length > 0) {
		lines.push("");
		lines.push("MCP skills (read or activate by qualified name):");
		lines.push("NAME                             MODE     DESCRIPTION");
		lines.push("-".repeat(80));
		for (const ref of virtual) {
			lines.push(
				`${ref.key.padEnd(32)} ${ref.skill.mode.padEnd(8)} ${ref.skill.description.slice(0, 60)}`,
			);
		}
	}

	return lines.join("\n");
}

async function handleRead(ctx: ToolContext, input: z.infer<typeof skillSchema>): Promise<string> {
	if (!input.name) {
		return "Error: 'name' is required for read action";
	}

	// An MCP skill not yet snapshotted is fetched on demand from its server.
	if (isQualifiedName(input.name) && !findSkillByName(ctx.db, input.name)) {
		const ref = findMcpSkill(ctx.db, input.name, ctx.siteId);
		if (!ref) return `Error: Skill '${input.name}' not found.`;
		const fetched = await fetchMcpSkill(fetchDeps(ctx), ref, "manifest");
		const header = [
			`--- Skill: ${ref.key} ---`,
			`Source:      MCP server '${ref.serverName}' (${ref.skill.uri})`,
			`Mode:        ${ref.skill.mode}${fetched.verified ? " (verified)" : " (unverified)"}`,
			"Activations: 0",
			"",
		].join("\n");
		return `${header}${fetched.files[0]?.content ?? ""}`;
	}

	const skill = findSkillByName(ctx.db, input.name);
	if (!skill) {
		return `Error: Skill '${input.name}' not found.`;
	}

	// Construct path from skill_root
	const skillMdPath = skill.skill_root
		? `${skill.skill_root}/SKILL.md`
		: `skills/${input.name}/SKILL.md`;

	// Read SKILL.md content from files table
	const fileRow = findFileContentByPathActive(ctx.db, skillMdPath);

	const skillMdContent = fileRow?.content ?? "(SKILL.md content not found in files table)";

	const header = [
		`--- Skill: ${skill.name} ---`,
		`Activations: ${skill.activation_count ?? 0}`,
		`Last used:   ${skill.last_activated_at?.slice(0, 19) ?? "never"}`,
		`Hash:        ${skill.content_hash ?? "unknown"}`,
		"",
	].join("\n");

	return `${header}${skillMdContent}`;
}

function handleDeactivate(ctx: ToolContext, input: z.infer<typeof skillSchema>): string {
	if (!input.name) {
		return "Error: 'name' is required for deactivate action";
	}
	if (!isValidStoredSkillName(input.name)) {
		return `Error: Invalid skill name '${input.name}': must be lowercase alphanumeric with single hyphens`;
	}

	// Deactivation is a per-thread, context-retention concern. It writes no row:
	// the next context rebuild observes this tool call in the thread's log and
	// drops the skill from the pinned-skill block in the system prompt. The
	// global skill status is untouched. Removing a skill is an operator action
	// (`boundctl skill delete` / `DELETE /api/skills/:id`). Issue #173.
	if (!findSkillByName(ctx.db, input.name)) {
		return `Skill '${input.name}' not found; nothing to deactivate.`;
	}

	return `Skill '${input.name}' deactivated for this thread. Its instructions will no longer be pinned to your system prompt on the next context rebuild. Re-run \`skill\` activate to pin it again.`;
}

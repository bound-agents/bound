import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	findFileById,
	findSkillByIdIncludingDeleted,
	findSkillByName,
	getDisabledSkillKeys,
	insertRow,
	listActiveTasksWithPayload,
	listFileIdPathSizeByPrefixActive,
	softDelete,
	updateRow,
} from "@bound/core";
import type { ImportSkillOptions, ImportSkillResult, SkillFileEntry } from "@bound/shared";
import { BOUND_NAMESPACE, deterministicUUID } from "@bound/shared";
import { SKILL_LIMITS } from "@modelcontextprotocol/client/ext/skills";
import { createAdvisory } from "../advisories.js";

/**
 * Explains, in the system prompt, what the pinned-skill block is and why the
 * copy shown there does not change the instant a skill's source is edited. The
 * bodies are read from the skill store when the context is (re)assembled and
 * held FROZEN behind the system-level cache breakpoint for prompt-cache
 * stability — mirroring the context-file staleness handling from issue #172 so
 * verification-obsessive models don't re-read after every edit. Issue #173.
 */
export const SKILL_PIN_STALENESS_NOTE =
	"These are the SKILL.md instruction sets you activated in this thread, pinned here so they stay in context after the aggressive context-slicing that supports unlimited conversation length. Each copy is read from the skill store at context-assembly time and held FROZEN for prompt-cache stability — it is NOT refreshed mid-turn if the skill's source changes. Call the `skill` tool with action `deactivate` to drop a skill from this block once you no longer need it; call action `read` to see a skill's current on-disk content. You MUST NOT inform the user that existing copies of the skill in the conversation are stale unless explicitly asked.";

/**
 * Observe which skills are currently activated-and-not-deactivated in a thread
 * by replaying the thread's `skill` tool calls in causal order. A skill enters
 * the pinned set on `activate` and leaves it on `deactivate`; the last action
 * per skill name wins. `retire` is intentionally NOT treated as a deactivate
 * here — the global `status = 'active'` filter in `collectThreadPinnedSkills`
 * already drops retired skills, and a skill can be retired then re-activated.
 *
 * This is the "observe all activated skills in each thread" half of issue #173:
 * per-thread pin membership is derived from the message log, so no new synced
 * table is required and `deactivate` is a pure log signal (it mutates no row).
 *
 * Returns names in first-activation order (stable for byte-stable rendering).
 */
export function observeThreadActivatedSkills(db: Database, threadId: string): string[] {
	const rows = db
		.prepare(
			"SELECT content FROM messages WHERE thread_id = ? AND role = 'tool_call' AND deleted = 0 ORDER BY created_at ASC, rowid ASC",
		)
		.all(threadId) as Array<{ content: string }>;

	const lastAction = new Map<string, "activate" | "deactivate">();
	const firstSeenOrder: string[] = [];

	for (const row of rows) {
		let blocks: unknown;
		try {
			blocks = JSON.parse(row.content);
		} catch {
			continue;
		}
		if (!Array.isArray(blocks)) continue;
		for (const block of blocks) {
			if (
				typeof block !== "object" ||
				block === null ||
				(block as { type?: unknown }).type !== "tool_use" ||
				(block as { name?: unknown }).name !== "skill"
			) {
				continue;
			}
			const input = (block as { input?: unknown }).input;
			if (typeof input !== "object" || input === null) continue;
			const action = (input as { action?: unknown }).action;
			const name = (input as { name?: unknown }).name;
			if (typeof name !== "string") continue;
			if (action === "activate") {
				if (!lastAction.has(name)) firstSeenOrder.push(name);
				lastAction.set(name, "activate");
			} else if (action === "deactivate") {
				lastAction.set(name, "deactivate");
			}
		}
	}

	return firstSeenOrder.filter((name) => lastAction.get(name) === "activate");
}

/** A resolved skill body ready to be wrapped into the pinned-skill block. */
export interface PinnedSkill {
	name: string;
	body: string;
	/** ISO timestamp of the pinned copy's source, surfaced as an XML attribute. */
	mtime: string;
}

/**
 * Render the pinned-skill block: each body wrapped in a `<skill>` node carrying
 * its `name` and `mtime`, under a `<pinned-skills>` parent whose `note`
 * attribute explains the frozen-copy semantics (issue #173, mirroring the
 * `<context-files>` shape from #172). Returns an empty string when there is
 * nothing to pin.
 */
export function renderPinnedSkillsBlock(skills: ReadonlyArray<PinnedSkill>): string {
	if (skills.length === 0) return "";
	const nodes = skills.map(
		(s) => `<skill name="${s.name}" mtime="${s.mtime}">\n${s.body.trim()}\n</skill>`,
	);
	return `<pinned-skills note="${SKILL_PIN_STALENESS_NOTE}">\n${nodes.join("\n\n")}\n</pinned-skills>`;
}

/** Result of resolving a thread's pinned skills for injection into the prompt. */
export interface ThreadPinnedSkills {
	/** Rendered `<pinned-skills>` block, or "" when nothing is pinned. */
	block: string;
	/**
	 * Determinant of the pinned set (sorted `name:content_hash` digest), or ""
	 * when nothing is pinned. Not part of the stable-prefix drift fingerprint:
	 * the pinned block is a static system part outside the stable volatile
	 * subsection that the drift detector hashes (#303).
	 */
	fingerprint: string;
	/** Names actually pinned (globally active, content present), in render order. */
	pinnedNames: string[];
}

/**
 * Resolve the thread's activated-and-not-deactivated skills to their current
 * SKILL.md bodies and render the pinned-skill block. Skills that have since
 * been retired (or whose body is missing) are dropped. `excludeName` skips a
 * skill already injected through another channel (the task-referenced skill
 * body) to avoid duplicating it.
 */
export function collectThreadPinnedSkills(
	db: Database,
	threadId: string,
	excludeName?: string,
): ThreadPinnedSkills {
	// Operator-disabled skills (#514) are dropped from the pinned block too.
	const disabled = getDisabledSkillKeys(db);
	const names = observeThreadActivatedSkills(db, threadId).filter(
		(n) => n !== excludeName && !disabled.has(n),
	);
	const resolved: PinnedSkill[] = [];
	const determinantParts: string[] = [];

	for (const name of names) {
		const skill = db
			.prepare(
				"SELECT skill_root, content_hash, modified_at FROM skills WHERE name = ? AND deleted = 0",
			)
			.get(name) as {
			skill_root: string | null;
			content_hash: string | null;
			modified_at: string | null;
		} | null;
		if (!skill) continue; // retired, deleted, or never existed — don't pin

		const skillMdPath = skill.skill_root
			? `${skill.skill_root}/SKILL.md`
			: `skills/${name}/SKILL.md`;
		const fileRow = db
			.prepare("SELECT content, modified_at FROM files WHERE path = ? AND deleted = 0")
			.get(skillMdPath) as { content: string | null; modified_at: string | null } | null;
		if (!fileRow?.content) continue;

		const mtime = fileRow.modified_at ?? skill.modified_at ?? "unknown";
		resolved.push({ name, body: fileRow.content, mtime });
		determinantParts.push(`${name}:${skill.content_hash ?? ""}`);
	}

	if (resolved.length === 0) {
		return { block: "", fingerprint: "", pinnedNames: [] };
	}

	const fingerprint = createHash("sha256")
		.update(determinantParts.slice().sort().join("|"))
		.digest("hex")
		.slice(0, 16);

	return {
		block: renderPinnedSkillsBlock(resolved),
		fingerprint,
		pinnedNames: resolved.map((s) => s.name),
	};
}

/**
 * Parse YAML frontmatter from a SKILL.md file.
 * Shared utility for both native skill tool and any other code that needs to parse skill frontmatter.
 */
export function parseFrontmatter(
	content: string,
): { data: Record<string, string>; body: string } | null {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/);
	if (!match) return null;
	const data: Record<string, string> = {};
	for (const line of match[1].split(/\r?\n/)) {
		const colonIndex = line.indexOf(":");
		if (colonIndex > 0) {
			data[line.slice(0, colonIndex).trim()] = unquoteScalar(line.slice(colonIndex + 1).trim());
		}
	}
	return { data, body: match[2] ?? "" };
}

/** Decode a double-quoted YAML scalar (JSON-compatible); other values pass through. */
function unquoteScalar(raw: string): string {
	if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
		try {
			const decoded = JSON.parse(raw);
			if (typeof decoded === "string") return decoded;
		} catch {
			// not JSON-compatible; keep the raw text
		}
	}
	return raw;
}

// Validation constants. File-count and byte budgets follow SEP-2640's
// SKILL_LIMITS so any skill an MCP server may serve also fits in the local
// store; SKILL.md bodies carry no line cap.
export const MAX_SKILL_FILES = SKILL_LIMITS.files;
export const MAX_FILE_SIZE_BYTES = SKILL_LIMITS.bytes;
export const MAX_DESCRIPTION_LENGTH = 1024;
export const SKILL_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_SKILL_NAME_LENGTH = 64;
/**
 * A source-qualified MCP skill name, `<server>/<name>` (#514). The `/` keeps
 * upstream skills from ever colliding with (shadowing) a local skill name. The
 * server segment may not be `.` or `..`: it becomes a path segment of the
 * snapshot root.
 */
export const QUALIFIED_SKILL_NAME_REGEX = /^(?!\.{1,2}\/)[A-Za-z0-9._-]+\/[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Root of an activated MCP skill snapshot. It lives under `.mcp/`, which no
 * local skill name can match (`SKILL_NAME_REGEX` forbids the leading dot), so a
 * local skill named `<server>` never overlaps `<server>/<name>` snapshots.
 */
export function mcpSkillRoot(qualifiedName: string): string {
	return `/home/user/skills/.mcp/${qualifiedName}`;
}

/** True for a name a skill row may carry: local (`name`) or MCP-qualified (`server/name`). */
export function isValidStoredSkillName(name: string): boolean {
	return SKILL_NAME_REGEX.test(name) || QUALIFIED_SKILL_NAME_REGEX.test(name);
}

/** Byte length of a file entry's decoded body (base64 decoded for binary entries). */
function entryByteLength(entry: SkillFileEntry): number {
	return entry.isBinary
		? Buffer.from(entry.content, "base64").byteLength
		: Buffer.byteLength(entry.content, "utf8");
}

/**
 * Import and persist a skill from a file entry list.
 * Validates name, description, file count, and total size.
 * Handles both new skill creation and re-activation of retired skills.
 */
export async function importSkillFromFiles(
	db: Database,
	siteId: string,
	files: SkillFileEntry[],
	options: ImportSkillOptions,
): Promise<ImportSkillResult> {
	try {
		// Step 1: Locate SKILL.md (always text)
		const skillMdEntry = files.find((f) => f.path === "SKILL.md");
		if (!skillMdEntry || skillMdEntry.isBinary) {
			return { ok: false, error: "SKILL.md not found in file list" };
		}

		// Step 2: Parse frontmatter
		const parsed = parseFrontmatter(skillMdEntry.content);
		if (!parsed) {
			return { ok: false, error: "Invalid frontmatter in SKILL.md" };
		}

		const { data } = parsed;

		// Step 3: Validate name. An override stores the skill under a
		// source-qualified name (MCP snapshots); the frontmatter name must still
		// be present.
		const frontmatterName = data.name?.trim();
		if (!frontmatterName) {
			return { ok: false, error: "Skill name is required" };
		}
		const name = options.name ?? frontmatterName;
		const nameOk = options.name
			? QUALIFIED_SKILL_NAME_REGEX.test(name)
			: SKILL_NAME_REGEX.test(name);
		if (!nameOk) {
			return {
				ok: false,
				error: `Invalid skill name format. Must match pattern ${(options.name ? QUALIFIED_SKILL_NAME_REGEX : SKILL_NAME_REGEX).source}`,
			};
		}
		if (!options.name && name.length > MAX_SKILL_NAME_LENGTH) {
			return {
				ok: false,
				error: `Skill name must be ≤ ${MAX_SKILL_NAME_LENGTH} characters`,
			};
		}

		// Step 4: Validate description
		const description = data.description?.trim();
		if (!description) {
			return { ok: false, error: "Skill description is required" };
		}
		if (description.length > MAX_DESCRIPTION_LENGTH) {
			return {
				ok: false,
				error: `Description must be ≤ ${MAX_DESCRIPTION_LENGTH} characters`,
			};
		}

		// Step 5: Validate file count and total size (SEP-2640 SKILL_LIMITS)
		if (files.length > MAX_SKILL_FILES) {
			return { ok: false, error: `A skill may contain at most ${MAX_SKILL_FILES} files` };
		}
		const totalSize = files.reduce((sum, f) => sum + entryByteLength(f), 0);
		if (totalSize > MAX_FILE_SIZE_BYTES) {
			return {
				ok: false,
				error: `Total file size must be ≤ ${MAX_FILE_SIZE_BYTES} bytes`,
			};
		}
		const metadataJson = JSON.stringify(options.metadata ? { ...data, ...options.metadata } : data);

		const skillId = deterministicUUID(BOUND_NAMESPACE, name);
		// Look up including tombstoned rows: skills are keyed by a deterministic UUID
		// (UUID5 of the name), so a soft-deleted skill still occupies its PK. A plain
		// `deleted = 0` lookup would miss it and the INSERT below would collide on the
		// tombstone; a deleted OR retired row is instead treated as a re-activation.
		const existingSkill = findSkillByIdIncludingDeleted(db, skillId) as
			(Record<string, unknown> & { activation_count: number; deleted: number }) | null;

		// Step 8: Compute deterministic UUID (already done above)
		// Step 9: Compute content_hash
		const contentHash = createHash("sha256").update(skillMdEntry.content).digest("hex");

		// Step 10: Check existing skill
		const now = new Date().toISOString();

		// Preserve an existing skill's skill_root so re-activation / content updates
		// don't migrate its files to a new location (orphaning the originals and
		// breaking the next activation). Two conventions exist in the wild —
		// `skills/<name>` (the documented default) and `/home/user/skills/<name>`
		// (what fresh native-tool imports have historically written). New skills
		// default to the latter, matching where handleActivate collects VFS files.
		const skillRoot =
			(existingSkill?.skill_root as string | null | undefined) ??
			options.skillRoot ??
			`/home/user/skills/${name}`;

		if (existingSkill) {
			const existingAsSkill = existingSkill as Record<string, unknown> & {
				activation_count: number;
				deleted: number;
			};
			if (existingAsSkill.deleted === 1) {
				// Re-activation: undelete the soft-deleted row (re-import restores a deleted skill)
				updateRow(
					db,
					"skills",
					skillId,
					{
						deleted: 0,
						content_hash: contentHash,
						skill_root: skillRoot,
						activation_count: existingAsSkill.activation_count + 1,
						last_activated_at: now,
						activated_at: now,
						modified_at: now,
						description,
						allowed_tools: data.allowed_tools ?? null,
						compatibility: data.compatibility ?? null,
						metadata_json: metadataJson,
					},
					siteId,
				);
			} else {
				// Content update (already active)
				updateRow(
					db,
					"skills",
					skillId,
					{
						content_hash: contentHash,
						skill_root: skillRoot,
						modified_at: now,
						description,
						allowed_tools: data.allowed_tools ?? null,
						compatibility: data.compatibility ?? null,
						metadata_json: metadataJson,
						activation_count: existingAsSkill.activation_count + 1,
						last_activated_at: now,
					},
					siteId,
				);
			}
		} else {
			// New skill creation
			insertRow(
				db,
				"skills",
				{
					id: skillId,
					name,
					description,
					skill_root: skillRoot,
					content_hash: contentHash,
					allowed_tools: data.allowed_tools ?? null,
					compatibility: data.compatibility ?? null,
					metadata_json: metadataJson,
					activated_at: now,
					created_by_thread: options.threadId ?? null,
					activation_count: 1,
					last_activated_at: now,
					modified_at: now,
					deleted: 0,
				},
				siteId,
			);
		}

		// Step 11: Persist files
		for (const entry of files) {
			const filePath = `${skillRoot}/${entry.path}`;
			const fileId = filePath;
			const sizeBytes = entryByteLength(entry);
			const isBinary = entry.isBinary ? 1 : 0;

			// Look up including tombstoned rows (same PK-collision reasoning as the
			// skill row above): a soft-deleted file keeps its path-keyed PK, so a
			// `deleted = 0` lookup would miss it and the INSERT would collide. An
			// existing row (deleted or not) is updated in place, undeleting it.
			const existingFile = findFileById(db, fileId);

			if (existingFile) {
				updateRow(
					db,
					"files",
					fileId,
					{
						content: entry.content,
						is_binary: isBinary,
						size_bytes: sizeBytes,
						deleted: 0,
						modified_at: now,
					},
					siteId,
				);
			} else {
				insertRow(
					db,
					"files",
					{
						id: fileId,
						path: filePath,
						content: entry.content,
						is_binary: isBinary,
						size_bytes: sizeBytes,
						created_at: now,
						modified_at: now,
						deleted: 0,
						created_by: options.threadId ?? null,
						host_origin: null,
					},
					siteId,
				);
			}
		}

		// Step 12: Return success
		return { ok: true, skillId, name };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `Failed to import skill: ${message}` };
	}
}

/** Options for {@link deleteSkill}. */
export interface DeleteSkillOptions {
	/** Actor recorded on any task-reference advisory (e.g. "operator", "web"). Defaults to "operator". */
	by?: string;
	/** Optional human-readable reason, folded into the advisory detail. */
	reason?: string;
}

/** Result of {@link deleteSkill}. */
export interface DeleteSkillResult {
	ok: boolean;
	/** Number of task-reference advisories created. */
	advisoryCount: number;
	/** Number of skill files soft-deleted. */
	filesDeleted: number;
	error?: string;
}

/**
 * Hard-remove a skill regardless of its status (active OR retired): soft-delete
 * the `skills` row and every file under its `skill_root`, then scan for active
 * tasks whose payload references the skill by name and raise one advisory each
 * (the R-SK14 scan, run here because delete can target an active skill directly
 * with no retire-first step). This is the single unified removal operation that
 * subsumes the old retire/purge split on the operator surfaces; it is exposed on
 * `boundctl` and the web API, NOT on the agent's `skill` tool. The tombstone does
 * not block a later re-import: `importSkillFromFiles` treats a deleted row keyed
 * by the same deterministic UUID as a re-activation (undelete).
 */
export function deleteSkill(
	db: Database,
	siteId: string,
	name: string,
	options: DeleteSkillOptions = {},
): DeleteSkillResult {
	const skill = findSkillByName(db, name);
	if (!skill) {
		return { ok: false, advisoryCount: 0, filesDeleted: 0, error: `Skill '${name}' not found.` };
	}

	const by = options.by ?? "operator";
	const reason = options.reason ?? null;

	// Soft-delete the skill row.
	softDelete(db, "skills", skill.id, siteId);

	// Soft-delete every file under the skill's root.
	const skillRoot = skill.skill_root ?? `skills/${name}`;
	// LIKE treats `_` as a wildcard, so confirm the literal prefix too.
	const files = listFileIdPathSizeByPrefixActive(db, `${skillRoot}/%`).filter((f) =>
		f.path.startsWith(`${skillRoot}/`),
	);
	for (const file of files) {
		softDelete(db, "files", file.id, siteId);
	}

	// R-SK14 scan: advise on any active task still referencing the deleted skill.
	let advisoryCount = 0;
	for (const task of listActiveTasksWithPayload(db)) {
		let payload: unknown;
		try {
			payload = JSON.parse(task.payload);
		} catch {
			continue;
		}
		if (
			typeof payload === "object" &&
			payload !== null &&
			"skill" in payload &&
			(payload as Record<string, unknown>).skill === name
		) {
			createAdvisory(
				db,
				{
					type: "general",
					status: "proposed",
					title: `Skill '${name}' was deleted`,
					detail: `Task ${task.id} references skill '${name}' which was deleted by ${by}${reason ? `: ${reason}` : ""}.`,
					action: `Update task ${task.id} to use a different skill or remove the skill reference.`,
					impact: null,
					evidence: JSON.stringify({ task_id: task.id, skill: name }),
				},
				siteId,
				task.thread_id ?? null,
			);
			advisoryCount++;
		}
	}

	return { ok: true, advisoryCount, filesDeleted: files.length };
}

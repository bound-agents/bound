import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	deleteSkill,
	importSkillFromFiles,
	isBuiltinSkillId,
	listMcpSkillCatalog,
	MAX_FILE_SIZE_BYTES,
	MAX_SKILL_FILES,
	parseFrontmatter,
} from "@bound/agent";
import {
	findFileContentByPathActive,
	findFileIdContentByPathActive,
	findSkillById,
	findSkillByIdIncludingDeleted,
	getDisabledSkillKeys,
	getHostMetaSiteId,
	listFileIdPathSizeByPrefixActive,
	listSkills,
	setSkillEnabled,
	updateRow,
} from "@bound/core";
import type { Skill, SkillFileEntry } from "@bound/shared";
import { unzipSync } from "fflate";
import { Hono } from "hono";

const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

/**
 * Serialize a frontmatter scalar as a double-quoted YAML string. JSON string
 * syntax is a subset of YAML double-quoted scalars, so newlines, colons, and
 * quotes stay inside the value and cannot open a new key.
 */
function yamlScalar(value: string): string {
	return JSON.stringify(value);
}

function buildSkillFrontmatter(fields: {
	name?: string;
	description?: string;
	allowed_tools?: string;
	compatibility?: string;
}): string {
	let frontmatter = "---\n";
	if (fields.name) frontmatter += `name: ${yamlScalar(fields.name)}\n`;
	if (fields.description) frontmatter += `description: ${yamlScalar(fields.description)}\n`;
	if (fields.allowed_tools) frontmatter += `allowed_tools: ${yamlScalar(fields.allowed_tools)}\n`;
	if (fields.compatibility) frontmatter += `compatibility: ${yamlScalar(fields.compatibility)}\n`;
	return `${frontmatter}---\n`;
}

function descriptionTooLong(description: unknown): boolean {
	return typeof description === "string" && description.length > MAX_SKILL_DESCRIPTION_LENGTH;
}

/** Decode a zip entry as UTF-8 text, or base64 when it is not valid UTF-8 (binary asset). */
function toSkillFileEntry(path: string, data: Uint8Array): SkillFileEntry {
	try {
		return { path, content: new TextDecoder("utf-8", { fatal: true }).decode(data) };
	} catch {
		return { path, content: Buffer.from(data).toString("base64"), isBinary: true };
	}
}

const DESCRIPTION_TOO_LONG_ERROR = `description must be at most ${MAX_SKILL_DESCRIPTION_LENGTH} characters`;

export function createSkillsRoutes(db: Database) {
	function getSiteId(): string {
		return getHostMetaSiteId(db);
	}
	const app = new Hono()

		// GET / - List all skills
		.get("/", (c) => {
			try {
				const disabled = getDisabledSkillKeys(db);
				const skills = listSkills(db).map((skill) => ({
					...skill,
					is_builtin: isBuiltinSkillId(skill.id),
					disabled: disabled.has(skill.name),
				}));
				return c.json(skills);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to list skills",
						details: message,
					},
					500,
				);
			}
		})

		// GET /mcp - Skills served by connected MCP servers (SEP-2640), cluster-wide
		.get("/mcp", (c) => {
			try {
				const disabled = getDisabledSkillKeys(db);
				const localNames = new Set(listSkills(db).map((s) => s.name));
				const skills = listMcpSkillCatalog(db, getSiteId()).map((ref) => ({
					key: ref.key,
					server: ref.serverName,
					name: ref.skill.name,
					description: ref.skill.description,
					uri: ref.skill.uri,
					mode: ref.skill.mode,
					hosts: ref.ownerSiteIds,
					activated: localNames.has(ref.key),
					disabled: disabled.has(ref.key),
				}));
				return c.json(skills);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to list MCP skills", details: message }, 500);
			}
		})

		// PUT /enabled - Toggle one skill key (local name or <server>/<name>) in the agent's index
		.put("/enabled", async (c) => {
			let body: { key?: unknown; enabled?: unknown };
			try {
				body = (await c.req.json()) as { key?: unknown; enabled?: unknown };
			} catch {
				return c.json({ error: "Body must be JSON" }, 400);
			}
			if (typeof body.key !== "string" || body.key.length === 0) {
				return c.json({ error: "key must be a non-empty string" }, 400);
			}
			if (typeof body.enabled !== "boolean") {
				return c.json({ error: "enabled must be a boolean" }, 400);
			}
			try {
				const disabled = setSkillEnabled(db, body.key, body.enabled, getSiteId());
				return c.json({ key: body.key, enabled: body.enabled, disabled_skills: disabled });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to toggle skill", details: message }, 500);
			}
		})

		// GET /:id - Get skill detail + content + file list
		.get("/:id", (c) => {
			try {
				const { id } = c.req.param();

				// Query skill row
				const skill = findSkillById(db, id);

				if (!skill) {
					return c.json({ error: "Skill not found" }, 404);
				}

				// Use skill_root when set (e.g. seeded skills store files at an absolute VFS path
				// like /home/user/skills/<name>); fall back to canonical relative path that
				// importSkillFromFiles uses. Matches the pattern in context-assembly.ts.
				const skillRoot = skill.skill_root ?? `skills/${skill.name}`;

				// Query files for this skill
				const pattern = `${skillRoot}/%`;
				const files = listFileIdPathSizeByPrefixActive(db, pattern);

				// Find SKILL.md content
				const skillMdPath = `${skillRoot}/SKILL.md`;
				const skillMdRow = findFileContentByPathActive(db, skillMdPath);

				const skillMdContent = skillMdRow?.content ?? "";

				// Build relative paths
				const relativeFiles = files.map((f) => {
					const relativePath = f.path.replace(`${skillRoot}/`, "");
					return {
						path: relativePath,
						size: f.size_bytes,
					};
				});

				return c.json({
					skill: { ...skill, is_builtin: isBuiltinSkillId(skill.id) },
					content: skillMdContent,
					files: relativeFiles,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to get skill",
						details: message,
					},
					500,
				);
			}
		})

		// POST / - Create skill from JSON body or multipart upload
		.post("/", async (c) => {
			try {
				const siteId = getSiteId();
				const contentType = c.req.header("Content-Type") ?? "";

				let files: SkillFileEntry[] = [];

				// Handle JSON body
				if (contentType.includes("application/json")) {
					const body = (await c.req.json()) as {
						name?: string;
						description?: string;
						body?: string;
						allowed_tools?: string;
						compatibility?: string;
					};

					if (descriptionTooLong(body.description)) {
						return c.json({ error: DESCRIPTION_TOO_LONG_ERROR }, 400);
					}

					// Assemble SKILL.md with YAML frontmatter (scalars quoted)
					const skillContent = buildSkillFrontmatter(body) + (body.body ?? "");
					files = [{ path: "SKILL.md", content: skillContent }];
				} else if (contentType.includes("multipart/form-data")) {
					const formData = await c.req.formData();
					const file = formData.get("skillfile");

					if (!file || !(file instanceof File)) {
						return c.json({ error: "No file uploaded" }, 400);
					}

					// Determine file type and process
					if (file.name.endsWith(".md")) {
						// Single .md file
						const content = await file.text();
						files = [{ path: "SKILL.md", content }];
					} else if (file.name.endsWith(".zip")) {
						// Zip file
						try {
							const zipData = new Uint8Array(await file.arrayBuffer());
							const extracted = unzipSync(zipData);

							// Security: validate paths
							for (const path of Object.keys(extracted)) {
								if (
									path.includes("../") ||
									path.startsWith("/") ||
									path.includes("\0") ||
									path.includes("\\")
								) {
									return c.json(
										{
											error: "Invalid zip: path traversal detected",
											details: path,
										},
										400,
									);
								}
							}

							// Validate SKILL.md exists
							if (!extracted["SKILL.md"]) {
								return c.json(
									{
										error: "Zip must contain SKILL.md at root",
									},
									400,
								);
							}

							// Size validation (SEP-2640 SKILL_LIMITS); directory entries are skipped
							const entries = Object.entries(extracted).filter(([path]) => !path.endsWith("/"));
							if (entries.length > MAX_SKILL_FILES) {
								return c.json({ error: `Zip contains more than ${MAX_SKILL_FILES} files` }, 400);
							}
							let totalSize = 0;
							for (const [, data] of entries) {
								totalSize += data.length;
							}
							if (totalSize > MAX_FILE_SIZE_BYTES) {
								return c.json(
									{
										error: `Zip contents exceed ${MAX_FILE_SIZE_BYTES / (1024 * 1024)} MiB limit`,
									},
									400,
								);
							}

							// Convert to SkillFileEntry[]; non-UTF-8 entries are binary assets
							files = entries.map(([path, data]) => toSkillFileEntry(path, data));
						} catch (error) {
							const message = error instanceof Error ? error.message : "Unknown error";
							return c.json(
								{
									error: "Failed to extract zip",
									details: message,
								},
								400,
							);
						}
					} else {
						return c.json({ error: "File must be .md or .zip" }, 400);
					}
				} else {
					return c.json({ error: "Invalid Content-Type" }, 400);
				}

				const result = await importSkillFromFiles(db, siteId, files, {});

				if (!result.ok) {
					return c.json({ error: result.error }, 400);
				}

				// Query the created skill
				const skill = findSkillByIdIncludingDeleted(db, result.skillId) as Skill;

				return c.json({ skill }, 201);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to create skill",
						details: message,
					},
					500,
				);
			}
		})

		// PATCH /:id - Update skill content (name is read-only)
		.patch("/:id", async (c) => {
			try {
				const { id } = c.req.param();
				const siteId = getSiteId();

				const skill = findSkillById(db, id);

				if (!skill) {
					return c.json({ error: "Skill not found" }, 404);
				}

				const body = (await c.req.json()) as {
					description?: string;
					body?: string;
					allowed_tools?: string;
					compatibility?: string;
				};

				if (descriptionTooLong(body.description)) {
					return c.json({ error: DESCRIPTION_TOO_LONG_ERROR }, 400);
				}

				// Load existing SKILL.md to extract current body if not provided
				const skillRoot = skill.skill_root ?? `skills/${skill.name}`;
				const skillMdPath = `${skillRoot}/SKILL.md`;
				// files PK is `id`, not `path`: resolve the row id so the update
				// lands on rows whose id differs from their path (seeded skills).
				const skillMdRow = findFileIdContentByPathActive(db, skillMdPath);

				const parsed = skillMdRow ? parseFrontmatter(skillMdRow.content ?? "") : null;
				const currentBody = parsed?.body ?? "";

				// Merge new values over existing
				const newDescription = body.description ?? skill.description;
				const newAllowedTools =
					body.allowed_tools !== undefined ? body.allowed_tools : (skill.allowed_tools ?? "");
				const newCompatibility =
					body.compatibility !== undefined ? body.compatibility : (skill.compatibility ?? "");
				const newBody = body.body !== undefined ? body.body : currentBody;

				// Reconstruct SKILL.md
				const newContent =
					buildSkillFrontmatter({
						name: skill.name,
						description: newDescription,
						allowed_tools: newAllowedTools,
						compatibility: newCompatibility,
					}) + newBody;

				const contentHash = createHash("sha256").update(newContent).digest("hex");
				const now = new Date().toISOString();

				// Update SKILL.md file if it exists
				if (skillMdRow) {
					updateRow(
						db,
						"files",
						skillMdRow.id,
						{
							content: newContent,
							size_bytes: Buffer.byteLength(newContent, "utf8"),
							modified_at: now,
						},
						siteId,
					);
				}

				updateRow(
					db,
					"skills",
					id,
					{
						description: newDescription,
						allowed_tools: newAllowedTools || null,
						compatibility: newCompatibility || null,
						content_hash: contentHash,
						modified_at: now,
					},
					siteId,
				);

				const updated = findSkillByIdIncludingDeleted(db, id) as Skill;
				return c.json({ skill: updated }, 200);
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json({ error: "Failed to update skill", details: message }, 500);
			}
		})

		// DELETE /:id - Delete a skill (any status): soft-delete row + files, R-SK14 advisory scan
		.delete("/:id", (c) => {
			try {
				const { id } = c.req.param();
				const siteId = getSiteId();

				const skill = findSkillById(db, id);

				if (!skill) {
					return c.json({ error: "Skill not found" }, 404);
				}

				// Unified removal (any status): soft-deletes the row + its files and files
				// task-reference advisories. Shared with boundctl and the agent core.
				deleteSkill(db, siteId, skill.name, { by: "web" });

				return new Response(null, { status: 204 });
			} catch (error) {
				const message = error instanceof Error ? error.message : "Unknown error";
				return c.json(
					{
						error: "Failed to delete skill",
						details: message,
					},
					500,
				);
			}
		});

	return app;
}

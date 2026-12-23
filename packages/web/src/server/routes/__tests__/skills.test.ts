import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import { zipSync } from "fflate";
import { createSkillsRoutes } from "../skills";

// createSkillsRoutes is the REST surface for skills: list, detail, create
// (JSON body / multipart .md / multipart .zip with traversal + size + SKILL.md
// validation), PATCH merge, and DELETE. These tests drive each handler branch
// end to end against a real in-memory DB.

const SITE = "test-site";

function skillMd(name: string, description: string, body = "Steps here."): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

function seedSkill(db: Database, id: string, name: string): void {
	const now = "2026-07-04T00:00:00.000Z";
	const root = `skills/${name}`;
	insertRow(
		db,
		"skills",
		{
			id,
			name,
			description: "seeded",
			skill_root: root,
			content_hash: "hash0",
			allowed_tools: null,
			compatibility: null,
			metadata_json: null,
			activated_at: null,
			created_by_thread: null,
			activation_count: 0,
			last_activated_at: null,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
	insertRow(
		db,
		"files",
		{
			id: `${root}/SKILL.md`,
			path: `${root}/SKILL.md`,
			content: skillMd(name, "seeded", "Body."),
			is_binary: 0,
			size_bytes: 40,
			created_at: now,
			modified_at: now,
			created_by: SITE,
			host_origin: SITE,
			deleted: 0,
		},
		SITE,
	);
}

function jsonCreate(app: ReturnType<typeof createSkillsRoutes>, body: unknown) {
	return app.request("/", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function multipart(app: ReturnType<typeof createSkillsRoutes>, file: File) {
	const form = new FormData();
	form.set("skillfile", file);
	return app.request("/", { method: "POST", body: form });
}

describe("skills routes", () => {
	let db: Database;
	let app: ReturnType<typeof createSkillsRoutes>;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		db.prepare("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", SITE);
		app = createSkillsRoutes(db);
	});

	afterEach(() => {
		db.close();
	});

	describe("GET /", () => {
		it("lists skills with is_builtin flags", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/");
			expect(res.status).toBe(200);
			const body = (await res.json()) as { name: string; is_builtin: boolean }[];
			expect(body).toHaveLength(1);
			expect(body[0].name).toBe("alpha");
			expect(body[0].is_builtin).toBe(false);
		});

		it("returns 500 when the list query throws", async () => {
			db.close();
			const res = await app.request("/");
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to list skills");
		});
	});

	describe("MCP skills and toggles (#514)", () => {
		function seedHostSkills(): void {
			db.run(
				"INSERT INTO hosts (site_id, host_name, modified_at, deleted, work_spool_capable, credentials_capable, mcp_capabilities) VALUES (?, ?, ?, 0, 1, 0, ?)",
				[
					SITE,
					"local",
					"2026-01-01T00:00:00.000Z",
					JSON.stringify({
						github: {
							skills: [
								{
									uri: "skill://github/triage/SKILL.md",
									name: "triage",
									description: "Triage issues",
									mode: "dynamic",
								},
							],
						},
					}),
				],
			);
		}

		it("lists catalog skills with qualified keys and disabled flags", async () => {
			seedHostSkills();
			await app.request("/enabled", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "github/triage", enabled: false }),
			});
			const res = await app.request("/mcp");
			expect(res.status).toBe(200);
			const body = (await res.json()) as Array<Record<string, unknown>>;
			expect(body).toEqual([
				{
					key: "github/triage",
					server: "github",
					name: "triage",
					description: "Triage issues",
					uri: "skill://github/triage/SKILL.md",
					mode: "dynamic",
					hosts: [SITE],
					activated: false,
					disabled: true,
				},
			]);
		});

		it("marks a disabled local skill in GET / and re-enables it", async () => {
			seedSkill(db, "skill-a", "alpha");
			const off = await app.request("/enabled", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "alpha", enabled: false }),
			});
			expect(await off.json()).toEqual({
				key: "alpha",
				enabled: false,
				disabled_skills: ["alpha"],
			});
			let list = (await (await app.request("/")).json()) as { disabled: boolean }[];
			expect(list[0].disabled).toBe(true);
			await app.request("/enabled", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "alpha", enabled: true }),
			});
			list = (await (await app.request("/")).json()) as { disabled: boolean }[];
			expect(list[0].disabled).toBe(false);
		});

		it("validates the toggle body", async () => {
			const put = (body: string) =>
				app.request("/enabled", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body,
				});
			expect((await put("not json")).status).toBe(400);
			expect((await put(JSON.stringify({ key: "", enabled: true }))).status).toBe(400);
			expect((await put(JSON.stringify({ key: "a", enabled: "yes" }))).status).toBe(400);
		});

		it("500s when the datastore throws", async () => {
			db.close();
			expect((await app.request("/mcp")).status).toBe(500);
			const res = await app.request("/enabled", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key: "a", enabled: false }),
			});
			expect(res.status).toBe(500);
		});
	});

	describe("GET /:id", () => {
		it("returns the skill detail with SKILL.md content and relative file paths", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/skill-a");
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				skill: { name: string };
				content: string;
				files: { path: string; size: number }[];
			};
			expect(body.skill.name).toBe("alpha");
			expect(body.content).toContain("name: alpha");
			expect(body.files.map((f) => f.path)).toContain("SKILL.md");
		});

		it("404s an unknown skill", async () => {
			const res = await app.request("/nope");
			expect(res.status).toBe(404);
			expect((await res.json()).error).toBe("Skill not found");
		});

		it("returns empty content when SKILL.md is missing", async () => {
			const now = "2026-07-04T00:00:00.000Z";
			insertRow(
				db,
				"skills",
				{
					id: "skill-empty",
					name: "empty",
					description: "no md",
					skill_root: "skills/empty",
					content_hash: null,
					allowed_tools: null,
					compatibility: null,
					metadata_json: null,
					activated_at: null,
					created_by_thread: null,
					activation_count: 0,
					last_activated_at: null,
					modified_at: now,
					deleted: 0,
				},
				SITE,
			);
			const body = (await (await app.request("/skill-empty")).json()) as { content: string };
			expect(body.content).toBe("");
		});
	});

	describe("POST / (JSON body)", () => {
		it("creates a skill from a JSON body with frontmatter fields", async () => {
			const res = await jsonCreate(app, {
				name: "jsonskill",
				description: "made from json",
				body: "Do the thing.",
				allowed_tools: "read,bash",
				compatibility: "*",
			});
			expect(res.status).toBe(201);
			const body = (await res.json()) as { skill: { name: string; description: string } };
			expect(body.skill.name).toBe("jsonskill");
			expect(body.skill.description).toBe("made from json");
			// SKILL.md was assembled with the body text.
			const file = db
				.query("SELECT content FROM files WHERE path LIKE '%jsonskill/SKILL.md'")
				.get() as { content: string } | null;
			expect(file?.content).toContain("Do the thing.");
		});

		it("400s a JSON body that fails skill validation (bad name)", async () => {
			const res = await jsonCreate(app, { name: "Bad Name!", description: "x", body: "y" });
			expect(res.status).toBe(400);
			expect(await res.json()).toHaveProperty("error");
		});
	});

	describe("POST / (multipart)", () => {
		it("creates a skill from a single .md upload", async () => {
			const file = new File([skillMd("mdskill", "from md", "Content.")], "skill.md", {
				type: "text/markdown",
			});
			const res = await multipart(app, file);
			expect(res.status).toBe(201);
			expect((await res.json()).skill.name).toBe("mdskill");
		});

		it("creates a skill from a .zip upload", async () => {
			const zipped = zipSync({
				"SKILL.md": new TextEncoder().encode(skillMd("zipskill", "from zip", "Zipped.")),
				"helper.md": new TextEncoder().encode("# helper"),
			});
			const file = new File([zipped], "skill.zip", { type: "application/zip" });
			const res = await multipart(app, file);
			expect(res.status).toBe(201);
			expect((await res.json()).skill.name).toBe("zipskill");
		});

		it("400s a zip with a path-traversal entry", async () => {
			const zipped = zipSync({
				"SKILL.md": new TextEncoder().encode(skillMd("evil", "x")),
				"../escape.txt": new TextEncoder().encode("nope"),
			});
			const file = new File([zipped], "skill.zip", { type: "application/zip" });
			const res = await multipart(app, file);
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("path traversal");
		});

		it("400s a zip missing SKILL.md at root", async () => {
			const zipped = zipSync({ "notskill.md": new TextEncoder().encode("# nope") });
			const file = new File([zipped], "skill.zip", { type: "application/zip" });
			const res = await multipart(app, file);
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("must contain SKILL.md");
		});

		it("rejects a zip bomb from the aggregate size before inflating any entry", async () => {
			const zipped = zipSync({
				"SKILL.md": new TextEncoder().encode(skillMd("huge", "x")),
				"a.txt": new Uint8Array(8 * 1024 * 1024).fill(97),
				"b.txt": new Uint8Array(8 * 1024 * 1024).fill(98),
			});
			expect(zipped.length).toBeLessThan(64 * 1024);
			const view = new DataView(zipped.buffer, zipped.byteOffset, zipped.byteLength);
			const firstPayload = 30 + view.getUint16(26, true) + view.getUint16(28, true);
			zipped[firstPayload] = 7; // Invalid DEFLATE block type; inflation must not reach this.
			const res = await multipart(app, new File([zipped], "skill.zip"));
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("exceed 16 MiB");
		});

		it("rejects a stored entry whose compressed and uncompressed sizes differ", async () => {
			const zipped = zipSync(
				{
					"SKILL.md": new TextEncoder().encode(skillMd("stored", "x")),
				},
				{ level: 0 },
			);
			const view = new DataView(zipped.buffer, zipped.byteOffset, zipped.byteLength);
			const central = view.getUint32(zipped.length - 22 + 16, true);
			view.setUint32(central + 24, 1, true);
			view.setUint32(22, 1, true);
			const res = await multipart(app, new File([zipped], "skill.zip"));
			expect(res.status).toBe(400);
			expect((await res.json()).details).toContain("stored entry size");
		});

		it.each([0, 10, 4097])(
			"rejects an entry declaring %i bytes when it contains 4096",
			async (size) => {
				const zipped = zipSync({
					"SKILL.md": new TextEncoder().encode(skillMd("mismatch", "x")),
					"notes.txt": new Uint8Array(4096).fill(97),
				});
				const view = new DataView(zipped.buffer, zipped.byteOffset, zipped.byteLength);
				const first = view.getUint32(zipped.length - 22 + 16, true);
				const second = first + 46 + view.getUint16(first + 28, true);
				view.setUint32(second + 24, size, true);
				view.setUint32(view.getUint32(second + 42, true) + 22, size, true);
				const res = await multipart(app, new File([zipped], "skill.zip"));
				expect(res.status).toBe(400);
				expect((await res.json()).details).toContain("size");
			},
		);

		it("accepts a zip above the old 64 KB cap and keeps binary assets as base64", async () => {
			const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x81]);
			const zipped = zipSync({
				"SKILL.md": new TextEncoder().encode(skillMd("roomy", "big but fine")),
				"notes.txt": new Uint8Array(100 * 1024).fill(97),
				"assets/logo.bin": binary,
			});
			const file = new File([zipped], "skill.zip", { type: "application/zip" });
			const res = await multipart(app, file);
			expect(res.status).toBe(201);
			const row = db
				.query(
					"SELECT content, is_binary, size_bytes FROM files WHERE path LIKE '%/roomy/assets/logo.bin'",
				)
				.get() as { content: string; is_binary: number; size_bytes: number };
			expect(row.is_binary).toBe(1);
			expect(row.size_bytes).toBe(4);
			expect(Buffer.from(row.content, "base64")).toEqual(Buffer.from(binary));
		});

		it("400s a zip with more than 512 files", async () => {
			const entries: Record<string, Uint8Array> = {
				"SKILL.md": new TextEncoder().encode(skillMd("many", "x")),
			};
			for (let i = 0; i < 512; i++) entries[`f/${i}.txt`] = new TextEncoder().encode("x");
			const zipped = zipSync(entries);
			zipped[30 + "SKILL.md".length] = 7; // An early inflate would fail before the count check.
			const file = new File([zipped], "skill.zip", { type: "application/zip" });
			const res = await multipart(app, file);
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("more than 512 files");
		});

		it("400s a non-.md/.zip upload", async () => {
			const file = new File(["data"], "skill.txt", { type: "text/plain" });
			const res = await multipart(app, file);
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("must be .md or .zip");
		});

		it("400s a multipart request with no file", async () => {
			const form = new FormData();
			const res = await app.request("/", { method: "POST", body: form });
			expect(res.status).toBe(400);
			expect((await res.json()).error).toBe("No file uploaded");
		});

		it("400s a corrupt zip that fails to extract", async () => {
			const file = new File([new Uint8Array([1, 2, 3, 4])], "skill.zip", {
				type: "application/zip",
			});
			const res = await multipart(app, file);
			expect(res.status).toBe(400);
			expect((await res.json()).error).toContain("Failed to extract zip");
		});
	});

	describe("POST / (invalid content-type)", () => {
		it("400s an unrecognized content type", async () => {
			const res = await app.request("/", {
				method: "POST",
				headers: { "Content-Type": "text/plain" },
				body: "raw",
			});
			expect(res.status).toBe(400);
			expect((await res.json()).error).toBe("Invalid Content-Type");
		});
	});

	describe("PATCH /:id", () => {
		it("updates the description and body, keeping the name", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/skill-a", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ description: "updated desc", body: "new body" }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { skill: { description: string; name: string } };
			expect(body.skill.description).toBe("updated desc");
			expect(body.skill.name).toBe("alpha");
			const file = db
				.query("SELECT content FROM files WHERE path = 'skills/alpha/SKILL.md'")
				.get() as { content: string };
			expect(file.content).toContain("new body");
			expect(file.content).toContain('name: "alpha"');
		});

		it("merges allowed_tools and compatibility and preserves the existing body when omitted", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/skill-a", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ allowed_tools: "read", compatibility: "linux" }),
			});
			expect(res.status).toBe(200);
			const file = db
				.query("SELECT content FROM files WHERE path = 'skills/alpha/SKILL.md'")
				.get() as { content: string };
			expect(file.content).toContain('allowed_tools: "read"');
			expect(file.content).toContain('compatibility: "linux"');
			// The seeded body survived.
			expect(file.content).toContain("Body.");
		});

		it("404s an unknown skill", async () => {
			const res = await app.request("/nope", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ description: "x" }),
			});
			expect(res.status).toBe(404);
		});

		it("500s on an invalid JSON body", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/skill-a", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: "{not json",
			});
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to update skill");
		});
	});

	describe("DELETE /:id", () => {
		it("soft-deletes the skill (204)", async () => {
			seedSkill(db, "skill-a", "alpha");
			const res = await app.request("/skill-a", { method: "DELETE" });
			expect(res.status).toBe(204);
			const row = db.query("SELECT deleted FROM skills WHERE id = ?").get("skill-a") as {
				deleted: number;
			};
			expect(row.deleted).toBe(1);
		});

		it("404s an unknown skill", async () => {
			const res = await app.request("/nope", { method: "DELETE" });
			expect(res.status).toBe(404);
		});

		it("returns 500 when the lookup throws", async () => {
			db.close();
			const res = await app.request("/any", { method: "DELETE" });
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to delete skill");
		});
	});

	describe("error paths (500) when the datastore throws", () => {
		it("GET /:id returns 500 when the lookup throws", async () => {
			db.close();
			const res = await app.request("/any");
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to get skill");
		});

		it("POST / returns 500 when the create path throws", async () => {
			db.close();
			const res = await jsonCreate(app, { name: "x", description: "y", body: "z" });
			expect(res.status).toBe(500);
			expect((await res.json()).error).toBe("Failed to create skill");
		});
	});
});

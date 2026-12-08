import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, createDatabase } from "@bound/core";
import {
	importSkillFromFiles,
	isValidStoredSkillName,
	MAX_FILE_SIZE_BYTES,
	MAX_SKILL_FILES,
} from "../skill-utils";

const md = (name: string, body = "x") => `---\nname: ${name}\ndescription: D\n---\n${body}`;

let db: Database;
beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

describe("skill import limits (SEP-2640 SKILL_LIMITS, #514)", () => {
	it("uses the SEP-2640 budgets", () => {
		expect(MAX_SKILL_FILES).toBe(512);
		expect(MAX_FILE_SIZE_BYTES).toBe(16 * 1024 * 1024);
	});

	it("accepts a SKILL.md body far beyond the old 500-line cap", async () => {
		const body = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
		const result = await importSkillFromFiles(
			db,
			"s",
			[{ path: "SKILL.md", content: md("long", body) }],
			{},
		);
		expect(result.ok).toBe(true);
	});

	it("rejects more than 512 files and more than 16 MiB", async () => {
		const many = [{ path: "SKILL.md", content: md("many") }];
		for (let i = 0; i < MAX_SKILL_FILES; i++) many.push({ path: `f${i}`, content: "x" });
		expect(await importSkillFromFiles(db, "s", many, {})).toEqual({
			ok: false,
			error: "A skill may contain at most 512 files",
		});
		const big = [
			{ path: "SKILL.md", content: md("big") },
			{ path: "blob", content: "a".repeat(MAX_FILE_SIZE_BYTES) },
		];
		const res = await importSkillFromFiles(db, "s", big, {});
		expect(res.ok).toBe(false);
	});

	it("persists binary assets as base64 with is_binary = 1 and their decoded size", async () => {
		const bytes = Buffer.from([0, 1, 2, 255]);
		const res = await importSkillFromFiles(
			db,
			"s",
			[
				{ path: "SKILL.md", content: md("bin") },
				{ path: "logo.png", content: bytes.toString("base64"), isBinary: true },
			],
			{},
		);
		expect(res.ok).toBe(true);
		const row = db
			.query("SELECT content, is_binary, size_bytes FROM files WHERE path = ?")
			.get("/home/user/skills/bin/logo.png") as {
			content: string;
			is_binary: number;
			size_bytes: number;
		};
		expect(row).toEqual({ content: bytes.toString("base64"), is_binary: 1, size_bytes: 4 });
	});

	it("rejects a binary SKILL.md", async () => {
		const res = await importSkillFromFiles(
			db,
			"s",
			[{ path: "SKILL.md", content: "AAAA", isBinary: true }],
			{},
		);
		expect(res).toEqual({ ok: false, error: "SKILL.md not found in file list" });
	});

	it("stores under a qualified name override with custom root and merged metadata", async () => {
		const res = await importSkillFromFiles(db, "s", [{ path: "SKILL.md", content: md("triage") }], {
			name: "github/triage",
			skillRoot: "/home/user/skills/github/triage",
			metadata: { source: "mcp" },
		});
		expect(res).toMatchObject({ ok: true, name: "github/triage" });
		const row = db
			.query("SELECT skill_root, metadata_json FROM skills WHERE name = 'github/triage'")
			.get() as {
			skill_root: string;
			metadata_json: string;
		};
		expect(row.skill_root).toBe("/home/user/skills/github/triage");
		expect(JSON.parse(row.metadata_json)).toMatchObject({ name: "triage", source: "mcp" });

		const bad = await importSkillFromFiles(db, "s", [{ path: "SKILL.md", content: md("x") }], {
			name: "no-slash",
		});
		expect(bad.ok).toBe(false);
	});

	it("classifies stored names", () => {
		expect(isValidStoredSkillName("local-a")).toBe(true);
		expect(isValidStoredSkillName("github/triage")).toBe(true);
		expect(isValidStoredSkillName("Bad Name")).toBe(false);
		expect(isValidStoredSkillName("a/b/c")).toBe(false);
	});
});

// @scans-sources packages/cli
/**
 * Drift guard for the bound-reference and skill-authoring bundled skills (#537).
 *
 * These skills hold only mental models and invariants that live tool schemas
 * and `## Database Schema` don't already show. The factual claims that remain
 * (tool names, config formats, table names, SQL recipes, skill limits, CLI
 * commands) are checked against code here, so a rename or removal fails CI
 * instead of leaving the shipped self-reference stale.
 *
 * This replaces the old one-section-per-tool rule. That rule forced a prose
 * section for every tool even when the live schema already said everything,
 * which is exactly the duplication that kept drifting. Now tools.md has to name
 * the exact native tool set in one list, and any per-tool section it does keep
 * has to name a real tool.
 */

import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyMetricsSchema, applySchema, SYNCED_TABLE_NAMES } from "@bound/core";
import { UNIFIED_CONFIG_SECTIONS } from "@bound/shared";
import { SKILL_LIMITS } from "@modelcontextprotocol/client/ext/skills";
import { SOURCE_DIR } from "../../../../scripts/embed-bundled-skills";
import { createAgentTools } from "../tools/index.js";
import type { ToolContext } from "../types.js";

const REPO_ROOT = join(import.meta.dir, "../../../..");
const REF_DIR = join(SOURCE_DIR, "bound-reference");
const AUTHORING_DIR = join(SOURCE_DIR, "skill-authoring");

function read(path: string): string {
	return readFileSync(path, "utf-8");
}

function skillFiles(dir: string): Array<{ name: string; text: string }> {
	const out: Array<{ name: string; text: string }> = [];
	const walk = (d: string) => {
		for (const entry of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, entry.name);
			if (entry.isDirectory()) walk(p);
			else if (entry.name.endsWith(".md"))
				out.push({ name: p.slice(dir.length + 1), text: read(p) });
		}
	};
	walk(dir);
	return out;
}

/** Backticked identifier tokens on the single line that starts with `prefix`. */
function listOnLine(md: string, prefix: string): string[] {
	const lines = md.split("\n").filter((l) => l.startsWith(prefix));
	expect(lines.length).toBe(1);
	return [...(lines[0] ?? "").matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string);
}

function freshDb(): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	return db;
}

function nativeToolNames(): string[] {
	const db = freshDb();
	db.exec("INSERT INTO host_meta (key, value) VALUES ('site_id', 'test-site')");
	const ctx: ToolContext = {
		db,
		siteId: "test-site",
		eventBus: { emit: () => {} } as never,
		logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
	};
	const names = createAgentTools(ctx).map((t) => t.toolDefinition.function.name);
	db.close();
	return names;
}

function allTables(): Set<string> {
	const db = freshDb();
	const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
		name: string;
	}>;
	db.close();
	return new Set(rows.map((r) => r.name));
}

const toolsMd = read(join(REF_DIR, "references/tools.md"));
const configMd = read(join(REF_DIR, "references/config.md"));
const architectureMd = read(join(REF_DIR, "references/architecture.md"));
const traceMd = read(join(REF_DIR, "references/trace-queries.md"));

describe("bound-reference tools.md", () => {
	it("names exactly the registered native tool set", () => {
		const documented = listOnLine(toolsMd, "Native set:").sort();
		expect(documented).toEqual(nativeToolNames().sort());
	});

	it("names exactly the aux EXCLUDED_TOOLS capability boundary", () => {
		const factory = read(join(REPO_ROOT, "packages/cli/src/commands/start/agent-factory.ts"));
		const match = factory.match(/const EXCLUDED_TOOLS = new Set\(\[([^\]]*)\]\)/);
		expect(match).not.toBeNull();
		const excluded = [...(match?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
		expect(listOnLine(toolsMd, "Aux exclusions:").sort()).toEqual(excluded);
	});

	it("keeps per-tool sections only for registered native tools", () => {
		const native = new Set(nativeToolNames());
		const headings = [...toolsMd.matchAll(/^### `([a-z_]+)`/gm)].map((m) => m[1] as string);
		expect(headings.filter((h) => !native.has(h))).toEqual([]);
	});
});

describe("bound-reference config.md", () => {
	it("documents the unified config.js / config.json format", () => {
		expect(configMd).toContain("`config.js`");
		expect(configMd).toContain("`config.json`");
	});

	it("lists every unified section with its legacy file basename", () => {
		const rows = [...configMd.matchAll(/^\| `([a-z_]+)` \| `([a-z_]+)\.\{js,json\}` \|/gm)].map(
			(m) => [m[1], m[2]] as [string, string],
		);
		expect(Object.fromEntries(rows)).toEqual({ ...UNIFIED_CONFIG_SECTIONS });
	});

	it("names only synced tables as synced runtime tables", () => {
		const synced = new Set<string>(SYNCED_TABLE_NAMES);
		const named = listOnLine(configMd, "Synced runtime tables:");
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((t) => !synced.has(t))).toEqual([]);
	});
});

describe("bound-reference architecture.md", () => {
	it("names host-local tables that exist and do not sync", () => {
		const tables = allTables();
		const synced = new Set<string>(SYNCED_TABLE_NAMES);
		const named = listOnLine(architectureMd, "Host-local tables:");
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((t) => !tables.has(t))).toEqual([]);
		expect(named.filter((t) => synced.has(t))).toEqual([]);
	});
});

describe("bound-reference trace-queries.md", () => {
	it("every SQL recipe compiles against the current schema", () => {
		const blocks = [...traceMd.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1] as string);
		expect(blocks.length).toBeGreaterThan(0);
		const db = freshDb();
		const failures: string[] = [];
		for (const block of blocks) {
			for (const stmt of block.split(";").map((s) => s.trim())) {
				if (!stmt) continue;
				try {
					db.prepare(stmt.replace(/'<[a-z_]+>'/g, "'x'"));
				} catch (error) {
					failures.push(`${String(error)} :: ${stmt.slice(0, 80)}`);
				}
			}
		}
		db.close();
		expect(failures).toEqual([]);
	});
});

describe("bound-reference and skill-authoring retired claims", () => {
	const RETIRED: Array<[RegExp, string]> = [
		[/relay_inbox/, "relay_inbox was retired by durable_work"],
		[/`introspect`/, "introspect merged into notify (#538)"],
		[/\b(fourteen|fifteen|sixteen)\b/i, "hard-coded tool counts drift; name the set instead"],
		[/20[- ]skill|20 active skills|at most 20 skills/i, "the active-skill cap was removed"],
		[/"skill":\s*"/, "tasks no longer take a skill field"],
	];
	for (const file of [...skillFiles(REF_DIR), ...skillFiles(AUTHORING_DIR)]) {
		it(`${file.name} carries no retired claims`, () => {
			const hits = RETIRED.filter(([re]) => re.test(file.text)).map(([, why]) => why);
			expect(hits).toEqual([]);
		});
	}
});

describe("skill-authoring factual claims", () => {
	const authoring = skillFiles(AUTHORING_DIR)
		.map((f) => f.text)
		.join("\n");

	it("states the live per-skill file and size limits", () => {
		expect(authoring).toContain(`${SKILL_LIMITS.files} files`);
		expect(authoring).toContain(`${SKILL_LIMITS.bytes / (1024 * 1024)} MiB`);
	});

	it("only cites boundctl skill subcommands that exist", () => {
		const main = read(join(REPO_ROOT, "packages/cli/src/boundctl-main.ts"));
		const usage = main.match(/Usage: boundctl skill \{([a-z|]+)\}/);
		expect(usage).not.toBeNull();
		const real = new Set((usage?.[1] ?? "").split("|"));
		const cited = [...authoring.matchAll(/boundctl skill ([a-z]+)/g)].map((m) => m[1] as string);
		expect(cited.length).toBeGreaterThan(0);
		expect(cited.filter((c) => !real.has(c))).toEqual([]);
	});

	it("only cites skill tool actions the tool accepts", () => {
		const skillTool = nativeToolNames().includes("skill");
		expect(skillTool).toBe(true);
		const src = read(join(REPO_ROOT, "packages/agent/src/tools/skill.ts"));
		const enumMatch = src.match(/action:\s*z\s*\.enum\(\[([^\]]*)\]\)/);
		expect(enumMatch).not.toBeNull();
		const actions = new Set([...(enumMatch?.[1] ?? "").matchAll(/"([a-z]+)"/g)].map((m) => m[1]));
		const cited = [...authoring.matchAll(/action: "([a-z]+)"/g)].map((m) => m[1] as string);
		expect(cited.filter((c) => !actions.has(c))).toEqual([]);
	});
});

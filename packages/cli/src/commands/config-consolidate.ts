import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configModuleAsExpression, loadConfigSection } from "@bound/core";
import {
	allowlistSchema,
	keyringSchema,
	mcpSchema,
	memoryConfigSchema,
	modelBackendsSchema,
	networkSchema,
	platformsSchema,
	pskSchema,
	sandboxConfigSchema,
	serviceConfigSchema,
	syncSchema,
	UNIFIED_CONFIG_SECTIONS,
	type UnifiedConfigSection,
} from "@bound/shared";

/** Schema per unified section, used to prove the consolidated file loads identically. */
const SECTION_SCHEMAS = {
	allowlist: allowlistSchema,
	models: modelBackendsSchema,
	network: networkSchema,
	sandbox: sandboxConfigSchema,
	platforms: platformsSchema,
	sync: syncSchema,
	keyring: keyringSchema,
	psk: pskSchema,
	mcp: mcpSchema,
	memory: memoryConfigSchema,
	service: serviceConfigSchema,
} as const;

type SectionSchema = Parameters<typeof loadConfigSection<unknown>>[2];

export interface ConfigConsolidateArgs {
	configDir?: string;
	/** Write the consolidated file into configDir instead of printing it. */
	write?: boolean;
	/** With `write`: delete the legacy files that were folded in. */
	removeLegacy?: boolean;
}

export interface ConfigConsolidateDeps {
	log?: (line: string) => void;
}

/** One legacy file folded into the unified config. */
interface LegacySection {
	section: UnifiedConfigSection;
	filename: string;
	/** Raw JS module source, or the parsed (unexpanded) JSON value. */
	js?: string;
	json?: unknown;
}

export interface ConsolidatedConfig {
	filename: "config.js" | "config.json";
	content: string;
	/** Legacy files folded into `content`. */
	consolidated: string[];
	/** Sections kept from an existing config.json. */
	kept: UnifiedConfigSection[];
	/** Legacy files already shadowed by an existing config.json section. */
	shadowed: string[];
}

const SECTIONS = Object.keys(UNIFIED_CONFIG_SECTIONS) as UnifiedConfigSection[];

/**
 * Serialize a JSON value as a readable, tab-indented JS literal. Object-literal
 * `__proto__:` keys invoke the prototype setter instead of defining a data
 * property, so that key is emitted in computed form (`["__proto__"]:`).
 */
function jsonAsJsLiteral(value: unknown, indent: string): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	const inner = `${indent}\t`;
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		const items = value.map((item) => `${inner}${jsonAsJsLiteral(item, inner)}`);
		return `[\n${items.join(",\n")}\n${indent}]`;
	}
	const keys = Object.keys(value);
	if (keys.length === 0) return "{}";
	const entries = keys.map((key) => {
		const name = key === "__proto__" ? `[${JSON.stringify(key)}]` : JSON.stringify(key);
		const item = (value as Record<string, unknown>)[key];
		return `${inner}${name}: ${jsonAsJsLiteral(item, inner)}`;
	});
	return `{\n${entries.join(",\n")}\n${indent}}`;
}

function readLegacySections(configDir: string, skip: ReadonlySet<string>): LegacySection[] {
	const legacy: LegacySection[] = [];
	for (const section of SECTIONS) {
		if (skip.has(section)) continue;
		const basename = UNIFIED_CONFIG_SECTIONS[section];
		const jsPath = join(configDir, `${basename}.js`);
		const jsonPath = join(configDir, `${basename}.json`);
		// Same precedence as the loader: a legacy `.js` wins over its `.json`.
		if (existsSync(jsPath)) {
			legacy.push({ section, filename: `${basename}.js`, js: readFileSync(jsPath, "utf-8") });
		} else if (existsSync(jsonPath)) {
			let json: unknown;
			try {
				json = JSON.parse(readFileSync(jsonPath, "utf-8"));
			} catch (error) {
				throw new Error(
					`${basename}.json: Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			legacy.push({ section, filename: `${basename}.json`, json });
		}
	}
	return legacy;
}

/**
 * Build the consolidated unified config from the legacy per-section files in
 * `configDir`. Sections an existing `config.json` already defines are kept and
 * their legacy files left out (they are shadowed anyway). Any legacy `.js`
 * input makes the output `config.js` so helpers, comments, and `price(turn)`
 * callbacks survive; otherwise the output is `config.json`.
 */
export function buildConsolidatedConfig(configDir: string): ConsolidatedConfig {
	if (existsSync(join(configDir, "config.js"))) {
		throw new Error(
			"config.js already exists; move any remaining legacy sections into it by hand (boundctl cannot rewrite JavaScript config)",
		);
	}
	let existing: Record<string, unknown> = {};
	const existingPath = join(configDir, "config.json");
	if (existsSync(existingPath)) {
		try {
			existing = JSON.parse(readFileSync(existingPath, "utf-8")) as Record<string, unknown>;
		} catch (error) {
			throw new Error(
				`config.json: Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
			throw new Error("config.json must contain an object");
		}
		const unknown = Object.keys(existing).filter(
			(section) => !Object.hasOwn(UNIFIED_CONFIG_SECTIONS, section),
		);
		if (unknown.length > 0) {
			throw new Error(
				`config.json: unrecognized top-level section(s): ${unknown.map((key) => JSON.stringify(key)).join(", ")}`,
			);
		}
	}
	const kept = SECTIONS.filter((section) => Object.hasOwn(existing, section));
	const legacy = readLegacySections(configDir, new Set(kept));
	const shadowed = kept.flatMap((section) =>
		[".js", ".json"]
			.map((ext) => `${UNIFIED_CONFIG_SECTIONS[section]}${ext}`)
			.filter((file) => existsSync(join(configDir, file))),
	);
	if (legacy.length === 0 && shadowed.length === 0) {
		throw new Error(`no legacy config files to consolidate in ${configDir}`);
	}
	const bySection = new Map(legacy.map((entry) => [entry.section, entry]));
	const consolidated = legacy.map((entry) => entry.filename);

	if (!legacy.some((entry) => entry.js !== undefined)) {
		const merged: Record<string, unknown> = {};
		for (const section of SECTIONS) {
			const value = Object.hasOwn(existing, section)
				? existing[section]
				: bySection.get(section)?.json;
			if (value !== undefined) merged[section] = value;
		}
		return {
			filename: "config.json",
			content: `${JSON.stringify(merged, null, 2)}\n`,
			consolidated,
			kept,
			shadowed,
		};
	}

	if (kept.length > 0) {
		throw new Error(
			"config.json already exists but legacy JavaScript files require config.js; fold the remaining legacy files into config.json by hand, or move config.json's sections into the legacy files first",
		);
	}
	const lines = [
		"// Unified Bound config, generated by `boundctl config consolidate` from:",
		`//   ${consolidated.join(", ")}`,
		"// Each JavaScript section keeps its original module body (comments and",
		"// helpers included) inside its own function scope.",
		"export default {",
	];
	for (const section of SECTIONS) {
		const entry = bySection.get(section);
		if (!entry) continue;
		if (entry.js !== undefined) {
			lines.push(`\t// --- from ${entry.filename} ---`);
			// Do not indent the module body: whitespace in template literals is data.
			lines.push(`\t${section}: ${configModuleAsExpression(entry.js, entry.filename)},`);
		} else {
			lines.push(`\t// --- from ${entry.filename} ---`);
			lines.push(`\t${section}: ${jsonAsJsLiteral(entry.json, "\t")},`);
		}
	}
	lines.push("};", "");
	return { filename: "config.js", content: lines.join("\n"), consolidated, kept, shadowed };
}

/**
 * Load every consolidated section from `candidateDir` and from the legacy
 * files in `configDir`, and fail unless both resolve to the same value.
 */
async function verifyEquivalent(
	configDir: string,
	candidate: ConsolidatedConfig,
	sections: UnifiedConfigSection[],
): Promise<void> {
	const scratch = mkdtempSync(join(tmpdir(), "bound-config-consolidate-"));
	try {
		writeFileSync(join(scratch, candidate.filename), candidate.content);
		for (const section of sections) {
			const basename = UNIFIED_CONFIG_SECTIONS[section];
			const schema = SECTION_SCHEMAS[section] as SectionSchema;
			const before = await loadConfigSection(configDir, basename, schema);
			if (!before.result.ok) {
				throw new Error(
					`${before.result.error.filename}: ${before.result.error.message} (fix it before consolidating)`,
				);
			}
			const after = await loadConfigSection(scratch, basename, schema);
			if (!after.result.ok) {
				throw new Error(
					`consolidated ${candidate.filename} fails to load section "${section}": ${after.result.error.message}`,
				);
			}
			if (JSON.stringify(before.result.value) !== JSON.stringify(after.result.value)) {
				throw new Error(
					`consolidated ${candidate.filename} changes section "${section}"; refusing to write`,
				);
			}
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * `boundctl config consolidate`: fold legacy per-section config files into one
 * `config.json` (or `config.js` when any input is JavaScript). Prints the
 * result by default; `--write` writes it into the config directory after
 * proving every section loads to the same value. Legacy files stay on disk
 * (shadowed, with a warning) unless `--remove-legacy` is passed.
 */
export async function runConfigConsolidate(
	args: ConfigConsolidateArgs,
	deps: ConfigConsolidateDeps = {},
): Promise<ConsolidatedConfig> {
	const configDir = args.configDir || "config";
	const log = deps.log ?? ((line) => console.log(line));
	if (args.removeLegacy && !args.write) {
		throw new Error("--remove-legacy requires --write");
	}
	const candidate = buildConsolidatedConfig(configDir);
	const sections = SECTIONS.filter(
		(section) =>
			candidate.kept.includes(section) ||
			candidate.consolidated.some((file) =>
				file.startsWith(`${UNIFIED_CONFIG_SECTIONS[section]}.`),
			),
	);
	await verifyEquivalent(configDir, candidate, sections);

	if (!args.write) {
		log(candidate.content.trimEnd());
		return candidate;
	}
	writeFileSync(join(configDir, candidate.filename), candidate.content);
	log(
		candidate.consolidated.length > 0
			? `Wrote ${join(configDir, candidate.filename)} from ${candidate.consolidated.join(", ")}.`
			: `${join(configDir, candidate.filename)} already holds every section.`,
	);
	if (args.removeLegacy) {
		const removed = [...candidate.consolidated, ...candidate.shadowed];
		for (const file of removed) unlinkSync(join(configDir, file));
		// A legacy .js shadows its own .json; that .json was never read, so drop it too.
		for (const file of candidate.consolidated.filter((f) => f.endsWith(".js"))) {
			const json = join(configDir, file.replace(/\.js$/, ".json"));
			if (existsSync(json)) unlinkSync(json);
		}
		log(`Removed legacy files: ${removed.join(", ")}.`);
	} else {
		log(
			"Legacy files were left in place; bound now ignores them (with a warning). Delete them, or rerun with --remove-legacy.",
		);
	}
	return candidate;
}

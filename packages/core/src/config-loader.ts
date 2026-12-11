import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	AllowlistConfig,
	KeyringConfig,
	McpConfig,
	MemoryConfig,
	ModelBackendsConfig,
	NetworkConfig,
	PlatformsConfig,
	PskConfig,
	SandboxConfig,
	ServiceConfig,
	UnifiedConfigSection,
} from "@bound/shared";
import {
	err,
	keyringSchema,
	mcpSchema,
	memoryConfigSchema,
	networkSchema,
	ok,
	platformsSchema,
	pskSchema,
	type RelayConfig,
	type Result,
	relaySchema,
	type SyncConfig,
	sandboxConfigSchema,
	serviceConfigSchema,
	syncSchema,
	UNIFIED_CONFIG_SECTIONS,
} from "@bound/shared";
import RELEASE_SYNC from "@jitl/quickjs-singlefile-cjs-release-sync";
import { type Comment, parse } from "acorn";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { setInterruptBudget } from "./quickjs-interrupt-budget";

/** Basename of the unified config file (`config.js` / `config.json`). */
export const UNIFIED_CONFIG_BASENAME = "config";

/** Unified section that replaces each legacy standalone basename. */
const SECTION_BY_LEGACY_BASENAME = new Map<string, UnifiedConfigSection>(
	(Object.entries(UNIFIED_CONFIG_SECTIONS) as Array<[UnifiedConfigSection, string]>).map(
		([section, basename]) => [basename, section],
	),
);

/**
 * In-VM walk run on `config.js` only: the evaluated object may carry functions
 * solely at `models.backends[i].price` and
 * `models.backends[i].model_overrides[key].price`. Anything else would be
 * silently dropped by serialization, so it is rejected instead.
 */
const UNIFIED_FUNCTION_POLICY = `
	const allowedFn = (p) =>
		(p.length === 4 && p[0] === "models" && p[1] === "backends" && p[3] === "price") ||
		(p.length === 6 && p[0] === "models" && p[1] === "backends" && p[3] === "model_overrides" && p[5] === "price");
	const walk = (value, path) => {
		if (typeof value === "function") {
			if (!allowedFn(path)) {
				throw new Error("only models.backends[].price or models.backends[].model_overrides[*].price may be a function (found at " + path.join(".") + ")");
			}
			return;
		}
		if (value !== null && typeof value === "object" && path.length < 64) {
			for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
		}
	};
	walk(config, []);
`;

const JS_CONFIG_MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
const JS_CONFIG_STACK_LIMIT_BYTES = 256 * 1024;
let quickJS: Promise<QuickJSWASMModule> | undefined;

function getQuickJS(): Promise<QuickJSWASMModule> {
	quickJS ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
	return quickJS;
}

function errorMessage(value: unknown): string {
	if (value !== null && typeof value === "object" && "message" in value) {
		return String(value.message);
	}
	return String(value);
}

/** Keep helpers and literal bytes intact while isolating the default export in a function. */
export function configModuleAsExpression(source: string, filename: string): string {
	const comments: Comment[] = [];
	const module = parse(source, {
		ecmaVersion: "latest",
		sourceType: "module",
		preserveParens: true,
		onComment: comments,
	});
	const exported = module.body.find((node) => node.type === "ExportDefaultDeclaration");
	if (!exported) throw new Error(`${filename} must export an object`);
	const { start, end } = exported.declaration;
	const exportComments = comments
		.filter((comment) => exported.start <= comment.start && comment.end <= start)
		.map((comment) => source.slice(comment.start, comment.end));
	const leading = source.slice(0, exported.start);
	const expression = source.slice(start, end);
	const trailing = source.slice(end);
	return `(() => {\n${leading}${exportComments.join("\n")}\nreturn (${expression});${trailing}\n})()`;
}

async function evaluateJavaScriptConfig(
	source: string,
	filename: string,
	enforceUnifiedFunctionPolicy = false,
): Promise<unknown> {
	const runtime = (await getQuickJS()).newRuntime();
	runtime.setMemoryLimit(JS_CONFIG_MEMORY_LIMIT_BYTES);
	runtime.setMaxStackSize(JS_CONFIG_STACK_LIMIT_BYTES);
	setInterruptBudget(runtime);
	const vm = runtime.newContext();
	try {
		const expression = configModuleAsExpression(source, filename);
		const policy = enforceUnifiedFunctionPolicy ? UNIFIED_FUNCTION_POLICY : "";
		const result = vm.evalCode(
			`(() => { "use strict"; const config = ${expression}; if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("${filename} must export an object"); ${policy} return config; })()`,
			filename,
		);
		if (result.error) {
			const error = vm.dump(result.error);
			result.error.dispose();
			throw new Error(errorMessage(error));
		}
		const value = vm.dump(result.value);
		result.value.dispose();
		return value;
	} finally {
		vm.dispose();
		runtime.dispose();
	}
}

export interface ConfigError {
	filename: string;
	message: string;
	fieldErrors: Record<string, string[]>;
	/** Set when neither the `.js` nor the `.json` file exists. */
	notFound?: boolean;
}

// Duck-typed so core does not import zod directly
interface ZodSchema<T> {
	safeParse(data: unknown): ZodSafeParseResult<T>;
}

interface ZodSafeParseResult<T> {
	success: boolean;
	data?: T;
	error?: {
		message: string;
		flatten(): {
			fieldErrors?: Record<string, (string | undefined)[] | undefined>;
		};
	};
}

export type RequiredConfig = {
	allowlist: AllowlistConfig;
	modelBackends: ModelBackendsConfig;
};

/** Validated value type for each optional config file, keyed by basename. */
interface OptionalConfigValues {
	network: NetworkConfig;
	sandbox: SandboxConfig;
	platforms: PlatformsConfig;
	sync: SyncConfig;
	keyring: KeyringConfig;
	psk: PskConfig;
	mcp: McpConfig;
	memory: MemoryConfig;
	service: ServiceConfig;
}

type OptionalConfigKey = keyof OptionalConfigValues;

/**
 * Loaded optional configs. A key is absent when neither `<key>.js` nor
 * `<key>.json` exists; it holds an error Result when the selected file failed
 * to evaluate or validate.
 */
export type OptionalConfigMap = {
	[K in OptionalConfigKey]?: Result<OptionalConfigValues[K], ConfigError> | undefined;
};

export function resolveRelayConfig(syncConfig: SyncConfig | undefined): RelayConfig {
	if (!syncConfig?.relay) {
		return relaySchema.parse({});
	}
	return syncConfig.relay;
}

export function expandEnvVars(value: string): string {
	return value.replace(/\$\{([^:}]+)(?::-([^}]*))?\}/g, (_match, varName, defaultVal) => {
		const envValue = process.env[varName];
		if (typeof envValue === "string") {
			return envValue;
		}
		if (defaultVal !== undefined) {
			return defaultVal;
		}
		throw new Error(`Environment variable ${varName} is not defined and no default provided`);
	});
}

function expandEnvVarsInObject(obj: unknown): unknown {
	if (typeof obj === "string") {
		return expandEnvVars(obj);
	}
	if (Array.isArray(obj)) {
		return obj.map(expandEnvVarsInObject);
	}
	if (obj !== null && typeof obj === "object") {
		return Object.fromEntries(
			Object.entries(obj).map(([key, value]) => [key, expandEnvVarsInObject(value)]),
		);
	}
	return obj;
}

function validateConfig<T>(
	filename: string,
	schema: ZodSchema<T>,
	config: unknown,
): Result<T, ConfigError> {
	const result = schema.safeParse(config);
	if (result.success && result.data !== undefined) return ok(result.data);

	const fieldErrors = Object.fromEntries(
		Object.entries(result.error?.flatten().fieldErrors ?? {}).map(([field, errors]) => [
			field,
			errors?.filter((error): error is string => error !== undefined) ?? [],
		]),
	);
	return err({
		filename,
		message: `Validation failed: ${result.error?.message ?? "unknown error"}`,
		fieldErrors,
	});
}

/** Where a config section was resolved from. */
export interface ConfigSectionSource {
	/** File the section is read from (`config.js`, `sync.json`, ...). */
	filename: string;
	/** True when the section comes from the unified `config.{js,json}`. */
	unified: boolean;
}

/** A loaded config section plus its provenance and any migration warning. */
export interface ConfigSectionLoad<T> {
	result: Result<T, ConfigError>;
	/** Absent when no file defines the section. */
	source?: ConfigSectionSource;
	/** Shadowed-legacy-file or legacy-deprecation warning, when one applies. */
	warning?: string;
}

type UnifiedConfigRead =
	| { kind: "absent" }
	| { kind: "loaded"; filename: string; sections: Record<string, unknown> }
	| { kind: "error"; error: ConfigError };

/**
 * Read the unified `config.js` (preferred) or `config.json` without validating
 * section bodies. An unknown top-level key, a syntax error, or a failed
 * evaluation is an error for every section: there is no fallback to
 * `config.json` or to legacy files when the selected unified file is broken.
 */
async function readUnifiedConfig(configDir: string): Promise<UnifiedConfigRead> {
	const jsFilename = `${UNIFIED_CONFIG_BASENAME}.js`;
	const jsonFilename = `${UNIFIED_CONFIG_BASENAME}.json`;
	let filename: string;
	let raw: unknown;
	try {
		if (existsSync(join(configDir, jsFilename))) {
			filename = jsFilename;
			const source = readFileSync(join(configDir, jsFilename), "utf-8");
			raw = await evaluateJavaScriptConfig(source, jsFilename, true);
		} else if (existsSync(join(configDir, jsonFilename))) {
			filename = jsonFilename;
			raw = JSON.parse(readFileSync(join(configDir, jsonFilename), "utf-8"));
		} else {
			return { kind: "absent" };
		}
	} catch (error) {
		const selected = existsSync(join(configDir, jsFilename)) ? jsFilename : jsonFilename;
		return {
			kind: "error",
			error: {
				filename: selected,
				message:
					error instanceof SyntaxError && selected === jsonFilename
						? `Invalid JSON: ${error.message}`
						: error instanceof Error
							? error.message
							: "Unknown error loading unified config file",
				fieldErrors: {},
			},
		};
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return {
			kind: "error",
			error: { filename, message: `${filename} must contain an object`, fieldErrors: {} },
		};
	}
	const sections = raw as Record<string, unknown>;
	const unknownKeys = Object.keys(sections).filter(
		(key) => !Object.hasOwn(UNIFIED_CONFIG_SECTIONS, key),
	);
	if (unknownKeys.length > 0) {
		const fieldErrors = Object.fromEntries(
			unknownKeys.map((key) => [key, ["Unrecognized config section"]]),
		);
		return {
			kind: "error",
			error: {
				filename,
				message: `Validation failed: unrecognized top-level section(s) ${unknownKeys
					.map((key) => `"${key}"`)
					.join(", ")} (supported: ${Object.keys(UNIFIED_CONFIG_SECTIONS).join(", ")})`,
				fieldErrors,
			},
		};
	}
	return { kind: "loaded", filename, sections };
}

function existingLegacyFiles(configDir: string, basename: string): string[] {
	return [`${basename}.js`, `${basename}.json`].filter((name) => existsSync(join(configDir, name)));
}

function shadowWarning(unifiedFile: string, section: string, shadowed: string[]): string {
	return `${unifiedFile} defines "${section}"; ignoring legacy ${shadowed.join(" and ")} (delete the legacy file once the migration is verified)`;
}

function deprecationWarning(legacyFile: string, section: string): string {
	return `${legacyFile} is deprecated; move it under "${section}" in config.js or config.json (boundctl config consolidate)`;
}

/**
 * Resolve which file supplies `basename`'s section without validating it.
 * Returns null when neither the unified file nor a legacy file defines it.
 */
export async function resolveConfigSectionSource(
	configDir: string,
	basename: string,
): Promise<(ConfigSectionSource & { warning?: string }) | null> {
	const section = SECTION_BY_LEGACY_BASENAME.get(basename);
	if (section) {
		const unified = await readUnifiedConfig(configDir);
		if (unified.kind === "error") return { filename: unified.error.filename, unified: true };
		if (
			unified.kind === "loaded" &&
			Object.hasOwn(unified.sections, section) &&
			unified.sections[section] !== undefined
		) {
			const shadowed = existingLegacyFiles(configDir, basename);
			return {
				filename: unified.filename,
				unified: true,
				warning:
					shadowed.length > 0 ? shadowWarning(unified.filename, section, shadowed) : undefined,
			};
		}
	}
	const [legacy] = existingLegacyFiles(configDir, basename);
	if (!legacy) return null;
	return {
		filename: legacy,
		unified: false,
		warning: section ? deprecationWarning(legacy, section) : undefined,
	};
}

/**
 * Load one config section with per-section migration precedence: a section
 * present in `config.{js,json}` wins over its legacy standalone file (which is
 * reported as shadowed); an absent section falls back to the legacy
 * `<basename>.js` / `<basename>.json` (reported as deprecated).
 */
export async function loadConfigSection<T>(
	configDir: string,
	basename: string,
	schema: ZodSchema<T>,
): Promise<ConfigSectionLoad<T>> {
	const section = SECTION_BY_LEGACY_BASENAME.get(basename);
	if (section) {
		const unified = await readUnifiedConfig(configDir);
		if (unified.kind === "error") {
			return {
				result: err(unified.error),
				source: { filename: unified.error.filename, unified: true },
			};
		}
		if (
			unified.kind === "loaded" &&
			Object.hasOwn(unified.sections, section) &&
			unified.sections[section] !== undefined
		) {
			const label = `${unified.filename} (${section})`;
			let result: Result<T, ConfigError>;
			try {
				// Expand per section so an undefined env ref in one section cannot
				// break the others.
				result = validateConfig(label, schema, expandEnvVarsInObject(unified.sections[section]));
			} catch (error) {
				result = err({
					filename: label,
					message: error instanceof Error ? error.message : String(error),
					fieldErrors: {},
				});
			}
			const shadowed = existingLegacyFiles(configDir, basename);
			return {
				result,
				source: { filename: unified.filename, unified: true },
				warning:
					shadowed.length > 0 ? shadowWarning(unified.filename, section, shadowed) : undefined,
			};
		}
	}

	const result = await loadLegacyConfig(configDir, basename, schema);
	const [legacy] = existingLegacyFiles(configDir, basename);
	if (!legacy) {
		if (section && !result.ok && result.error.notFound) {
			result.error.message = `${result.error.message} (and no "${section}" section in config.js or config.json)`;
		}
		return { result };
	}
	return {
		result,
		source: { filename: legacy, unified: false },
		warning: section ? deprecationWarning(legacy, section) : undefined,
	};
}

/**
 * Load `basename`'s config: the unified `config.{js,json}` section when it is
 * defined there, else the legacy `<basename>.js` (preferred) or
 * `<basename>.json`. A legacy `.js` that fails to evaluate is reported against
 * itself; it never falls back to the JSON file.
 */
export async function loadConfigWithPrecedence<T>(
	configDir: string,
	basename: string,
	schema: ZodSchema<T>,
): Promise<Result<T, ConfigError>> {
	return (await loadConfigSection(configDir, basename, schema)).result;
}

/**
 * Every migration warning for `configDir`: shadowed legacy files (the unified
 * file defines the section) and deprecated legacy files still in use.
 */
export async function collectConfigWarnings(configDir: string): Promise<string[]> {
	const warnings: string[] = [];
	for (const basename of Object.values(UNIFIED_CONFIG_SECTIONS)) {
		const source = await resolveConfigSectionSource(configDir, basename);
		if (source?.warning) warnings.push(source.warning);
	}
	return warnings;
}

async function loadLegacyConfig<T>(
	configDir: string,
	basename: string,
	schema: ZodSchema<T>,
): Promise<Result<T, ConfigError>> {
	const jsFilename = `${basename}.js`;
	const jsonFilename = `${basename}.json`;
	if (!existsSync(join(configDir, jsFilename))) {
		return loadConfigFile(configDir, jsonFilename, schema);
	}

	try {
		// Env references are expanded in the evaluated string values only. Expanding the
		// raw source would treat JavaScript template literals (`id-${x}`) as env refs.
		const source = readFileSync(join(configDir, jsFilename), "utf-8");
		const evaluated = await evaluateJavaScriptConfig(source, jsFilename);
		return validateConfig(jsFilename, schema, expandEnvVarsInObject(evaluated));
	} catch (error) {
		return err({
			filename: jsFilename,
			message:
				error instanceof Error ? error.message : "Unknown error loading JavaScript config file",
			fieldErrors: {},
		});
	}
}

export function loadConfigFile<T>(
	configDir: string,
	filename: string,
	schema: ZodSchema<T>,
): Result<T, ConfigError> {
	const path = join(configDir, filename);
	if (!existsSync(path)) {
		return err({
			filename,
			message: `File not found: ${path}`,
			fieldErrors: {},
			notFound: true,
		});
	}
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return validateConfig(filename, schema, expandEnvVarsInObject(parsed));
	} catch (error) {
		return err({
			filename,
			message:
				error instanceof SyntaxError
					? `Invalid JSON: ${error.message}`
					: error instanceof Error
						? error.message
						: "Unknown error loading config file",
			fieldErrors: {},
		});
	}
}

export async function loadModelBackendsConfig<T>(
	configDir: string,
	schema: ZodSchema<T>,
): Promise<Result<T, ConfigError>> {
	return loadConfigWithPrecedence(configDir, "model_backends", schema);
}

export async function loadRequiredConfigs(
	configDir: string,
	allowlistSchema: ZodSchema<AllowlistConfig>,
	modelBackendsSchema: ZodSchema<ModelBackendsConfig>,
	modelBackends?: ModelBackendsConfig,
): Promise<Result<RequiredConfig, ConfigError[]>> {
	const errors: ConfigError[] = [];
	const allowlistResult = await loadConfigWithPrecedence(configDir, "allowlist", allowlistSchema);
	if (!allowlistResult.ok) {
		errors.push(allowlistResult.error);
	}

	const modelBackendsResult = modelBackends
		? ok(modelBackends)
		: await loadModelBackendsConfig(configDir, modelBackendsSchema);
	if (!modelBackendsResult.ok) {
		errors.push(modelBackendsResult.error);
	}

	if (!allowlistResult.ok || !modelBackendsResult.ok) {
		return err(errors);
	}

	return ok({
		allowlist: allowlistResult.value,
		modelBackends: modelBackendsResult.value,
	});
}

async function loadOptionalConfig<K extends OptionalConfigKey>(
	configs: OptionalConfigMap,
	configDir: string,
	key: K,
	schema: ZodSchema<OptionalConfigValues[K]>,
): Promise<void> {
	const result = await loadConfigWithPrecedence(configDir, key, schema);
	// A missing optional file is fine; a present-but-invalid one is reported.
	if (result.ok || !result.error.notFound) {
		// TS cannot correlate a generic key's read and write sides on a mapped
		// optional type; narrowing to the single-key view is exact for this K.
		(configs as Partial<Record<K, Result<OptionalConfigValues[K], ConfigError>>>)[key] = result;
	}
}

/**
 * Load every optional section. Each one resolves independently through
 * {@link loadConfigSection}: from `config.{js,json}` when defined there, else
 * from its legacy standalone file.
 */
export async function loadOptionalConfigs(configDir: string): Promise<OptionalConfigMap> {
	const configs: OptionalConfigMap = {};
	// config-keys.test.ts scans this file for `key: "..."` literals.
	const load = <K extends OptionalConfigKey>(entry: {
		key: K;
		schema: ZodSchema<OptionalConfigValues[K]>;
	}) => loadOptionalConfig(configs, configDir, entry.key, entry.schema);

	await load({ key: "network", schema: networkSchema });
	await load({ key: "sandbox", schema: sandboxConfigSchema });
	await load({ key: "platforms", schema: platformsSchema });
	await load({ key: "sync", schema: syncSchema });
	await load({ key: "keyring", schema: keyringSchema });
	await load({ key: "psk", schema: pskSchema });
	await load({ key: "mcp", schema: mcpSchema });
	await load({ key: "memory", schema: memoryConfigSchema });
	await load({ key: "service", schema: serviceConfigSchema });

	return configs;
}

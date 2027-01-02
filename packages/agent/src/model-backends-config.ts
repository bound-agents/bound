import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	configModuleAsExpression,
	loadConfigWithPrecedence,
	resolveConfigSectionSource,
	setInterruptBudget,
} from "@bound/core";
import type { ModelBackendsConfig } from "@bound/shared";
import { modelBackendsSchema } from "@bound/shared";
import RELEASE_SYNC from "@jitl/quickjs-singlefile-cjs-release-sync";
import type { QuickJSWASMModule } from "quickjs-emscripten-core";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { compileDynamicPricing } from "./dynamic-pricing";

const MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
const STACK_LIMIT_BYTES = 256 * 1024;

let quickJS: Promise<QuickJSWASMModule> | undefined;

export type LoadedModelBackendsConfig = ModelBackendsConfig;

/** Warning text for a top-level `defaults.effort` key, which is accepted and ignored. */
export const IGNORED_DEFAULTS_EFFORT_WARNING =
	'model backends config: top-level "defaults.effort" is ignored; there is no cross-model effort default. Set "effort" on each backend (or in a namespace entry\'s model_overrides), or per logical model with `boundctl effort set <level> --model <logical-model>`.';

/**
 * Warnings for accepted-but-ignored keys in a loaded model backends config.
 * Callers log each one once per config load (startup and SIGHUP reload).
 */
export function collectModelBackendsConfigWarnings(config: ModelBackendsConfig): string[] {
	const defaults = config.defaults as Record<string, unknown> | undefined;
	return defaults !== undefined && Object.hasOwn(defaults, "effort")
		? [IGNORED_DEFAULTS_EFFORT_WARNING]
		: [];
}

/** Per-backend result of the pricing-policy walk: whether the top-level
 * `price` is a function, and which `model_overrides` keys carry a `price`. */
type WalkedPricing = Array<{ hasPrice: boolean; overridePriceKeys: string[] }>;

/**
 * One compiled price-function source plus the coordinates needed to key it in
 * the pricing registry: `index` is the backend's position in `config.backends`,
 * and `overrideKey` is the `model_overrides` key (undefined for the top-level
 * per-backend `price`). The loader turns `(index, overrideKey)` into the
 * registry id — the backend id for a top-level price, the EXPANDED backend id
 * `${backend.id}-${overrideKey}` for a per-model override (the same id a
 * self-configuring namespace mints for its per-model backends, requirement 6).
 * A JSON config carries no functions, so this list is empty for `.json`.
 */
interface CompiledPriceFunction {
	index: number;
	overrideKey: string | undefined;
	source: string;
}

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

async function loadDynamicPriceFunctions(
	source: string,
	root: "config" | "config.models" = "config",
	filename = "model_backends.js",
): Promise<CompiledPriceFunction[]> {
	const runtime = (await getQuickJS()).newRuntime();
	runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
	runtime.setMaxStackSize(STACK_LIMIT_BYTES);
	setInterruptBudget(runtime);
	const vm = runtime.newContext();
	try {
		// Dynamic prices are evaluated afresh in the hardened pricing VM. Keep the
		// complete module body there so callbacks retain config-module helpers.
		const body = `const config = ${configModuleAsExpression(source, filename)};`;
		// Walk every backend, enforcing the function policy (only `price` and
		// `model_overrides[*].price` may be functions) and reporting, per backend,
		// whether the top-level `price` is present and which `model_overrides` keys
		// carry a `price`. The loader turns those flags into per-id source strings.
		const result = vm.evalCode(
			`(() => {
				"use strict";
				${body}
				const models = ${root};
				if (!models || typeof models !== "object" || !Array.isArray(models.backends)) {
					throw new Error("${filename} export must contain a ${root === "config" ? "" : "models."}backends array");
				}
				return models.backends.map((backend, index) => {
					if (!backend || typeof backend !== "object") return { hasPrice: false, overridePriceKeys: [] };
					for (const [key, value] of Object.entries(backend)) {
						if (typeof value === "function" && key !== "price") {
							throw new Error("only backend.price or a model_overrides[*].price may be a function");
						}
					}
					if (backend.price !== undefined && typeof backend.price !== "function") {
						throw new Error(\`backend[\${index}].price must be a function\`);
					}
					const overridePriceKeys = [];
					const overrides = backend.model_overrides;
					if (overrides !== undefined) {
						if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
							throw new Error(\`backend[\${index}].model_overrides must be an object\`);
						}
						for (const [modelId, override] of Object.entries(overrides)) {
							if (!override || typeof override !== "object") continue;
							for (const [key, value] of Object.entries(override)) {
								if (typeof value === "function" && key !== "price") {
									throw new Error("only backend.price or a model_overrides[*].price may be a function");
								}
							}
							if (override.price !== undefined) {
								if (typeof override.price !== "function") {
									throw new Error(\`backend[\${index}].model_overrides[\${JSON.stringify(modelId)}].price must be a function\`);
								}
								overridePriceKeys.push(modelId);
							}
						}
					}
					return { hasPrice: backend.price !== undefined, overridePriceKeys };
				});
			})()`,
			filename,
		);
		if (result.error) {
			const error = vm.dump(result.error);
			result.error.dispose();
			throw new Error(errorMessage(error));
		}
		const walked = vm.dump(result.value) as WalkedPricing;
		result.value.dispose();
		const compiled: CompiledPriceFunction[] = [];
		walked.forEach((entry, index) => {
			if (entry.hasPrice) {
				compiled.push({
					index,
					overrideKey: undefined,
					source: `(() => { "use strict"; ${body}\nreturn ${root}.backends[${index}].price; })()`,
				});
			}
			for (const overrideKey of entry.overridePriceKeys) {
				compiled.push({
					index,
					overrideKey,
					source: `(() => { "use strict"; ${body}\nreturn ${root}.backends[${index}].model_overrides[${escapeCodeString(overrideKey)}].price; })()`,
				});
			}
		});
		return compiled;
	} finally {
		vm.dispose();
		runtime.dispose();
	}
}

function escapeCodeString(value: string): string {
	return JSON.stringify(value).replace(/[<>/\u2028\u2029]/g, (char) => {
		switch (char) {
			case "<":
				return "\\u003C";
			case ">":
				return "\\u003E";
			case "/":
				return "\\u002F";
			case "\u2028":
				return "\\u2028";
			case "\u2029":
				return "\\u2029";
			default:
				return char;
		}
	});
}

/**
 * Load the model backends section with the core per-section precedence
 * (`models` in `config.{js,json}`, else legacy `model_backends.{js,json}`),
 * then compile any JS `price(turn)` callbacks from whichever JS file supplied
 * the section. JSON sources carry no callbacks.
 */
export async function loadModelBackendsConfig(
	configDir: string,
): Promise<LoadedModelBackendsConfig> {
	const source = await resolveConfigSectionSource(configDir, "model_backends");
	const jsSource = source?.filename.endsWith(".js")
		? {
				path: join(configDir, source.filename),
				root: source.unified ? ("config.models" as const) : ("config" as const),
				filename: source.filename,
			}
		: undefined;
	const readPrices = () =>
		jsSource
			? loadDynamicPriceFunctions(
					readFileSync(jsSource.path, "utf8"),
					jsSource.root,
					jsSource.filename,
				)
			: Promise.resolve([]);
	const result = await loadConfigWithPrecedence(configDir, "model_backends", modelBackendsSchema);
	if (!result.ok) {
		// Preserve source-level policy errors (functions other than backend.price)
		// which QuickJS serialization would otherwise erase before schema validation.
		if (jsSource && existsSync(jsSource.path) && !source?.unified) await readPrices();
		throw new Error(`${result.error.filename}: ${result.error.message}`);
	}
	const priceFunctions = await readPrices();
	// Key each compiled price source by the pricing-registry id it must resolve
	// under on the hot path: the backend id for a top-level per-backend `price`,
	// the expanded `${backend.id}-${overrideKey}` for a `model_overrides[*].price`
	// (the id a self-configuring namespace mints per model, requirement 6).
	await compileDynamicPricing(
		priceFunctions.map((fn) => {
			const backend = result.value.backends[fn.index];
			const id = fn.overrideKey === undefined ? backend?.id : `${backend?.id}-${fn.overrideKey}`;
			return { id: id ?? "", priceFunction: fn.source };
		}),
	);
	return result.value;
}

// Task 2: bound init command
// Interactive config generation with presets

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { BOUND_NAMESPACE, DEFAULT_CRYPTO_SUITE, deterministicUUID } from "@bound/shared";
import { generateLocalPsk, LOCAL_PSK_FILE } from "@bound/sync";
import { initDataDirAccess } from "../lib/data-dir-acl";
import { resolveDataDir } from "../lib/db";
import { PSK_ENABLE_HINT } from "./sync-status";

export interface InitArgs {
	ollama?: boolean;
	bedrock?: boolean;
	anthropic?: boolean;
	cerebras?: boolean;
	zai?: boolean;
	opencodeGo?: boolean;
	umans?: boolean;
	/** Hub-only mode: no local inference backends; the node relays inference to spokes. */
	hub?: boolean;
	region?: string;
	name?: string;
	withSync?: boolean;
	/** With `withSync` on a spoke: also generate `data/host.psk` (optional sync pre-shared key). */
	withPsk?: boolean;
	withMcp?: boolean;
	force?: boolean;
	configDir?: string;
}

export async function runInit(args: InitArgs): Promise<void> {
	if (args.withPsk && !args.withSync) {
		throw new Error("--with-psk requires --with-sync");
	}
	if (args.withPsk && args.hub) {
		throw new Error(
			"--with-psk is spoke-only: the hub lists each spoke's key under psk.peers in config.{js,json} instead of holding host.psk",
		);
	}
	const configDir = args.configDir || "config";

	// Check if config already exists — the unified config.{js,json} or any legacy
	// standalone file for the required sections.
	const configPath = resolve(configDir, "config.js");
	const existingConfigFiles = [
		"config.js",
		"config.json",
		"allowlist.js",
		"allowlist.json",
		"model_backends.js",
		"model_backends.json",
	];

	if (!args.force && existingConfigFiles.some((f) => existsSync(resolve(configDir, f)))) {
		console.log("Config already exists. Use --force to overwrite.");
		// Return rather than process.exit so that callers (CLI entrypoint and tests)
		// continue normally. The CLI's bound.ts already exits 0 after this function
		// returns; tests need the worker to stay alive for subsequent test cases.
		return;
	}

	// Create config directory
	mkdirSync(configDir, { recursive: true });
	// Windows: create the data dir owner-only and warn if others can reach it (#872).
	await initDataDirAccess(resolveDataDir(configDir), { configDir });

	const operatorName = args.name || process.env.USER || "operator";
	// No preset means no local inference: `provider` stays undefined and the models
	// section is written empty, as it is for --hub.
	let provider:
		| "openai-compatible"
		| "bedrock"
		| "anthropic"
		| "cerebras"
		| "zai"
		| "opencode-go"
		| "umans"
		| undefined;
	let baseUrl: string | undefined;
	let apiKey: string | undefined;
	let region: string | undefined;
	let model: string | undefined;
	// umans is config-light + self-configuring: the namespace entry carries only
	// provider + id + api_key + default; the full model lineup (ids, context
	// windows, pricing) is fetched at runtime. We take a dedicated
	// config-write branch for it below.
	let isUmans = false;

	// Determine configuration mode
	if (args.hub) {
		// Hub-only mode: no local inference. The node acts as a relay hub and
		// proxies LLM calls to spokes that have inference backends configured.
		// No provider/model selection needed.
	} else if (args.ollama) {
		// Ollama preset, reached through the OpenAI-compatible driver. Ollama serves an
		// OpenAI-compatible API at /v1 and ignores the bearer token, but the driver
		// requires a non-empty api_key, so we write a placeholder.
		provider = "openai-compatible";
		baseUrl = "http://localhost:11434/v1";
		apiKey = "ollama";
		model = "llama3";
	} else if (args.bedrock) {
		// Bedrock preset
		provider = "bedrock";
		region = args.region || "us-east-1";
		model = "anthropic.claude-3-5-sonnet-20241022-v2:0";
		// No api_key: Bedrock auths via AWS SigV4.
	} else if (args.anthropic) {
		// Anthropic direct preset (issue #176). Talks to the Anthropic API
		// directly via the @ai-sdk/anthropic driver - no AWS account or Bedrock
		// setup required, just an API key. base_url is left unset so the driver
		// uses the default Anthropic endpoint.
		provider = "anthropic";
		model = "claude-sonnet-4-5";
		apiKey = process.env.ANTHROPIC_API_KEY;

		if (!apiKey) {
			console.log("ANTHROPIC_API_KEY not found in environment.");
		}
	} else if (args.cerebras) {
		// Cerebras preset
		provider = "cerebras";
		baseUrl = "https://api.cerebras.ai/v1";
		model = "llama-4-scout-17b-16e-instruct";
		apiKey = process.env.CEREBRAS_API_KEY;

		if (!apiKey) {
			console.log("CEREBRAS_API_KEY not found in environment.");
		}
	} else if (args.zai) {
		// z.AI preset (subscription-based, prices stay at 0)
		provider = "zai";
		baseUrl = "https://api.z.ai/api/coding/paas/v4";
		model = "glm-4.7";
		apiKey = process.env.ZAI_API_KEY;

		if (!apiKey) {
			console.log("ZAI_API_KEY not found in environment.");
		}
	} else if (args.opencodeGo) {
		// OpenCode Go preset
		provider = "opencode-go";
		baseUrl = "https://opencode.ai/zen/go/v1";
		model = "glm-5.1";
		apiKey = process.env.OPENCODE_API_KEY;

		if (!apiKey) {
			console.log("OPENCODE_API_KEY not found in environment.");
		}
	} else if (args.umans) {
		// umans preset — config-light + self-configuring. The full model lineup,
		// pricing, context windows, and concurrency limit are fetched at
		// runtime, so the config carries only provider + id + api_key + default.
		provider = "umans";
		isUmans = true;
		apiKey = process.env.UMANS_API_KEY;

		if (!apiKey) {
			console.log("UMANS_API_KEY not found in environment.");
		}
	}

	// Generate deterministic UUID for operator
	deterministicUUID(BOUND_NAMESPACE, operatorName);

	// `allowlist` section
	const allowlistConfig = {
		default_web_user: operatorName,
		users: {
			[operatorName]: {
				display_name: operatorName,
			},
		},
	};

	// `models` section
	let modelBackendsConfig: { backends: unknown[]; default: string };
	if (provider === undefined) {
		// --hub or no preset: no local backends. Inference runs on other cluster hosts.
		modelBackendsConfig = { backends: [], default: "" };
	} else if (isUmans) {
		// Config-light umans namespace. NO model/context_window/base_url/
		// pricing — all fetched/derived at runtime. `default` MUST be the
		// namespace id ("umans"), not a concrete model id: a concrete id does
		// not exist at startup and would crash the default-existence check.
		// biome-ignore lint/suspicious/noExplicitAny: config is dynamic
		const umansBackend: any = { id: "umans", provider: "umans" };
		if (apiKey) umansBackend.api_key = apiKey;
		modelBackendsConfig = { backends: [umansBackend], default: "umans" };
	} else {
		// biome-ignore lint/suspicious/noExplicitAny: config is dynamic
		const backendConfig: any = {
			id: provider,
			provider,
			model,
			context_window: 8192,
		};

		if (baseUrl && provider !== "bedrock") {
			backendConfig.base_url = baseUrl;
		}

		if (apiKey) {
			backendConfig.api_key = apiKey;
		}

		if (region) {
			backendConfig.region = region;
		}

		modelBackendsConfig = {
			backends: [backendConfig],
			default: provider,
		};
	}

	// Write the unified config.js: allowlist + models, plus the optional sync / mcp
	// sections when requested. JS (not JSON) so operators can add a
	// `models.backends[].price(turn)` callback later without renaming the file.
	const unifiedConfig: Record<string, unknown> = {
		allowlist: allowlistConfig,
		models: modelBackendsConfig,
	};
	if (args.withSync) {
		unifiedConfig.sync = { hub: "primary-host" };
	}
	if (args.withMcp) {
		unifiedConfig.mcp = { servers: [] };
	}
	writeFileSync(configPath, `export default ${JSON.stringify(unifiedConfig, null, 2)};\n`);

	const sectionNote = [
		"allowlist",
		args.hub
			? "models (empty — hub relays inference to spokes)"
			: provider === undefined
				? "models (empty — no local inference)"
				: "models",
		...(args.withSync ? ["sync (template)"] : []),
		...(args.withMcp ? ["mcp (template)"] : []),
	].join(", ");

	if (args.hub) {
		console.log(`
Hub initialized successfully!

Created:
  - ${configDir}/config.js (sections: ${sectionNote})

Operator: ${operatorName}

Next steps:
  1. Start each host once (bound start) to create its site ID and public key
  2. On each host, read them with: boundctl sync-status and boundctl pubkey
  3. In this host's config.js, add sync: {} and a keyring section that lists each spoke's
     public key under its site ID
  4. On each spoke: set sync.hub to this host's URL and add this hub to its keyring section
  5. Set BIND_HOST=0.0.0.0 so spokes can reach this host, then restart it and each spoke
`);
	} else if (provider === undefined) {
		const clusterStep = args.withSync
			? "Set sync.hub in config.js to the hub's URL and add the hub to the keyring section"
			: "To use models on other hosts instead, add sync and keyring sections that join a cluster";
		console.log(`
Config initialized successfully!

Created:
  - ${configDir}/config.js (sections: ${sectionNote})

Operator: ${operatorName}
Local inference: none

Next steps:
  1. To run models from this host, add a backend to the models section of config.js,
     or rerun init with a preset such as --ollama or --bedrock plus --force (replaces config.js)
  2. ${clusterStep}
  3. Run: bound start
  4. Open http://localhost:3001 in your browser
`);
	} else {
		console.log(`
Config initialized successfully!

Created:
  - ${configDir}/config.js (sections: ${sectionNote})

Operator: ${operatorName}
Provider: ${provider}
${isUmans ? "Model: (self-configuring — lineup fetched at runtime)" : `Model: ${model}`}

Next steps:
  1. Review config.js
  2. Run: bound start
  3. Open http://localhost:3001 in your browser
`);
	}

	if (args.withSync) {
		console.log(`\nSync crypto suite: ${DEFAULT_CRYPTO_SUITE} (sync.crypto_suite; the only suite)`);
		if (args.withPsk) {
			const dataDir = resolveDataDir(configDir);
			const encoded = generateLocalPsk(dataDir);
			console.log(`PSK policy: enabled. Generated ${dataDir}/${LOCAL_PSK_FILE} (mode 0600).`);
			console.log("Add this under psk.peers.<this host's site_id> in the hub's config.{js,json}:");
			console.log(encoded);
			console.log(
				"Both ends must hold the same key; handshakes with the hub fail until it lists this value.",
			);
		} else {
			console.log(
				`PSK policy: disabled (optional). To enable: ${PSK_ENABLE_HINT} (or rerun init with --with-psk on a spoke).`,
			);
		}
	}
}

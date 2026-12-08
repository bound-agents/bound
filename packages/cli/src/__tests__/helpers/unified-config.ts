import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Replace one top-level section of the `config.js` that `bound init` writes.
 * `config.js` shadows legacy standalone files section by section, so tests that
 * customize a section after `runInit` must edit it here rather than writing the
 * legacy `model_backends.js` / `mcp.json` / etc.
 */
export function writeConfigSection(configDir: string, section: string, value: unknown): void {
	const path = join(configDir, "config.js");
	let config: Record<string, unknown> = {};
	if (existsSync(path)) {
		const src = readFileSync(path, "utf-8");
		config = JSON.parse(src.replace(/^export default /, "").replace(/;\s*$/, ""));
	}
	config[section] = value;
	writeFileSync(path, `export default ${JSON.stringify(config, null, 2)};\n`);
}

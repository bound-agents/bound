import { readFileSync } from "node:fs";
import { join } from "node:path";

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse a `.env` file into key/value pairs. Tolerates optional `export `
 * prefixes, single- or double-quoted values, blank lines, and `#` comments.
 */
export function parseDotenv(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (trimmed === "" || trimmed.startsWith("#")) continue;
		const line = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		if (!KEY_RE.test(key)) continue;
		let value = line.slice(eq + 1).trim();
		if (
			(value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
			(value.startsWith("'") && value.endsWith("'") && value.length >= 2)
		) {
			value = value.slice(1, -1);
		}
		out.set(key, value);
	}
	return out;
}

/**
 * Load `<cwd>/.env` into `env` without overwriting already-set keys.
 * Skipped for `bound supervise` and supervised children (`BOUND_SUPERVISED=1`),
 * where `<data_dir>/service.env` is the sole environment source. Silently
 * ignores missing or unreadable files (e.g. EACCES/EPERM) so a user-private
 * `.env` never prevents the CLI from starting.
 */
export function loadDotenvIfReadable(
	cwd: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): void {
	if (args[0] === "supervise" || env.BOUND_SUPERVISED === "1") return;
	let text: string;
	try {
		text = readFileSync(join(cwd, ".env"), "utf-8");
	} catch {
		return;
	}
	for (const [key, value] of parseDotenv(text)) {
		if (typeof env[key] === "string") continue;
		// Plain environment records inherit Object.prototype; __proto__ needs
		// an own data property rather than assignment through its setter.
		if (key === "__proto__") {
			Object.defineProperty(env, key, {
				value,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		} else {
			env[key] = value;
		}
	}
}

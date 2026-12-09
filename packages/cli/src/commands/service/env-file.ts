// `<data_dir>/service.env`: the environment the supervisor layers over the one
// the service manager hands it. Secrets live here instead of in the unit file,
// so the file is written 0600 and a group/world-readable copy is refused.

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { err, ok, type Result } from "@bound/shared";

export type ServiceEnv = ReadonlyMap<string, string>;

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function invalidKey(key: string): string {
	return `invalid environment variable name "${key}" (expected [A-Za-z_][A-Za-z0-9_]*)`;
}

/**
 * Parses `KEY=VALUE` lines. Blank lines and lines starting with `#` are
 * skipped. The value is everything after the first `=`, taken literally: no
 * quote stripping, no `$` expansion, no `export` prefix.
 */
export function parseServiceEnv(text: string): Result<ServiceEnv, string> {
	const env = new Map<string, string>();
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		const eq = line.indexOf("=");
		if (eq === -1) return err(`line ${index + 1}: expected KEY=VALUE`);
		const key = line.slice(0, eq);
		if (!KEY_PATTERN.test(key)) return err(`line ${index + 1}: ${invalidKey(key)}`);
		env.set(key, line.slice(eq + 1));
	}
	return ok(env);
}

/** Renders `env` with keys sorted so the file is deterministic. Throws on a value with a line break. */
export function serializeServiceEnv(env: ServiceEnv): string {
	const keys = [...env.keys()].sort();
	const lines: string[] = [];
	for (const key of keys) {
		if (!KEY_PATTERN.test(key)) throw new Error(invalidKey(key));
		const value = env.get(key) ?? "";
		if (/[\r\n]/.test(value)) throw new Error(`value for ${key} contains a line break`);
		lines.push(`${key}=${value}`);
	}
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * Parses one `--env` argument. `KEY=VALUE` is taken as written; a bare `KEY`
 * copies `processEnv[KEY]`, so a secret never has to appear in argv or shell
 * history.
 */
export function parseEnvAssignment(
	arg: string,
	processEnv: NodeJS.ProcessEnv,
): Result<[string, string], string> {
	const eq = arg.indexOf("=");
	const key = eq === -1 ? arg : arg.slice(0, eq);
	if (!KEY_PATTERN.test(key)) return err(invalidKey(key));
	if (eq !== -1) return ok([key, arg.slice(eq + 1)]);
	const value = processEnv[key];
	if (typeof value !== "string") {
		return err(`--env ${key}: ${key} is not set in the current environment`);
	}
	return ok([key, value]);
}

/** Atomically writes `env` to `path` with mode 0600 (tmp file + rename in the same directory). */
export function writeServiceEnvFile(path: string, env: ServiceEnv): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, serializeServiceEnv(env), { mode: 0o600 });
	// The umask can strip bits from the create mode; set it explicitly.
	chmodSync(tmp, 0o600);
	renameSync(tmp, path);
}

/**
 * Reads `path`. A missing file is an empty environment. On POSIX, a file any
 * group or other user can access is refused rather than read, because it holds
 * secrets.
 */
export function readServiceEnvFile(
	path: string,
	platform: NodeJS.Platform = process.platform,
): Result<ServiceEnv, string> {
	if (!existsSync(path)) return ok(new Map());
	if (platform !== "win32") {
		const mode = statSync(path).mode;
		if ((mode & 0o077) !== 0) {
			const octal = (mode & 0o777).toString(8).padStart(3, "0");
			return err(`${path} has mode ${octal}; it holds secrets, run \`chmod 600 ${path}\``);
		}
	}
	const parsed = parseServiceEnv(readFileSync(path, "utf-8"));
	return parsed.ok ? parsed : err(`${path}: ${parsed.error}`);
}

// `<data_dir>/service.env`: the environment the supervisor layers over the one
// the service manager hands it. Secrets live here instead of in the unit file,
// so the file is written 0600 and a group/world-readable copy is refused.

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import {
	err,
	ok,
	type Result,
	SERVICE_ENV_OPERATIONAL_KEYS,
	type ServiceEnvOperationalKey,
} from "@bound/shared";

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
 * history. When a bare `KEY` is unset, the error names both ways to supply it,
 * and, if `existing` (the current `service.env`) already holds `KEY`, says that
 * omitting the flag keeps that value. The existing value is never echoed.
 */
export function parseEnvAssignment(
	arg: string,
	processEnv: NodeJS.ProcessEnv,
	existing?: ServiceEnv,
): Result<[string, string], string> {
	const eq = arg.indexOf("=");
	const key = eq === -1 ? arg : arg.slice(0, eq);
	if (!KEY_PATTERN.test(key)) return err(invalidKey(key));
	if (eq !== -1) return ok([key, arg.slice(eq + 1)]);
	const value = processEnv[key];
	if (typeof value !== "string") {
		const kept = existing?.has(key)
			? ` (service.env already sets ${key}; omit --env ${key} to keep that value)`
			: "";
		return err(
			`--env ${key}: ${key} is not set in the current environment; pass --env ${key}=<value> or export ${key} first${kept}`,
		);
	}
	return ok([key, value]);
}

/**
 * Atomically writes `env` to `path` with mode 0600 (tmp file + rename in the same
 * directory). On Windows, where the mode restricts nothing, `restrictedTmp` names
 * an existing empty file whose access list is already limited; it becomes `path`.
 */
export function writeServiceEnvFile(path: string, env: ServiceEnv, restrictedTmp?: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = restrictedTmp ?? `${path}.tmp`;
	try {
		// r+ never creates: a missing restricted file fails instead of getting inherited access.
		writeFileSync(tmp, serializeServiceEnv(env), {
			mode: 0o600,
			flag: restrictedTmp ? "r+" : "w",
		});
		// The umask can strip bits from the create mode; set it explicitly.
		chmodSync(tmp, 0o600);
		renameSync(tmp, path);
	} catch (error) {
		if (restrictedTmp) rmSync(restrictedTmp, { force: true });
		throw error;
	}
}

/**
 * Temporary files {@link writeServiceEnvFile} and the Windows install leave next
 * to `path` when a crash lands between write and rename (#903): `<name>.tmp`
 * and `<name>.<8 lowercase hex>.tmp`. Only regular files count; a link or
 * directory under one of those names is not ours and is never followed.
 */
function listServiceEnvTempFiles(path: string): string[] {
	const dir = dirname(path);
	const name = basename(path);
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const found: string[] = [];
	for (const entry of entries) {
		if (!entry.startsWith(`${name}.`)) continue;
		const rest = entry.slice(name.length);
		if (rest !== ".tmp" && !/^\.[0-9a-f]{8}\.tmp$/.test(rest)) continue;
		const full = join(dir, entry);
		try {
			if (lstatSync(full).isFile()) found.push(full);
		} catch {
			// Gone since the listing.
		}
	}
	return found.sort();
}

/** Deletes {@link listServiceEnvTempFiles}; returns the paths removed. */
export function removeServiceEnvTempFiles(path: string): string[] {
	const removed: string[] = [];
	for (const tmp of listServiceEnvTempFiles(path)) {
		try {
			unlinkSync(tmp);
			removed.push(tmp);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return removed;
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

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/** What each operational key accepts; mirrors the parser that reads it at startup. */
const OPERATIONAL_VALUES: Record<
	ServiceEnvOperationalKey,
	{ readonly accepts: (value: string) => boolean; readonly expected: string }
> = {
	BOUND_MEMORY_LOG_MS: {
		accepts: (v) => POSITIVE_INTEGER.test(v),
		expected: "a positive integer of milliseconds",
	},
	BOUND_HEAP_SNAPSHOT_RSS_MB: {
		accepts: (v) => POSITIVE_INTEGER.test(v),
		expected: "a positive integer of megabytes",
	},
	BOUND_HEAP_SNAPSHOT_DIR: {
		accepts: (v) => v.trim() === v && v !== "" && (posix.isAbsolute(v) || win32.isAbsolute(v)),
		expected: "an absolute directory path",
	},
	BOUND_LOG_MAX_SIZE: {
		accepts: (v) => /^\d+\s*[kmg]?i?b?$/i.test(v),
		expected: "a size in bytes or with a k, m, or g suffix (0 turns rotation off)",
	},
};

function isOperationalKey(key: string): key is ServiceEnvOperationalKey {
	return (SERVICE_ENV_OPERATIONAL_KEYS as readonly string[]).includes(key);
}

// Fixed text: a key outside the allowlist may be a pasted secret (a `ghp_…`
// token is a valid variable name), so it is never echoed back.
const NOT_OPERATIONAL = `an entry names a variable the daemon may not change (allowed: ${SERVICE_ENV_OPERATIONAL_KEYS.join(", ")}); set anything else with \`bound service install --env\``;

export interface OperationalEnvPlan {
	readonly set: ReadonlyMap<ServiceEnvOperationalKey, string>;
	readonly unset: readonly ServiceEnvOperationalKey[];
}

/**
 * Validates a daemon-side `service.env` change (#654): every key must be in
 * {@link SERVICE_ENV_OPERATIONAL_KEYS}, each value must parse the way the
 * daemon reads it, and no key may appear twice. Error text names allowlisted
 * keys only, never values or other input, because a caller may paste a secret
 * into either list.
 */
export function planOperationalEnvChange(change: {
	readonly set: readonly string[];
	readonly unset: readonly string[];
}): Result<OperationalEnvPlan, string> {
	if (change.set.length === 0 && change.unset.length === 0) {
		return err("nothing to change: pass set (KEY=VALUE entries) or unset (keys)");
	}
	const set = new Map<ServiceEnvOperationalKey, string>();
	const unset: ServiceEnvOperationalKey[] = [];
	const seen = new Set<string>();
	for (const entry of change.set) {
		const eq = entry.indexOf("=");
		if (eq === -1) {
			return err(
				isOperationalKey(entry)
					? `set entry ${entry} needs a value (KEY=VALUE)`
					: "set entries must be KEY=VALUE with an allowlisted key",
			);
		}
		const key = entry.slice(0, eq);
		const value = entry.slice(eq + 1);
		if (!isOperationalKey(key)) return err(NOT_OPERATIONAL);
		if (seen.has(key)) return err(`${key} appears more than once`);
		seen.add(key);
		const rule = OPERATIONAL_VALUES[key];
		if (/[\r\n]/.test(value) || !rule.accepts(value)) {
			return err(`${key} must be ${rule.expected}`);
		}
		set.set(key, value);
	}
	for (const key of change.unset) {
		if (!isOperationalKey(key)) return err(NOT_OPERATIONAL);
		if (seen.has(key)) return err(`${key} appears more than once`);
		seen.add(key);
		unset.push(key);
	}
	return ok({ set, unset });
}

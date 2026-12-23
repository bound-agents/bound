/**
 * Uploaded bundles for BMS-jailed MCP servers (#589): a generic `.zip`
 * archive (including `.mcpb` desktop-extension bundles, which are zips with a
 * `manifest.json`) unpacked under `/home/user/mcp-servers/<name>/`.
 *
 * The ZIP reader exposes central-directory metadata so bundles can reject
 * symlinks and special files and bound inflated sizes before decompression.
 */
import { type BmsMcpRuntime, bmsMcpRuntimeInputSchema } from "@bound/shared";
import { openZipArchive } from "./zip-archive";

export interface BmsBundleLimits {
	/** Largest accepted archive, in bytes. */
	maxArchiveBytes: number;
	/** Largest total extracted size, in bytes. */
	maxTotalBytes: number;
	/** Largest single extracted file, in bytes. */
	maxFileBytes: number;
	/** Most entries (files and directories) the archive may hold. */
	maxEntries: number;
}

export const DEFAULT_BMS_BUNDLE_LIMITS: BmsBundleLimits = {
	maxArchiveBytes: 25 * 1024 * 1024,
	maxTotalBytes: 50 * 1024 * 1024,
	maxFileBytes: 10 * 1024 * 1024,
	maxEntries: 5000,
};

/** A rejected archive; `message` is operator-facing. */
export class BmsBundleError extends Error {
	override name = "BmsBundleError";
}

export interface BmsBundleFile {
	/** Path relative to the server directory, `/`-separated. */
	path: string;
	data: Uint8Array;
}

/** Launch settings a bundle's `manifest.json` proposes. */
export interface BmsBundleManifestDefaults {
	name?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	runtimes?: BmsMcpRuntime[];
}

/** What a bundle's `manifest.json` proposes for one install directory. */
interface BmsBundleManifestResult {
	/** Null when the bundle has no usable `manifest.json`. */
	manifest: BmsBundleManifestDefaults | null;
	warnings: string[];
}

export interface BmsBundle {
	files: BmsBundleFile[];
	totalBytes: number;
	/** The single top-level directory removed from every path, or null. */
	strippedPrefix: string | null;
	/** Launch defaults with `${__dirname}` resolved to `installDir`. */
	manifestFor(installDir: string): BmsBundleManifestResult;
}

const UNIX_HOST = 3;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

/** Entries macOS Finder adds to archives; never part of a server. */
function isFinderJunk(path: string): boolean {
	return path === "__MACOSX/" || path.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(path);
}

/** Reject paths that could escape the server directory. */
function assertSafeEntryPath(path: string): void {
	const bad = (reason: string): never => {
		throw new BmsBundleError(`Unsafe path in archive (${reason}): ${JSON.stringify(path)}`);
	};
	if (path.length === 0) bad("empty name");
	if (path.length > 1024) bad("name too long");
	if (path.includes("\0")) bad("NUL byte");
	if (path.includes("\\")) bad("backslash");
	if (path.startsWith("/")) bad("absolute path");
	if (/^[A-Za-z]:/.test(path)) bad("drive letter");
	const segments = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
	for (const segment of segments) {
		if (segment === "") bad("empty segment");
		if (segment === "." || segment === "..") bad("dot segment");
	}
}

/** Every regular file in `bytes`, validated against `limits`. Directory entries are dropped. */
export function readBmsBundleArchive(
	bytes: Uint8Array,
	limits: BmsBundleLimits = DEFAULT_BMS_BUNDLE_LIMITS,
): BmsBundleFile[] {
	if (bytes.byteLength > limits.maxArchiveBytes) {
		throw new BmsBundleError(`Archive is larger than ${formatMiB(limits.maxArchiveBytes)}`);
	}
	try {
		const archive = openZipArchive(bytes, (count) => {
			if (count > limits.maxEntries) {
				throw new BmsBundleError(`Archive has ${count} entries; the limit is ${limits.maxEntries}`);
			}
		});
		let total = 0;
		const seen = new Set<string>();
		const files = [];
		for (const entry of archive.entries()) {
			const { path, madeBy, flags, method, externalAttrs, size } = entry;
			if (isFinderJunk(path)) continue;
			assertSafeEntryPath(path);
			if (flags & 1) throw new BmsBundleError(`Encrypted entries are not supported: ${path}`);
			const mode = madeBy >> 8 === UNIX_HOST ? (externalAttrs >>> 16) & S_IFMT : 0;
			if (mode === S_IFLNK) throw new BmsBundleError(`Symlinks are not allowed: ${path}`);
			if (mode !== 0 && mode !== S_IFREG && mode !== S_IFDIR) {
				throw new BmsBundleError(`Special files are not allowed: ${path}`);
			}
			if (path.endsWith("/") || mode === S_IFDIR) continue;
			if (method !== 0 && method !== 8) {
				throw new BmsBundleError(`Unsupported compression method ${method}: ${path}`);
			}
			if (size > limits.maxFileBytes) {
				throw new BmsBundleError(
					`${path} is larger than the ${formatMiB(limits.maxFileBytes)} per-file limit`,
				);
			}
			total += size;
			if (total > limits.maxTotalBytes) {
				throw new BmsBundleError(
					`Archive extracts to more than ${formatMiB(limits.maxTotalBytes)}`,
				);
			}
			if (seen.has(path)) throw new BmsBundleError(`Duplicate entry: ${path}`);
			seen.add(path);
			files.push(entry);
		}
		return files.map((entry) => ({ path: entry.path, data: archive.read(entry) }));
	} catch (error) {
		if (error instanceof BmsBundleError) throw error;
		throw new BmsBundleError(error instanceof Error ? error.message : String(error));
	}
}

function formatMiB(bytes: number): string {
	const mib = bytes / (1024 * 1024);
	return mib >= 1 ? `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB` : `${bytes} bytes`;
}

/** Strip one top-level directory when every file sits under it. */
function stripWrapperDirectory(files: BmsBundleFile[]): {
	files: BmsBundleFile[];
	prefix: string | null;
} {
	if (files.length === 0) return { files, prefix: null };
	const first = files[0]?.path.split("/")[0];
	const wrapped = first !== undefined && files.every((file) => file.path.startsWith(`${first}/`));
	if (!wrapped) return { files, prefix: null };
	const cut = first.length + 1;
	return { files: files.map((file) => ({ ...file, path: file.path.slice(cut) })), prefix: first };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER = /\$\{([^}]+)\}/g;

/** Replace `${__dirname}` with the install directory; note any other placeholder. */
function substitute(value: string, installDir: string, unresolved: Set<string>): string {
	return value.replace(PLACEHOLDER, (match, key: string) => {
		if (key === "__dirname") return installDir;
		unresolved.add(match);
		return match;
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Launch defaults from a `manifest.json`: MCPB (`server.mcp_config`, or
 * `server.type: "node" | "python"` plus `server.entry_point`) or the minimal
 * `{ command, args, env, runtimes }` form. A manifest never chooses network access.
 */
export function parseBmsBundleManifest(
	text: string,
	installDir: string,
	warnings: string[],
): BmsBundleManifestDefaults | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		warnings.push("manifest.json is not valid JSON; it was ignored");
		return null;
	}
	if (!isRecord(raw)) {
		warnings.push("manifest.json is not a JSON object; it was ignored");
		return null;
	}
	const unresolved = new Set<string>();
	const out: BmsBundleManifestDefaults = {};
	if (typeof raw.name === "string" && raw.name.trim() !== "") out.name = raw.name.trim();

	const server = isRecord(raw.server) ? raw.server : undefined;
	const launch = server && isRecord(server.mcp_config) ? server.mcp_config : server ? null : raw;
	const runtimeInput = launch?.runtimes === undefined ? raw.runtimes : launch.runtimes;
	if (runtimeInput !== undefined) {
		const runtimes = bmsMcpRuntimeInputSchema.safeParse(runtimeInput);
		if (!runtimes.success) {
			throw new BmsBundleError(
				`Invalid manifest.json runtimes: ${runtimes.error.issues[0]?.message}`,
			);
		}
		out.runtimes = runtimes.data;
	}
	if (launch) {
		if (typeof launch.command === "string" && launch.command !== "") {
			out.command = substitute(launch.command, installDir, unresolved);
		}
		if (Array.isArray(launch.args)) {
			out.args = launch.args
				.filter((arg): arg is string => typeof arg === "string")
				.map((arg) => substitute(arg, installDir, unresolved));
		}
		if (isRecord(launch.env)) {
			const env: Record<string, string> = {};
			for (const [key, value] of Object.entries(launch.env)) {
				if (!ENV_NAME.test(key) || typeof value !== "string") {
					warnings.push(`manifest.json env entry ${JSON.stringify(key)} was skipped`);
					continue;
				}
				env[key] = substitute(value, installDir, unresolved);
			}
			if (Object.keys(env).length > 0) out.env = env;
		}
	} else if (server && typeof server.entry_point === "string") {
		const entry = `${installDir}/${server.entry_point.replace(/^\.?\/+/, "")}`;
		if (server.type === "node") {
			out.command = "node";
			out.args = [entry];
		} else if (server.type === "python") {
			out.command = "python3";
			out.args = [entry];
		} else if (server.type === "binary") {
			out.command = entry;
		}
	}
	if (unresolved.size > 0) {
		warnings.push(
			`manifest.json uses placeholders Bound does not fill: ${[...unresolved].join(", ")}`,
		);
	}
	return out;
}

/**
 * Read an uploaded archive into the files a server directory holds, with the
 * wrapper directory stripped. The root `manifest.json` (when present) turns
 * into launch defaults through {@link BmsBundle.manifestFor}.
 */
export function loadBmsBundle(
	bytes: Uint8Array,
	limits: BmsBundleLimits = DEFAULT_BMS_BUNDLE_LIMITS,
): BmsBundle {
	const { files, prefix } = stripWrapperDirectory(readBmsBundleArchive(bytes, limits));
	if (files.length === 0) throw new BmsBundleError("Archive contains no files");
	const manifestFile = files.find((file) => file.path === "manifest.json");
	const manifestText = manifestFile ? new TextDecoder().decode(manifestFile.data) : null;
	return {
		files,
		totalBytes: files.reduce((sum, file) => sum + file.data.byteLength, 0),
		strippedPrefix: prefix,
		manifestFor(installDir) {
			const warnings: string[] = [];
			const manifest =
				manifestText === null ? null : parseBmsBundleManifest(manifestText, installDir, warnings);
			return { manifest, warnings };
		},
	};
}

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { checkDbRead, checkDbWrite } from "./db-guard";
import { formatProvenance } from "./provenance";
import {
	DISABLED_SANDBOX,
	guardReadTarget,
	guardWriteTarget,
	type ResolvedSandboxConfig,
} from "./sandbox-policy";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

// "satellite" is the Boundless Satellite Station -- the host disk where
// boundless runs. "main" is the Bound Main Station -- the virtualized VFS
// that bound owns. The legacy "host"/"sandbox" spelling (#180) is normalized
// on the way in so replayed tool calls from older threads still resolve.
type Filesystem = "main" | "satellite";

interface CopyArgs {
	source?: unknown;
	source_path?: unknown;
	target?: unknown;
	target_path?: unknown;
}

/** Normalize the param value to a station name, accepting the legacy "host"/"sandbox" spelling. */
function normalizeFilesystem(v: unknown): Filesystem | undefined {
	if (v === "satellite" || v === "host") return "satellite";
	if (v === "main" || v === "sandbox") return "main";
	return undefined;
}

function errorResult(provenance: ToolResult["content"][number], message: string): ToolResult {
	return {
		content: [provenance, { type: "text", text: message }],
		isError: true,
	};
}

/**
 * Resolve a host-side path: absolute paths used as-is, relative paths
 * resolve against the boundless CWD (same convention as the other
 * boundless_* tools so passengers don't have to remember different rules
 * per tool).
 */
function resolveHostPath(p: string, cwd: string): string {
	return isAbsolute(p) ? p : resolve(cwd, p);
}

/**
 * Read raw bytes from the source filesystem. Sandbox reads round-trip
 * through bound's `/api/sandbox/file` HTTP endpoint, which is the whole
 * point of the tool — bytes flow direct between filesystems instead of
 * being scribbled through LLM tool_call/tool_result messages.
 */
async function readSource(
	fs: Filesystem,
	path: string,
	cwd: string,
	boundUrl: string,
): Promise<{ bytes: Buffer } | { error: string; status: "not_found" | "is_dir" | "other" }> {
	if (fs === "satellite") {
		try {
			const resolved = resolveHostPath(path, cwd);
			return { bytes: readFileSync(resolved) };
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			if (e?.code === "ENOENT") {
				return { error: `satellite source not found: ${path}`, status: "not_found" };
			}
			if (e?.code === "EISDIR") {
				return { error: `satellite source is a directory: ${path}`, status: "is_dir" };
			}
			return {
				error: `satellite source read failed: ${e?.message ?? String(err)}`,
				status: "other",
			};
		}
	}

	// main (the bound VFS)
	const url = `${boundUrl.replace(/\/$/, "")}/api/sandbox/file?path=${encodeURIComponent(path)}`;
	let res: Response;
	try {
		res = await fetch(url);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { error: `main source request failed: ${msg}`, status: "other" };
	}

	if (res.status === 404) {
		return { error: `main source not found: ${path}`, status: "not_found" };
	}
	if (!res.ok) {
		let detail = "";
		try {
			detail = await res.text();
		} catch {
			// noop — best effort
		}
		const trimmed = detail.length > 200 ? `${detail.slice(0, 200)}...` : detail;
		return {
			error: `main source read failed (HTTP ${res.status}): ${trimmed}`,
			status: res.status === 400 ? "is_dir" : "other",
		};
	}

	const arrayBuffer = await res.arrayBuffer();
	return { bytes: Buffer.from(arrayBuffer) };
}

/**
 * Write raw bytes to the target filesystem. Host writes create parent
 * directories on the way (matching boundless_write); sandbox writes go
 * over `/api/sandbox/file` PUT and let the sandbox MountableFs handle
 * directory semantics.
 */
async function writeTarget(
	fs: Filesystem,
	path: string,
	cwd: string,
	boundUrl: string,
	bytes: Buffer,
): Promise<{ bytesWritten: number } | { error: string }> {
	if (fs === "satellite") {
		try {
			const resolved = resolveHostPath(path, cwd);
			mkdirSync(dirname(resolved), { recursive: true });
			writeFileSync(resolved, bytes);
			return { bytesWritten: bytes.byteLength };
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			return { error: `satellite target write failed: ${e?.message ?? String(err)}` };
		}
	}

	// main (the bound VFS)
	const url = `${boundUrl.replace(/\/$/, "")}/api/sandbox/file?path=${encodeURIComponent(path)}`;
	let res: Response;
	try {
		// Wrap bytes in a Blob — Bun's fetch typings narrow BodyInit such
		// that a bare `Buffer` / `Uint8Array` doesn't pass at compile time
		// (ArrayBufferLike vs ArrayBuffer mismatch), even though both work
		// at runtime. Copy into a fresh ArrayBuffer to satisfy BlobPart.
		const ab = new ArrayBuffer(bytes.byteLength);
		new Uint8Array(ab).set(bytes);
		const body = new Blob([ab], { type: "application/octet-stream" });
		res = await fetch(url, {
			method: "PUT",
			body,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { error: `main target request failed: ${msg}` };
	}

	if (!res.ok) {
		let detail = "";
		try {
			detail = await res.text();
		} catch {
			// noop — best effort
		}
		const trimmed = detail.length > 200 ? `${detail.slice(0, 200)}...` : detail;
		return { error: `main target write failed (HTTP ${res.status}): ${trimmed}` };
	}

	return { bytesWritten: bytes.byteLength };
}

export interface CopyToolDeps {
	hostname: string;
	/** Bound daemon base URL, used for sandbox-side reads/writes. */
	boundUrl: string;
	/**
	 * Sandbox config. When enabled, host-side write targets are confined to the
	 * deny-writes-only writable set (same guard as boundless_write/edit). The
	 * sandbox-VFS target is out of scope — it round-trips through bound's HTTP
	 * API, which owns its own containment. Defaults to disabled (no guard).
	 */
	sandbox?: ResolvedSandboxConfig;
}

export function createCopyTool(deps: CopyToolDeps): ToolHandler {
	return async (args, _signal, cwd, context) => {
		return copyToolImpl(deps, args as CopyArgs, cwd, context?.sandbox ?? deps.sandbox);
	};
}

async function copyToolImpl(
	deps: CopyToolDeps,
	args: CopyArgs,
	cwd: string,
	sandbox: ResolvedSandboxConfig | undefined,
): Promise<ToolResult> {
	const provenance = formatProvenance(deps.hostname, cwd, TOOL_NAMES.copy);

	// Argument validation
	const source = normalizeFilesystem(args.source);
	if (!source) {
		return errorResult(provenance, 'Error: source is required and must be "main" or "satellite"');
	}
	const target = normalizeFilesystem(args.target);
	if (!target) {
		return errorResult(provenance, 'Error: target is required and must be "main" or "satellite"');
	}
	if (typeof args.source_path !== "string" || args.source_path.length === 0) {
		return errorResult(provenance, "Error: source_path is required and must be a non-empty string");
	}
	if (typeof args.target_path !== "string" || args.target_path.length === 0) {
		return errorResult(provenance, "Error: target_path is required and must be a non-empty string");
	}

	const sourcePath: string = args.source_path;
	const targetPath: string = args.target_path;

	// System-DB guard (#207): a satellite-target copy onto the bound database
	// is a direct write that bypasses soft-deletion and sync triggers — block.
	// A satellite-source copy OF the database is a read; advise toward `query`
	// below without blocking.
	if (target === "satellite") {
		const dbDenied = checkDbWrite(TOOL_NAMES.copy, targetPath, cwd);
		if (dbDenied) {
			return errorResult(provenance, dbDenied);
		}
	}
	const dbNote = source === "satellite" ? checkDbRead(sourcePath, cwd) : null;

	// Strict profile (#470): a satellite-source copy is a host read; refuse a
	// credential store before its bytes leave the host.
	if (source === "satellite") {
		const readDenied = guardReadTarget(
			"boundless_copy",
			sourcePath,
			cwd,
			sandbox ?? DISABLED_SANDBOX,
		);
		if (readDenied) return errorResult(provenance, readDenied);
	}

	const readResult = await readSource(source, sourcePath, cwd, deps.boundUrl);
	if ("error" in readResult) {
		return errorResult(provenance, `Error: ${readResult.error}`);
	}

	// The main (VFS) target round-trips through bound's HTTP API, which owns its
	// own containment; only satellite writes need the in-process guard.
	if (target === "satellite") {
		const writeDenied = guardWriteTarget(
			"boundless_copy",
			targetPath,
			cwd,
			sandbox ?? DISABLED_SANDBOX,
		);
		if (writeDenied) return errorResult(provenance, writeDenied);
	}

	const writeResult = await writeTarget(target, targetPath, cwd, deps.boundUrl, readResult.bytes);
	if ("error" in writeResult) {
		return errorResult(provenance, `Error: ${writeResult.error}`);
	}

	const blocks: ToolResult["content"] = [provenance];
	if (dbNote) blocks.push({ type: "text", text: dbNote });
	blocks.push({
		type: "text",
		text: `Copied ${writeResult.bytesWritten} bytes from ${source}:${sourcePath} to ${target}:${targetPath}`,
	});
	return { content: blocks };
}

import { posix } from "node:path";
import type { ContentBlock, ToolDefinition } from "@bound/llm";
import type { IFileSystem } from "@bound/sandbox";
import {
	applyHashlineEdits,
	computeLineHash,
	findSymbols,
	formatCodeIntelResults,
	formatSearchResults,
	formatSourceStructure,
	isLikelyBinary,
	queryStructure,
	type SearchFileInput,
	searchFiles,
	shouldSearchPath,
} from "@bound/shared";
import { z } from "zod";
import { parseToolInput, zodToToolParams } from "./tools/tool-schema";

type BuiltInToolResult = string | ContentBlock[];

export interface BuiltInTool {
	toolDefinition: ToolDefinition;
	execute: (input: Record<string, unknown>) => Promise<BuiltInToolResult>;
}

const MAX_LINES = 2000;
const MAX_BYTES = 50_000;
const BINARY_CHECK_BYTES = 8192;

// ─── Zod schemas ────────────────────────────────────────────────────

const DEFAULT_VFS_CWD = "/home/user";

const cwdField = z
	.string()
	.optional()
	.describe(
		"Sandbox VFS directory that relative paths resolve against (defaults to /home/user). Pass this instead of repeating a long directory prefix.",
	);

const readSchema = z.object({
	path: z
		.string()
		.optional()
		.describe(
			"Sandbox VFS path to read (POSIX-style; relative paths resolve against cwd; not a host path). Required unless paths is given.",
		),
	paths: z
		.array(z.string())
		.optional()
		.describe(
			"Several sandbox VFS paths to read in one call; each file renders as its own `=== path ===` section with the same per-file caps.",
		),
	cwd: cwdField,
	offset: z
		.number()
		.int()
		.optional()
		.describe(
			"1-based line number to start reading from (defaults to 1; omit unless paging a truncated file).",
		),
	limit: z
		.number()
		.int()
		.optional()
		.describe(
			"Maximum number of lines to return (defaults to 2000; omit to read the whole file up to the cap).",
		),
});

const readStructureSchema = z.object({
	path: z
		.string()
		.describe(
			"Sandbox VFS path to inspect (POSIX-style; relative paths resolve against cwd; not a host path).",
		),
	cwd: cwdField,
});

const writeSchema = z.object({
	path: z
		.string()
		.describe(
			"Sandbox VFS path to write (POSIX-style, e.g. /home/user/notes.md; relative paths resolve against cwd; not a host path).",
		),
	cwd: cwdField,
	content: z.string().describe("File content, UTF-8 text."),
});

const editSchema = z.object({
	path: z
		.string()
		.describe(
			"Sandbox VFS path to edit (POSIX-style; relative paths resolve against cwd; not a host path).",
		),
	cwd: cwdField,
	edits: z
		.array(
			z.object({
				start: z
					.string()
					.describe('Anchor of the first line to replace, as "LINE:HASH" from a prior read.'),
				end: z
					.string()
					.describe("Anchor of the last line to replace (same as start for a single line)."),
				content: z
					.string()
					.describe("Replacement text for the range; multi-line via \\n, empty string deletes."),
			}),
		)
		.describe(
			"Edits to apply atomically. Line ranges must not overlap; batch every planned change to this file into a single edits array.",
		),
});

const searchSchema = z.object({
	pattern: z
		.string()
		.describe(
			"Pattern to search for. Interpreted as a JavaScript regular expression unless fixed_strings is set.",
		),
	path: z
		.string()
		.optional()
		.describe(
			"Optional VFS path prefix to scope the search to (relative paths resolve against cwd). Defaults to cwd when cwd is given, else the whole filesystem.",
		),
	paths: z
		.array(z.string())
		.optional()
		.describe(
			"Several VFS path prefixes or files to search in one call; matches the union of path and paths.",
		),
	cwd: cwdField,
	case_insensitive: z.boolean().optional().describe("Match case-insensitively (default false)."),
	fixed_strings: z
		.boolean()
		.optional()
		.describe("Treat the pattern as a literal string rather than a regex (default false)."),
});

const scopePathField = z
	.string()
	.optional()
	.describe(
		"Optional VFS directory or file to scope the scan to (relative paths resolve against cwd). Defaults to cwd when cwd is given, else the whole filesystem.",
	);

const scopePathsField = z
	.array(z.string())
	.optional()
	.describe(
		"Several VFS directories or files to scan in one call; matches the union of path and paths.",
	);

const maxResultsField = z
	.number()
	.min(1)
	.optional()
	.describe(
		"Maximum hits to return (default 200; must be >= 1). Output is still bounded by the universal tool-result size cap.",
	);

const findSymbolSchema = z.object({
	symbol: z.string().min(1).describe("Identifier to find (exact match by default)."),
	path: scopePathField,
	paths: scopePathsField,
	cwd: cwdField,
	kind: z
		.enum(["all", "definition", "reference"])
		.optional()
		.describe('Which hits to return (default "all").'),
	case_insensitive: z
		.boolean()
		.optional()
		.describe("Match the symbol case-insensitively (default false)."),
	prefix: z
		.boolean()
		.optional()
		.describe("Match identifiers that start with symbol (default false)."),
	max_results: maxResultsField,
});

const astQuerySchema = z.object({
	query: z
		.string()
		.min(1)
		.describe("Preset name, node type(s), or tree-sitter S-expression query."),
	path: scopePathField,
	paths: scopePathsField,
	cwd: cwdField,
	language: z
		.string()
		.optional()
		.describe(
			"Restrict to one language: typescript, tsx, javascript, python, go, rust, ruby, java, kotlin, c, cpp, swift, bash.",
		),
	max_results: maxResultsField,
});

/** Skip individual files larger than this to avoid pulling huge blobs into memory. */
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;

// ─── Error classification ───────────────────────────────────────────

function isExpectedFsError(err: unknown, code: string): err is Error & { code?: string } {
	if (!(err instanceof Error)) return false;
	const e = err as Error & { code?: string };
	return e.code === code || e.message.startsWith(`${code}:`);
}

// ─── Unified diff ───────────────────────────────────────────────────

function unifiedDiff(path: string, oldText: string, newText: string): string {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");

	const hunks: string[] = [];
	hunks.push(`--- ${path}`);
	hunks.push(`+++ ${path}`);

	// Simple LCS-based diff with context
	const CONTEXT = 3;

	// Build edit script via Myers-like approach (simplified O(n*m))
	type Change = { type: "keep" | "del" | "add"; line: string };
	const changes: Change[] = [];

	// LCS table
	const m = oldLines.length;
	const n = newLines.length;
	const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			if (oldLines[i] === newLines[j]) {
				dp[i][j] = dp[i + 1][j + 1] + 1;
			} else {
				dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
			}
		}
	}

	let i = 0;
	let j = 0;
	while (i < m || j < n) {
		if (i < m && j < n && oldLines[i] === newLines[j]) {
			changes.push({ type: "keep", line: oldLines[i] });
			i++;
			j++;
		} else if (j < n && (i >= m || dp[i][j + 1] >= dp[i + 1][j])) {
			changes.push({ type: "add", line: newLines[j] });
			j++;
		} else {
			changes.push({ type: "del", line: oldLines[i] });
			i++;
		}
	}

	// Group changes into hunks with context
	let ci = 0;
	while (ci < changes.length) {
		// Find next changed line
		while (ci < changes.length && changes[ci].type === "keep") ci++;
		if (ci >= changes.length) break;

		const hunkStart = Math.max(0, ci - CONTEXT);
		// Find end of this change group (include context between nearby changes)
		let hunkEnd = ci;
		while (hunkEnd < changes.length) {
			if (changes[hunkEnd].type !== "keep") {
				hunkEnd++;
				continue;
			}
			// Check if there's another change within context distance
			let nextChange = hunkEnd;
			while (nextChange < changes.length && changes[nextChange].type === "keep") nextChange++;
			if (nextChange < changes.length && nextChange - hunkEnd <= CONTEXT * 2) {
				hunkEnd = nextChange + 1;
			} else {
				break;
			}
		}
		hunkEnd = Math.min(changes.length, hunkEnd + CONTEXT);

		// Compute line numbers
		let oldStart = 1;
		let newStart = 1;
		for (let k = 0; k < hunkStart; k++) {
			if (changes[k].type === "keep" || changes[k].type === "del") oldStart++;
			if (changes[k].type === "keep" || changes[k].type === "add") newStart++;
		}

		let oldCount = 0;
		let newCount = 0;
		const hunkLines: string[] = [];
		for (let k = hunkStart; k < hunkEnd; k++) {
			const c = changes[k];
			if (c.type === "keep") {
				hunkLines.push(` ${c.line}`);
				oldCount++;
				newCount++;
			} else if (c.type === "del") {
				hunkLines.push(`-${c.line}`);
				oldCount++;
			} else {
				hunkLines.push(`+${c.line}`);
				newCount++;
			}
		}

		hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
		hunks.push(...hunkLines);
		ci = hunkEnd;
	}

	return hunks.join("\n");
}

// ─── Image detection ────────────────────────────────────────────────

/**
 * Detect image type from magic bytes in a binary string.
 * Returns the media type if recognized, undefined otherwise.
 */
function detectImageMagicBytes(raw: string): string | undefined {
	if (raw.length < 4) return undefined;

	const b0 = raw.charCodeAt(0);
	const b1 = raw.charCodeAt(1);
	const b2 = raw.charCodeAt(2);
	const b3 = raw.charCodeAt(3);

	// PNG: 89 50 4E 47
	if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return "image/png";
	// JPEG: FF D8 FF
	if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return "image/jpeg";
	// GIF: 47 49 46 38
	if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return "image/gif";
	// WebP: RIFF....WEBP
	if (
		raw.length >= 12 &&
		b0 === 0x52 &&
		b1 === 0x49 &&
		b2 === 0x46 &&
		b3 === 0x46 &&
		raw.charCodeAt(8) === 0x57 &&
		raw.charCodeAt(9) === 0x45 &&
		raw.charCodeAt(10) === 0x42 &&
		raw.charCodeAt(11) === 0x50
	) {
		return "image/webp";
	}

	return undefined;
}

/**
 * Recognize an image among NUL-bearing VFS content and base64 its exact bytes.
 * The VFS stores raw bytes (hydrated uploads, guest writes, sandbox PUTs), so
 * the bytes are checked first; a default UTF-8 decode of a real image turns
 * its high bytes into U+FFFD. Content that decodes cleanly as UTF-8 was
 * written as a latin1 binary string under the default encoding, so its
 * one-char-per-byte decoded form carries the image bytes instead.
 */
async function readVfsImage(
	fs: IFileSystem,
	path: string,
	raw: string,
): Promise<{ imageType: string; base64Data: string } | undefined> {
	if (raw.includes("\uFFFD")) {
		const bytes = Buffer.from(await fs.readFileBuffer(path));
		const imageType = detectImageMagicBytes(bytes.subarray(0, 12).toString("latin1"));
		return imageType ? { imageType, base64Data: bytes.toString("base64") } : undefined;
	}
	const imageType = detectImageMagicBytes(raw);
	return imageType
		? { imageType, base64Data: Buffer.from(raw, "binary").toString("base64") }
		: undefined;
}

// ─── Tool implementations ───────────────────────────────────────────

// ─── Host-path guard ────────────────────────────────────────────────

/** Matches Windows drive-letter paths: "C:\...", "C:/...", and slash-prefixed "/C:\...". */
const DRIVE_LETTER_PATH_RE = /^\/?[A-Za-z]:([\\/]|$)/;

/**
 * Reject paths shaped like host filesystem paths rather than sandbox VFS
 * paths. The VFS treats backslashes as ordinary filename characters, so a
 * Windows-style path "writes successfully" as a single junk filename in the
 * VFS root while the caller believes it wrote to the host — the failure then
 * surfaces turns later as a host-side ENOENT.
 */
function hostShapedPathError(path: string): string | null {
	if (path.includes("\\") || DRIVE_LETTER_PATH_RE.test(path)) {
		return [
			`Error: not a sandbox VFS path: ${path}`,
			"(this is the in-memory sandbox filesystem, not the host filesystem;",
			"VFS paths are POSIX-style, e.g. /home/user/notes.md)",
		].join(" ");
	}
	return null;
}

type VfsPathResolution = { ok: true; path: string } | { ok: false; error: string };

/**
 * Resolve a tool-supplied VFS path. Host-shaped paths (backslashes, drive
 * letters) are rejected before any resolution so they can never be folded
 * into a junk VFS filename. Absolute POSIX paths pass through untouched;
 * relative ones resolve against `cwdArg` (itself resolved against
 * /home/user when relative), defaulting to /home/user.
 */
function resolveVfsPath(rawPath: string, cwdArg?: string): VfsPathResolution {
	const shapeError = hostShapedPathError(rawPath);
	if (shapeError) return { ok: false, error: shapeError };
	if (cwdArg !== undefined) {
		const cwdError = hostShapedPathError(cwdArg);
		if (cwdError) return { ok: false, error: cwdError };
	}
	if (rawPath.startsWith("/")) return { ok: true, path: rawPath };
	const base = cwdArg ? posix.resolve(DEFAULT_VFS_CWD, cwdArg) : DEFAULT_VFS_CWD;
	return { ok: true, path: posix.resolve(base, rawPath) };
}

interface MountPointLister {
	getMounts?: () => ReadonlyArray<{ mountPoint: string; filesystem?: unknown }>;
}

/** A mounted filesystem that marks itself read-only (e.g. the `/mcp` resource mount). */
function isReadOnlyFs(filesystem: unknown): boolean {
	return (filesystem as { readOnly?: unknown } | undefined)?.readOnly === true;
}

/**
 * Writable roots: the static defaults plus every writable mount point. A bare
 * InMemoryFs (unit tests) has no mount table and keeps the defaults. Read-only
 * mounts (`readOnly === true`) are never writable roots.
 */
function writableRoots(fs: IFileSystem): string[] {
	const roots = new Set<string>(["/home/user", "/tmp"]);
	const mounts = (fs as MountPointLister).getMounts?.();
	if (mounts) {
		for (const mount of mounts) {
			if (!isReadOnlyFs(mount.filesystem)) roots.add(mount.mountPoint);
		}
	}
	return [...roots];
}

/**
 * Reject a path that lands inside a read-only mount, before any read or write
 * is attempted. Normalizes dot-dot segments first.
 */
function readOnlyPathError(fs: IFileSystem, path: string): string | null {
	const normalized = posix.normalize(path.startsWith("/") ? path : `/${path}`);
	const mounts = (fs as MountPointLister).getMounts?.() ?? [];
	for (const mount of mounts) {
		if (!isReadOnlyFs(mount.filesystem)) continue;
		if (normalized === mount.mountPoint || normalized.startsWith(`${mount.mountPoint}/`)) {
			return `Error: read-only sandbox VFS path: ${path} (${mount.mountPoint} is a read-only mount)`;
		}
	}
	return null;
}

/**
 * Full write-path guard: host-shape rejection, read-only mount rejection, and
 * a writable-root allowlist. Normalizes dot-dot segments first so traversal
 * can't escape a root after the prefix check.
 */
function writePathError(fs: IFileSystem, path: string): string | null {
	const shapeError = hostShapedPathError(path);
	if (shapeError) return shapeError;
	const readOnlyError = readOnlyPathError(fs, path);
	if (readOnlyError) return readOnlyError;
	const normalized = posix.normalize(path.startsWith("/") ? path : `/${path}`);
	const roots = writableRoots(fs);
	const allowed = roots.some((root) => normalized === root || normalized.startsWith(`${root}/`));
	if (!allowed) {
		return [
			`Error: not a writable sandbox VFS path: ${path}`,
			"(this is the in-memory sandbox filesystem, not the host filesystem;",
			`writable roots: ${roots.join(", ")})`,
		].join(" ");
	}
	return null;
}

/**
 * Read one VFS file into hashline form (or an image block pair). Every
 * failure renders as an `Error: ...` string; the single-path bms_read
 * returns this value verbatim.
 */
async function readVfsFile(
	fs: IFileSystem,
	path: string,
	offset: number,
	limit: number,
): Promise<BuiltInToolResult> {
	let raw: string;
	try {
		raw = await fs.readFile(path);
	} catch (err) {
		if (isExpectedFsError(err, "ENOENT")) {
			return `Error: file not found: ${path}`;
		}
		if (isExpectedFsError(err, "EISDIR")) {
			return `Error: path is a directory: ${path}`;
		}
		return `Error: ${(err as Error).message}`;
	}

	// Binary detection: check first 8KB for NUL byte
	const checkSlice = raw.slice(0, BINARY_CHECK_BYTES);
	if (checkSlice.includes("\0")) {
		// Check if this is an image file before rejecting as binary
		const image = await readVfsImage(fs, path, raw);
		if (image) {
			const { imageType, base64Data } = image;
			return [
				{ type: "text" as const, text: `Image file: ${path}` },
				{
					type: "image" as const,
					source: {
						type: "base64" as const,
						media_type: imageType as "image/png" | "image/jpeg" | "image/gif" | "image/webp",
						data: base64Data,
					},
				},
			];
		}
		return "Error: binary content not supported by read tool; use bash with appropriate tooling";
	}

	// Normalize CRLF for line counting only
	const normalized = raw.replace(/\r\n/g, "\n");
	const allLines = normalized.split("\n");
	// Remove trailing empty line from trailing newline
	if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
		allLines.pop();
	}

	// Apply offset/limit (1-based)
	const startIdx = offset - 1;
	const sliced = allLines.slice(startIdx, startIdx + limit);

	// Format as hashline: LINE:HASH|content (hash anchors feed bms_edit)
	const formatted = sliced.map((line, i) => {
		const lineNum = startIdx + i + 1;
		return `${lineNum}:${computeLineHash(line)}|${line}`;
	});

	// Byte-size trimming: trim trailing lines until <= MAX_BYTES
	while (formatted.length > 1) {
		const totalBytes = Buffer.byteLength(formatted.join("\n"), "utf8");
		if (totalBytes <= MAX_BYTES) break;
		formatted.pop();
	}

	const hasMore = startIdx + formatted.length < allLines.length;
	if (hasMore) {
		const nextLine = startIdx + formatted.length + 1;
		formatted.push(`[Use offset=${nextLine} to continue]`);
	}

	return formatted.join("\n");
}

function isErrorResult(result: BuiltInToolResult): boolean {
	return typeof result === "string" && result.startsWith("Error:");
}

function createReadTool(fs: IFileSystem): BuiltInTool {
	const jsonSchema = zodToToolParams(readSchema);

	const toolDefinition: ToolDefinition = {
		type: "function",
		function: {
			name: "bms_read",
			description:
				"Read a file from the in-memory sandbox VFS (not the host filesystem). Returns the file's " +
				"text content in hashline format: each line renders as LINE:HASH|content, where the 4-char " +
				"hash is a stable anchor accepted by bms_edit. " +
				"Omit offset and limit to read the whole file (up to 2000 lines or 50,000 bytes, whichever is smaller); " +
				"use offset and limit only to page through larger files. " +
				"Pass `paths` to read several files in one call (one `=== path ===` section each), and `cwd` to resolve relative paths; " +
				"otherwise call bms_read for all of them in parallel in one turn.",
			parameters: jsonSchema,
		},
	};

	return {
		toolDefinition,
		async execute(inputRaw) {
			const parsed = parseToolInput(readSchema, inputRaw, "bms_read");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			const offset = input.offset ?? 1;
			const limit = input.limit ?? MAX_LINES;

			if (offset < 1 || limit < 1 || limit > MAX_LINES) {
				return "Error: invalid offset/limit";
			}

			const multi = input.paths && input.paths.length > 0 ? input.paths : undefined;

			if (!multi) {
				if (input.path === undefined) {
					return "Error: bms_read requires either path or a non-empty paths array";
				}
				const resolved = resolveVfsPath(input.path, input.cwd);
				if (!resolved.ok) return resolved.error;
				return readVfsFile(fs, resolved.path, offset, limit);
			}

			const requested = [...new Set([...(input.path !== undefined ? [input.path] : []), ...multi])];
			const results = await Promise.all(
				requested.map(async (raw) => {
					const resolved = resolveVfsPath(raw, input.cwd);
					if (!resolved.ok) return { label: raw, result: resolved.error as BuiltInToolResult };
					return {
						label: resolved.path,
						result: await readVfsFile(fs, resolved.path, offset, limit),
					};
				}),
			);

			const sections = results.map(({ label, result }) => ({ label, result }));
			const allFailed = sections.every((s) => isErrorResult(s.result));
			if (allFailed) {
				return [
					`Error: all ${sections.length} paths failed to read`,
					...sections.map((s) => `=== ${s.label} ===\n${s.result as string}`),
				].join("\n\n");
			}

			const hasImage = sections.some((s) => typeof s.result !== "string");
			if (!hasImage) {
				return sections.map((s) => `=== ${s.label} ===\n${s.result as string}`).join("\n\n");
			}

			const blocks: ContentBlock[] = [];
			for (const s of sections) {
				if (typeof s.result === "string") {
					blocks.push({ type: "text", text: `=== ${s.label} ===\n${s.result}` });
				} else {
					blocks.push({ type: "text", text: `=== ${s.label} ===` }, ...s.result);
				}
			}
			return blocks;
		},
	};
}

function createReadStructureTool(fs: IFileSystem): BuiltInTool {
	return {
		toolDefinition: {
			type: "function",
			function: {
				name: "bms_read_structure",
				description:
					"Return a supported source file's top-level declaration structure without source bodies. Languages: TypeScript/JavaScript, Python, Go, Rust, Ruby, PHP, Java, Kotlin, C, C++, C#, Swift, Lua, shell, SQL. Registered extensions: .ts, .tsx, .js, .jsx, .mjs, .cjs, .d.ts, .d.mts, .d.cts, .py, .pyi, .go, .rs, .rb, .rake, .gemspec, .php, .php3, .php4, .php5, .phtml, .java, .kt, .kts, .c, .h, .cc, .cp, .cpp, .cxx, .c++, .hh, .hpp, .hxx, .cs, .csx, .swift, .lua, .sh, .bash, .zsh, .ksh, .sql; other extensions return empty. Each symbol includes a hashline-compatible LINE:HASH anchor.",
				parameters: zodToToolParams(readStructureSchema),
			},
		},
		async execute(inputRaw) {
			const parsed = parseToolInput(readStructureSchema, inputRaw, "bms_read_structure");
			if (!parsed.ok) return parsed.error;
			const resolved = resolveVfsPath(parsed.value.path, parsed.value.cwd);
			if (!resolved.ok) return resolved.error;
			try {
				const content = await fs.readFile(resolved.path);
				if (isLikelyBinary(content)) {
					return "Error: binary file is not supported by read_structure";
				}
				return formatSourceStructure(content, resolved.path);
			} catch (err) {
				return `Error: ${(err as Error).message}`;
			}
		},
	};
}

function createWriteTool(fs: IFileSystem): BuiltInTool {
	const jsonSchema = zodToToolParams(writeSchema);

	const toolDefinition: ToolDefinition = {
		type: "function",
		function: {
			name: "bms_write",
			description:
				"Write (or overwrite) a file in the in-memory sandbox VFS (not the host filesystem). " +
				"Parent directories are created automatically. Content is stored as UTF-8 text. " +
				"Writable roots: /home/user and /tmp, plus any mounted paths.",
			parameters: jsonSchema,
		},
	};

	return {
		toolDefinition,
		async execute(inputRaw) {
			const parsed = parseToolInput(writeSchema, inputRaw, "bms_write");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			const resolved = resolveVfsPath(input.path, input.cwd);
			if (!resolved.ok) return resolved.error;
			const path = resolved.path;
			const content = input.content;

			const pathError = writePathError(fs, path);
			if (pathError) return pathError;

			try {
				await fs.writeFile(path, content);
			} catch (err) {
				if (isExpectedFsError(err, "EISDIR")) {
					return `Error: path is a directory: ${path}`;
				}
				return `Error: ${(err as Error).message}`;
			}

			const bytes = Buffer.byteLength(content, "utf8");
			return `Wrote ${bytes} bytes to ${path}`;
		},
	};
}

function createEditTool(fs: IFileSystem): BuiltInTool {
	const jsonSchema = zodToToolParams(editSchema);

	const toolDefinition: ToolDefinition = {
		type: "function",
		function: {
			name: "bms_edit",
			description:
				"Edit an existing file in the in-memory sandbox VFS (not the host filesystem) using " +
				"hashline anchors from a prior bms_read or bms_search. Each edit replaces the inclusive line range " +
				'[start..end] with new content; anchors are "LINE:HASH" tags as shown by bms_read. ' +
				"Anchors survive line drift: if the file changed since the read, the hash is matched " +
				"by proximity to the line hint. A unique hash resolves regardless of the line " +
				"number; the number only breaks ties between lines with identical content. Take " +
				"both halves from the same read. " +
				"All edits are validated against the pre-edit content " +
				"and applied atomically; if any anchor fails to resolve, no changes are written. " +
				"Prefer reading the full file once and passing all planned changes to that file in a single edits array, " +
				"and call bms_edit across independent files in parallel in one turn. " +
				"Returns a unified diff on success.",
			parameters: jsonSchema,
		},
	};

	return {
		toolDefinition,
		async execute(inputRaw) {
			const parsed = parseToolInput(editSchema, inputRaw, "bms_edit");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;

			const resolved = resolveVfsPath(input.path, input.cwd);
			if (!resolved.ok) return resolved.error;
			const path = resolved.path;
			const edits = input.edits;

			const readOnlyError = readOnlyPathError(fs, path);
			if (readOnlyError) return readOnlyError;

			// Read file
			let raw: string;
			try {
				raw = await fs.readFile(path);
			} catch (err) {
				if (isExpectedFsError(err, "ENOENT")) {
					return `Error: file not found: ${path}`;
				}
				if (isExpectedFsError(err, "EISDIR")) {
					return `Error: path is a directory: ${path}`;
				}
				return `Error: ${(err as Error).message}`;
			}

			// Handle BOM
			const hasBom = raw.charCodeAt(0) === 0xfeff;
			const withoutBom = hasBom ? raw.slice(1) : raw;

			// Detect line endings
			const originalEol = withoutBom.includes("\r\n") ? "\r\n" : "\n";
			const normalized = withoutBom.replace(/\r\n/g, "\n");

			// Resolve anchors and apply all edits atomically against the
			// pre-edit content (validation + overlap checks + proximity
			// recovery live in the shared hashline library).
			const applied = applyHashlineEdits(
				normalized,
				edits.map((e) => ({
					start: e.start,
					end: e.end,
					content: e.content.replace(/\r\n/g, "\n"),
				})),
			);
			if (!applied.ok) {
				return `Error: ${applied.error}`;
			}
			const result = applied.content;

			// Restore original EOL
			let finalContent = result;
			if (originalEol === "\r\n") {
				finalContent = result.replace(/\n/g, "\r\n");
			}

			// Restore BOM
			if (hasBom) {
				finalContent = `\uFEFF${finalContent}`;
			}

			// Write
			try {
				await fs.writeFile(path, finalContent);
			} catch (err) {
				return `Error: ${(err as Error).message}`;
			}

			return unifiedDiff(path, normalized, result);
		},
	};
}

// ─── retrieve_task ──────────────────────────────────────────────────
//
// Zero-argument tool that exists primarily to absorb the model's reflex
// call on scheduled task wake-up. The scheduler (packages/agent/src/
// scheduler.ts) delivers task payloads as a synthetic tool_call +
// tool_result pair using the name "retrieve_task" — models pattern-match
// off that injected history and sometimes emit their own retrieve_task({})
// call mid-session. Before this tool existed, those reflex calls fell
// through to the bash fallback and returned "unknown tool" errors; they
// also used to trip a parser bug that misclassified valid empty-args
// calls as truncated, which drove runaway retry loops.
//
// The tool intentionally returns a short, stable message telling the
// model the payload is already in conversation history and that it
// should proceed. It does NOT re-fetch the payload — that would require
// plumbing thread/task context into the built-in interface, and the
// payload is already above in history in every realistic case.
function createRetrieveTaskTool(): BuiltInTool {
	const retrieveTaskSchema = z.object({});
	const jsonSchema = zodToToolParams(retrieveTaskSchema);

	const toolDefinition: ToolDefinition = {
		type: "function",
		function: {
			name: "retrieve_task",
			description:
				"Acknowledge the current task's instructions. The scheduler delivers " +
				"task payloads automatically on wake-up via a synthetic tool_result " +
				"earlier in this conversation, so you normally do not need to call " +
				"this tool. If you do call it, it returns a reminder to proceed with " +
				"the instructions you have already received. Takes no arguments.",
			parameters: jsonSchema,
		},
	};

	return {
		toolDefinition,
		async execute(inputRaw) {
			const parsed = parseToolInput(retrieveTaskSchema, inputRaw, "retrieve_task");
			if (!parsed.ok) return parsed.error;

			return (
				"[System notice — voluntary `retrieve_task` call detected]\n\n" +
				"You just called `retrieve_task` yourself. This tool is a no-op " +
				"stub. The earlier `retrieve_task` tool_call you see in this " +
				"conversation was NOT issued by you — it was forged by the " +
				"scheduler to deliver the task payload as a tool_result " +
				"(immediately after the `[Task wakeup]` developer notice). " +
				"Pattern-matching off that injected call and re-issuing it " +
				"yourself produces nothing useful and burns a turn.\n\n" +
				"The task payload was already delivered. Proceed with those " +
				"instructions. If you genuinely cannot locate the payload " +
				"(e.g. it was summarized out of the current window), query the " +
				"tasks table directly: " +
				"`query \"SELECT payload FROM tasks WHERE id = '<task_id>'\"`."
			);
		},
	};
}

// ─── Public API ─────────────────────────────────────────────────────

function createSearchTool(fs: IFileSystem): BuiltInTool {
	const jsonSchema = zodToToolParams(searchSchema);

	const toolDefinition: ToolDefinition = {
		type: "function",
		function: {
			name: "bms_search",
			description:
				// biome-ignore lint/suspicious/noTemplateCurlyInString: literal `${line}:${hash}` placeholder text in a tool description
				"Search file contents in the sandbox filesystem for a regex pattern. Returns grep-style path:line:hash:preview matches (the hash is the line's hashline anchor from bms_read/bms_edit, so a hit can feed bms_edit directly as `${line}:${hash}` with no extra read) with a result cap and bounded previews (long lines are windowed around the match), so it stays safe on large or minified files. Skips vendor/vcs dirs (node_modules, .git, dist, …) and binary files. Pass `paths` to search several prefixes in one call and `cwd` to resolve relative ones. Prefer this over piping grep through bash — it returns identical results to the host boundless_search.",
			parameters: jsonSchema,
		},
	};

	return {
		toolDefinition,
		async execute(inputRaw) {
			const parsed = parseToolInput(searchSchema, inputRaw, "bms_search");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;
			const collected = await collectVfsFiles(fs, input);
			if (!collected.ok) return collected.error;
			const files = collected.files;

			try {
				const result = searchFiles(files, {
					pattern: input.pattern,
					flags: input.case_insensitive ? "i" : undefined,
					fixedStrings: input.fixed_strings === true,
				});
				return withOversizedNote(formatSearchResults(result), collected.oversized);
			} catch (err) {
				// compileSearchPattern throws on an invalid regex.
				return `Error: ${(err as Error).message}`;
			}
		},
	};
}

/**
 * Resolve path/paths/cwd scopes and read every searchable, non-binary VFS file
 * under them. Shared by bms_search and the code-intel tools so their scoping
 * rules cannot drift.
 */
async function collectVfsFiles(
	fs: IFileSystem,
	scope: { path?: string; paths?: string[]; cwd?: string },
): Promise<
	{ ok: true; files: SearchFileInput[]; oversized: string[] } | { ok: false; error: string }
> {
	const rawScopes = [
		...(scope.path && scope.path.length > 0 ? [scope.path] : []),
		...(scope.paths ?? []).filter((p) => p.length > 0),
	];
	if (rawScopes.length === 0 && scope.cwd) rawScopes.push(scope.cwd);

	const prefixes: string[] = [];
	for (const raw of rawScopes) {
		const resolved = resolveVfsPath(raw, scope.cwd);
		if (!resolved.ok) return { ok: false, error: resolved.error };
		prefixes.push(resolved.path);
	}

	// Enumerate candidate paths (cheap), then read content for the ones that
	// pass the path/exclude filters. The VFS is in-memory and size-bounded,
	// so eager reads are acceptable here.
	const candidates = fs
		.getAllPaths()
		.filter((p) =>
			prefixes.length > 0 ? prefixes.some((prefix) => p === prefix || p.startsWith(prefix)) : true,
		)
		.filter((p) => shouldSearchPath(p));

	const files: SearchFileInput[] = [];
	const oversized: string[] = [];
	for (const path of candidates) {
		let content: string;
		try {
			content = await fs.readFile(path);
		} catch {
			continue; // unreadable / directory / vanished — skip
		}
		if (Buffer.byteLength(content, "utf8") > MAX_SEARCH_FILE_BYTES) {
			oversized.push(path);
			continue;
		}
		if (isLikelyBinary(content)) continue;
		files.push({ path, content });
	}
	return { ok: true, files, oversized };
}

/** How many skipped paths the oversize note names before summarizing the rest. */
const MAX_OVERSIZED_PATHS_LISTED = 10;

/**
 * Append a note naming files that were skipped for exceeding
 * MAX_SEARCH_FILE_BYTES, so an empty or partial result is never mistaken for
 * "no matches" in a file that was never scanned.
 */
function withOversizedNote(output: string, oversized: readonly string[]): string {
	if (oversized.length === 0) return output;
	const listed = oversized.slice(0, MAX_OVERSIZED_PATHS_LISTED).join(", ");
	const rest = oversized.length - MAX_OVERSIZED_PATHS_LISTED;
	const more = rest > 0 ? `, and ${rest} more` : "";
	const limitMiB = MAX_SEARCH_FILE_BYTES / (1024 * 1024);
	return `${output}\n[skipped ${oversized.length} file(s) > ${limitMiB} MiB: ${listed}${more}]`;
}

function createFindSymbolTool(fs: IFileSystem): BuiltInTool {
	return {
		toolDefinition: {
			type: "function",
			function: {
				name: "bms_find_symbol",
				description:
					"Find a symbol's definitions and references with tree-sitter across supported source files (TypeScript/JavaScript, Python, Go, Rust, Ruby, Java, Kotlin, C, C++, Swift, shell) in the sandbox filesystem. Each hit is path:line:hash:kind:preview, where kind is definition or reference and line:hash feeds bms_edit directly. Matches identifiers only, never comments or strings. Skips vendor/vcs dirs and binary files; results are capped. Same parameters and output as the host boundless_find_symbol.",
				parameters: zodToToolParams(findSymbolSchema),
			},
		},
		async execute(inputRaw) {
			const parsed = parseToolInput(findSymbolSchema, inputRaw, "bms_find_symbol");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;
			const collected = await collectVfsFiles(fs, input);
			if (!collected.ok) return collected.error;
			try {
				return withOversizedNote(
					formatCodeIntelResults(
						findSymbols(collected.files, {
							symbol: input.symbol,
							kind: input.kind,
							caseInsensitive: input.case_insensitive === true,
							prefix: input.prefix === true,
							maxResults: input.max_results,
						}),
					),
					collected.oversized,
				);
			} catch (err) {
				return `Error: ${(err as Error).message}`;
			}
		},
	};
}

function createAstQueryTool(fs: IFileSystem): BuiltInTool {
	return {
		toolDefinition: {
			type: "function",
			function: {
				name: "bms_ast_query",
				description:
					'Run a structural tree-sitter query over supported source files in the sandbox filesystem. query is a preset (imports, exports, functions, classes, calls), one or more node types (e.g. "call_expression"), or an S-expression with @captures (e.g. "(call_expression function: (identifier) @fn)"). Each hit is path:line:hash:kind:preview, where kind is the node type or capture name and line:hash feeds bms_edit directly. Invalid queries return an error. Same parameters and output as the host boundless_ast_query.',
				parameters: zodToToolParams(astQuerySchema),
			},
		},
		async execute(inputRaw) {
			const parsed = parseToolInput(astQuerySchema, inputRaw, "bms_ast_query");
			if (!parsed.ok) return parsed.error;
			const input = parsed.value;
			const collected = await collectVfsFiles(fs, input);
			if (!collected.ok) return collected.error;
			try {
				return withOversizedNote(
					formatCodeIntelResults(
						queryStructure(collected.files, {
							query: input.query,
							language: input.language,
							maxResults: input.max_results,
						}),
					),
					collected.oversized,
				);
			} catch (err) {
				return `Error: ${(err as Error).message}`;
			}
		},
	};
}

export function createBuiltInTools(fs: IFileSystem): Map<string, BuiltInTool> {
	const map = new Map<string, BuiltInTool>();
	map.set("bms_read", createReadTool(fs));
	map.set("bms_read_structure", createReadStructureTool(fs));
	map.set("bms_write", createWriteTool(fs));
	map.set("bms_edit", createEditTool(fs));
	map.set("bms_search", createSearchTool(fs));
	map.set("bms_find_symbol", createFindSymbolTool(fs));
	map.set("bms_ast_query", createAstQueryTool(fs));
	map.set("retrieve_task", createRetrieveTaskTool());
	return map;
}

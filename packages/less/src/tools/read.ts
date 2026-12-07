import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { formatWithHashes, isLikelyBinary } from "@bound/shared";
import { checkDbRead } from "./db-guard";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import { DISABLED_SANDBOX, guardReadTarget, type ResolvedSandboxConfig } from "./sandbox-policy";
import { createSubtreeGuidanceTracker, type SubtreeGuidanceTracker } from "./subtree-context";
import { type ImageMediaType, TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

/**
 * Detect image type from file magic bytes.
 * Returns the media type if recognized, undefined otherwise.
 */
function detectImageType(buffer: Buffer): ImageMediaType | undefined {
	if (buffer.length < 4) return undefined;

	// PNG: 89 50 4E 47
	if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
		return "image/png";
	}
	// JPEG: FF D8 FF
	if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
		return "image/jpeg";
	}
	// GIF: 47 49 46 38
	if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
		return "image/gif";
	}
	// WebP: RIFF....WEBP
	if (
		buffer.length >= 12 &&
		buffer[0] === 0x52 &&
		buffer[1] === 0x49 &&
		buffer[2] === 0x46 &&
		buffer[3] === 0x46 &&
		buffer[8] === 0x57 &&
		buffer[9] === 0x45 &&
		buffer[10] === 0x42 &&
		buffer[11] === 0x50
	) {
		return "image/webp";
	}

	return undefined;
}

/**
 * Each tool instance owns one subtree-guidance tracker, so a tool set built
 * per session injects each subtree AGENTS.md / CLAUDE.md at most once.
 */
export function createReadTool(hostname: string): ToolHandler {
	const tracker = createSubtreeGuidanceTracker();
	return async (args, _signal, cwd, context) => {
		return readToolImpl(hostname, args, cwd, tracker, context?.sandbox ?? DISABLED_SANDBOX);
	};
}

/** Outcome of reading one file: content blocks (no provenance) plus an error flag. */
interface ReadOneOutcome {
	blocks: ToolResult["content"];
	isError: boolean;
	/** Absolute paths of the files that read successfully. */
	readPaths: string[];
}

function readOne(
	displayPath: string,
	cwd: string,
	offset: number | undefined,
	limit: number | undefined,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
): ReadOneOutcome {
	const resolvedPath = isAbsolute(displayPath) ? displayPath : resolve(cwd, displayPath);
	const ok = (blocks: ToolResult["content"]): ReadOneOutcome => ({
		blocks,
		isError: false,
		readPaths: [resolvedPath],
	});

	// Strict profile (#470): credential stores stay unreadable to file tools too.
	const readDenied = guardReadTarget(TOOL_NAMES.read, displayPath, cwd, sandbox);
	if (readDenied) {
		return { blocks: [{ type: "text", text: readDenied }], isError: true, readPaths: [] };
	}

	// System-DB guard (#207): reading the raw SQLite file works but races the
	// WAL and returns bytes, not rows — advise toward `query` without blocking.
	const dbNote = checkDbRead(displayPath, cwd);

	try {
		const buffer = readFileSync(resolvedPath);

		if (isLikelyBinary(buffer.subarray(0, 8192).toString("utf8"))) {
			const imageType = detectImageType(buffer);
			if (imageType) {
				return ok([
					{
						type: "image",
						source: {
							type: "base64",
							media_type: imageType,
							data: buffer.toString("base64"),
						},
					},
				]);
			}

			const binaryBlocks: ToolResult["content"] = [];
			if (dbNote) binaryBlocks.push({ type: "text", text: dbNote });
			binaryBlocks.push({
				type: "text",
				text: `Binary file: ${displayPath} (${buffer.length} bytes)`,
			});
			return ok(binaryBlocks);
		}

		const content = buffer.toString("utf-8");

		// Hashline format (issue #16): each line renders as LINE:HASH|content.
		// The 4-char content hash is a stable edit anchor — boundless_edit
		// addresses lines by these anchors instead of reproducing file text.
		const hashedContent = formatWithHashes(content, offset ?? 1, limit);

		const blocks: ToolResult["content"] = [];
		if (dbNote) blocks.push({ type: "text", text: dbNote });
		blocks.push({ type: "text", text: hashedContent });
		return ok(blocks);
	} catch (err) {
		const error = err as NodeJS.ErrnoException;
		const text =
			error?.code === "ENOENT"
				? `Error: ENOENT: no such file or directory: ${displayPath}`
				: `Error: ${error?.message || String(err)}`;
		return { blocks: [{ type: "text", text }], isError: true, readPaths: [] };
	}
}

/**
 * Batch read: every file renders under a `=== path ===` header. Consecutive
 * text sections coalesce into one block separated by blank lines; an image
 * flushes the pending text, then lands as its own header + image pair. One
 * failing path reports inline and does not fail the batch.
 */
function readMany(
	paths: string[],
	cwd: string,
	offset: number | undefined,
	limit: number | undefined,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
): ReadOneOutcome {
	const blocks: ToolResult["content"] = [];
	let pending: string[] = [];
	const flush = () => {
		if (pending.length > 0) {
			blocks.push({ type: "text", text: pending.join("\n\n") });
			pending = [];
		}
	};
	let failures = 0;
	const readPaths: string[] = [];
	for (const p of paths) {
		const outcome = readOne(p, cwd, offset, limit, sandbox);
		if (outcome.isError) failures++;
		readPaths.push(...outcome.readPaths);
		const header = `=== ${p} ===`;
		const texts: string[] = [];
		for (const block of outcome.blocks) {
			if (block.type === "text") {
				texts.push(block.text);
			} else {
				pending.push([header, ...texts].join("\n"));
				texts.length = 0;
				flush();
				blocks.push(block);
			}
		}
		if (texts.length > 0) pending.push([header, ...texts].join("\n"));
	}
	flush();
	return { blocks, isError: failures === paths.length, readPaths };
}

/**
 * Append newly discovered subtree guidance as one trailing text block. The
 * walk is bounded by the session root (`sessionCwd`), not the per-call `cwd`
 * argument: the root's own instruction files are already in the system prompt.
 */
function withSubtreeGuidance(
	result: ToolResult,
	outcome: ReadOneOutcome,
	sessionCwd: string,
	tracker: SubtreeGuidanceTracker,
): ToolResult {
	if (outcome.readPaths.length === 0) return result;
	const guidance = tracker.collect(sessionCwd, outcome.readPaths);
	if (guidance) result.content.push({ type: "text", text: guidance });
	return result;
}

async function readToolImpl(
	hostname: string,
	args: Record<string, unknown>,
	cwd: string,
	tracker: SubtreeGuidanceTracker,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
): Promise<ToolResult> {
	const { file_path, paths, offset, limit } = args as {
		file_path?: string;
		paths?: unknown;
		offset?: number;
		limit?: number;
	};

	const effectiveCwd = resolveEffectiveCwd(cwd, args.cwd);
	const provenance = formatProvenance(hostname, effectiveCwd, TOOL_NAMES.read);
	const fail = (text: string): ToolResult => ({
		content: [provenance, { type: "text", text }],
		isError: true,
	});

	if (paths !== undefined) {
		if (
			!Array.isArray(paths) ||
			paths.length === 0 ||
			!paths.every((p) => typeof p === "string" && p.length > 0)
		) {
			return fail("Error: paths must be a non-empty array of path strings");
		}
		const list =
			typeof file_path === "string" && file_path.length > 0 ? [file_path, ...paths] : paths;
		const outcome = readMany(list as string[], effectiveCwd, offset, limit, sandbox);
		const result: ToolResult = { content: [provenance, ...outcome.blocks] };
		if (outcome.isError) result.isError = true;
		return withSubtreeGuidance(result, outcome, cwd, tracker);
	}

	if (!file_path || typeof file_path !== "string") {
		return fail("Error: file_path is required and must be a string");
	}

	const outcome = readOne(file_path, effectiveCwd, offset, limit, sandbox);
	const result: ToolResult = { content: [provenance, ...outcome.blocks] };
	if (outcome.isError) result.isError = true;
	return withSubtreeGuidance(result, outcome, cwd, tracker);
}

export const readTool: ToolHandler = createReadTool("unknown");

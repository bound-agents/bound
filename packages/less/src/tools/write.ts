import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { contextFileStaleNote, isContextFile } from "./context-files";
import { checkDbWrite } from "./db-guard";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import { DISABLED_SANDBOX, guardWriteTarget, type ResolvedSandboxConfig } from "./sandbox-policy";
import { TOOL_NAMES, type ToolHandler, type ToolResult } from "./types";

export function createWriteTool(
	hostname: string,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
	contextFiles?: readonly string[],
): ToolHandler {
	return async (args, _signal, cwd, context) => {
		return writeToolImpl(hostname, args, cwd, context?.sandbox ?? sandbox, contextFiles);
	};
}

async function writeToolImpl(
	hostname: string,
	args: Record<string, unknown>,
	cwd: string,
	sandbox: ResolvedSandboxConfig,
	contextFiles?: readonly string[],
): Promise<ToolResult> {
	const { file_path, content } = args as {
		file_path?: string;
		content?: string;
	};

	// `cwd` only moves where a relative file_path resolves. Every guard below
	// still validates the resolved target against the SESSION cwd, so the arg
	// cannot widen write confinement or dodge the system-DB guard.
	const effectiveCwd = resolveEffectiveCwd(cwd, args.cwd);
	const provenance = formatProvenance(hostname, effectiveCwd, "boundless_write");

	if (!file_path || typeof file_path !== "string") {
		const result: ToolResult = {
			content: [
				provenance,
				{
					type: "text",
					text: "Error: file_path is required and must be a string",
				},
			],
			isError: true,
		};
		return result;
	}

	if (content === undefined || typeof content !== "string") {
		const result: ToolResult = {
			content: [
				provenance,
				{
					type: "text",
					text: "Error: content is required and must be a string",
				},
			],
			isError: true,
		};
		return result;
	}

	const resolvedPath = isAbsolute(file_path) ? file_path : resolve(effectiveCwd, file_path);

	// System-DB guard (#207): direct writes to the bound database bypass the
	// change-log outbox and soft-deletion semantics. Block regardless of the
	// sandbox state — this is a correctness guard, not a confinement one.
	const dbDenied = checkDbWrite("boundless_write", resolvedPath, cwd);
	if (dbDenied) {
		return {
			content: [provenance, { type: "text", text: dbDenied }],
			isError: true,
		};
	}

	const writeDenied = guardWriteTarget(TOOL_NAMES.write, resolvedPath, cwd, sandbox);
	if (writeDenied) {
		return { content: [provenance, { type: "text", text: writeDenied }], isError: true };
	}

	try {
		// Create parent directories
		const parentDir = dirname(resolvedPath);
		mkdirSync(parentDir, { recursive: true });

		// Atomic write: write to temp file, then rename
		const tempPath = resolve(
			parentDir,
			`.${basename(resolvedPath)}.tmp.${randomBytes(4).toString("hex")}`,
		);

		writeFileSync(tempPath, content, "utf-8");
		renameSync(tempPath, resolvedPath);

		// Calculate byte count
		const byteCount = Buffer.byteLength(content, "utf-8");

		const blocks: ToolResult["content"] = [
			provenance,
			{
				type: "text",
				text: `Wrote ${byteCount} bytes to ${file_path}`,
			},
		];
		if (isContextFile(resolvedPath, cwd, contextFiles)) {
			blocks.push({ type: "text", text: contextFileStaleNote(file_path) });
		}

		const result: ToolResult = { content: blocks };
		return result;
	} catch (err) {
		const error = err as NodeJS.ErrnoException;
		const result: ToolResult = {
			content: [
				provenance,
				{
					type: "text",
					text: `Error: ${error?.message || String(err)}`,
				},
			],
			isError: true,
		};
		return result;
	}
}

export const writeTool: ToolHandler = createWriteTool("unknown");

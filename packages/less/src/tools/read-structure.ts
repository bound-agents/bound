import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { formatSourceStructure, isLikelyBinary } from "@bound/shared";
import { formatProvenance, resolveEffectiveCwd } from "./provenance";
import { DISABLED_SANDBOX, guardReadTarget, type ResolvedSandboxConfig } from "./sandbox-policy";
import type { ToolHandler, ToolResult } from "./types";

export function createReadStructureTool(hostname: string): ToolHandler {
	return async (args, _signal, cwd, context) =>
		readStructureToolImpl(hostname, args, cwd, context?.sandbox ?? DISABLED_SANDBOX);
}

async function readStructureToolImpl(
	hostname: string,
	args: Record<string, unknown>,
	cwd: string,
	sandbox: ResolvedSandboxConfig = DISABLED_SANDBOX,
): Promise<ToolResult> {
	const path = args.path;
	const effectiveCwdArg = resolveEffectiveCwd(cwd, args.cwd);
	const provenance = formatProvenance(hostname, effectiveCwdArg, "boundless_read_structure");
	if (typeof path !== "string") {
		return {
			content: [provenance, { type: "text", text: "Error: path is required and must be a string" }],
			isError: true,
		};
	}
	try {
		// Containment is checked against the effective cwd: `cwd` may point the
		// tool at a worktree, but `..` or a symlink escaping it still fails.
		const effectiveCwd = realpathSync(effectiveCwdArg);
		const requestedPath = isAbsolute(path) ? path : resolve(effectiveCwd, path);
		const resolvedPath = realpathSync(requestedPath);
		const relativePath = relative(effectiveCwd, resolvedPath);
		if (
			relativePath === ".." ||
			relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
			isAbsolute(relativePath)
		) {
			return {
				content: [
					provenance,
					{ type: "text", text: "Error: path is outside the working directory" },
				],
				isError: true,
			};
		}
		const readDenied = guardReadTarget("boundless_read_structure", path, effectiveCwd, sandbox);
		if (readDenied) {
			return { content: [provenance, { type: "text", text: readDenied }], isError: true };
		}
		const buffer = readFileSync(resolvedPath);
		if (isLikelyBinary(buffer.toString("utf8"))) {
			return {
				content: [
					provenance,
					{ type: "text", text: "Error: binary file is not supported by read_structure" },
				],
				isError: true,
			};
		}
		return {
			content: [
				provenance,
				{ type: "text", text: formatSourceStructure(buffer.toString("utf8"), resolvedPath) },
			],
		};
	} catch (err) {
		return {
			content: [provenance, { type: "text", text: `Error: ${(err as Error).message}` }],
			isError: true,
		};
	}
}

export const readStructureTool: ToolHandler = createReadStructureTool("unknown");

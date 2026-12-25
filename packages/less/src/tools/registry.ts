import type { Implementation } from "@agentclientprotocol/sdk";
import type { ToolDefinition } from "@bound/client";
import { mcpApprovalUnavailable, SATELLITE_TARGET_ARG, SHELL_INFO_TOOL_NAME } from "@bound/shared";
import type { Tool } from "@modelcontextprotocol/server";
import { DEFAULT_BOUND_URL, type McpServerConfig } from "../config";
import type { McpServerManager } from "../mcp/manager";
import { proxyToolCall, type ToolNameMapping } from "../mcp/proxy";
import { buildMcpHelperTools, describeMcpToolMetadata } from "../mcp/session-tools";
import { type BashEventLogger, createBashTool } from "./bash";
import { createAstQueryTool, createFindSymbolTool } from "./code-intel";
import { CONTEXT_FILE_CANDIDATES, collectContextFiles } from "./context-files";
import { createCopyTool } from "./copy";
import { createEditTool } from "./edit";
import { createMcpTasksTool, MCP_TASKS_TOOL_DEFINITION } from "./mcp-tasks";
import { readDetailedProcessTable, SessionProcessTracker } from "./process-tree";
import { createProcessesTool } from "./processes";
import { createReadTool } from "./read";
import { createReadStructureTool } from "./read-structure";
import { DISABLED_SANDBOX, type ResolvedSandboxConfig } from "./sandbox-policy";
import { createSearchTool } from "./search";
import { type ResolvedShell, resolveShell } from "./shell";
import { createShellInfoProbe, createShellInfoTool } from "./shell-info";
import {
	type McpCallApprovalRequest,
	TOOL_NAMES,
	type ToolCallContext,
	type ToolHandler,
	type ToolResult,
} from "./types";
import { createWriteTool } from "./write";

export interface BuildToolSetResult {
	tools: ToolDefinition[];
	handlers: Map<string, ToolHandler>;
	toolNameMapping: Map<string, ToolNameMapping>;
	/** Tool names listed in an MCP server's `confirm`: each call needs its own approval (#839). */
	approvalRequired: Set<string>;
}

/** How long an approval prompt waits before the call is refused. */
const MCP_APPROVAL_TIMEOUT_MS = 5 * 60_000;

export interface BuildToolSetOptions {
	hostname: string;
	mcpTools?: Map<string, { tools: Tool[]; config: McpServerConfig }>;
	boundUrl?: string;
	shell?: ResolvedShell;
	mcpManager?: McpServerManager;
	sandbox?: ResolvedSandboxConfig;
	logger?: BashEventLogger;
	contextFiles?: readonly string[];
	/** Session process tracker shared by the shell tool and boundless_processes. */
	processTracker?: SessionProcessTracker;
	/** Cached `boundless_shell_info` probe; one per satellite process (#806). */
	shellInfoProbe?: ReturnType<typeof createShellInfoProbe>;
}

/**
 * Shared `cwd` parameter for the file tools. Like `boundless_shell`'s `cwd`, it
 * only moves where relative paths resolve; write confinement stays anchored to
 * the session working directory.
 */
const CWD_PARAM = {
	type: "string",
	description:
		"Directory that relative paths resolve against (defaults to the working directory shown in your context), e.g. a worktree or subdirectory. Writes stay confined to the working directory regardless.",
} as const;

const SCOPE_PATH_PARAM = {
	type: "string",
	description:
		"Optional subdirectory or file to scope the scan to (relative to cwd if not absolute). Defaults to the whole working directory.",
} as const;

const SCOPE_PATHS_PARAM = {
	type: "array",
	items: { type: "string" },
	description:
		"Several directories and/or files to scan in one call (combined with path; each file is reported once).",
} as const;

const MAX_RESULTS_PARAM = {
	type: "number",
	minimum: 1,
	description:
		"Maximum hits to return (default 200; must be >= 1). Output is still bounded by the universal tool-result size cap.",
} as const;

export function buildToolSet({
	hostname,
	mcpTools,
	boundUrl,
	shell,
	mcpManager,
	sandbox,
	logger,
	contextFiles,
	processTracker,
	shellInfoProbe,
}: BuildToolSetOptions): BuildToolSetResult {
	const resolvedShell = shell ?? resolveShell(undefined);
	const tracker =
		processTracker ??
		new SessionProcessTracker({ readTable: readDetailedProcessTable, pollIntervalMs: 1500 });
	const toolDefinitions: ToolDefinition[] = [];
	const handlers = new Map<string, ToolHandler>();
	const toolNameMapping = new Map<string, ToolNameMapping>();
	const approvalRequired = new Set<string>();

	// Add core tools
	const coreToolDefs: ToolDefinition[] = [
		{
			type: "function",
			function: {
				name: TOOL_NAMES.read,
				description:
					"Read file contents in hashline format: each line renders as LINE:HASH|content. " +
					"The 4-char hash is a stable anchor — pass it to boundless_edit to address lines " +
					"without reproducing their text. Empty or whitespace-only lines use the visible hash 0000. " +
					"Omit offset and limit to read the entire file at once so all of its anchors are in context; " +
					"use offset and limit only when paging through very large files. " +
					"When you need several files, pass them all in one call via paths (or call boundless_read for each in parallel in one turn).",
				parameters: {
					type: "object",
					required: [],
					properties: {
						file_path: {
							type: "string",
							description:
								"Path to one file to read (relative to cwd if not absolute; prefer a relative path for files in the working tree and its subdirectories). Pass file_path for one file or paths for several.",
						},
						paths: {
							type: "array",
							items: { type: "string" },
							description:
								"Several files to read in one call, each rendered under a `=== path ===` header. A missing file reports its error inline without failing the others.",
						},
						cwd: CWD_PARAM,
						offset: {
							type: "number",
							description: "Starting line number (1-indexed, optional; omit to read from line 1)",
						},
						limit: {
							type: "number",
							description: "Maximum number of lines to read (optional; omit to read the full file)",
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.readStructure,
				description:
					"Return a supported source file's top-level declaration structure without source bodies. Languages: TypeScript/JavaScript, Python, Go, Rust, Ruby, PHP, Java, Kotlin, C, C++, C#, Swift, Lua, shell, SQL. Registered extensions: .ts, .tsx, .js, .jsx, .mjs, .cjs, .d.ts, .d.mts, .d.cts, .py, .pyi, .go, .rs, .rb, .rake, .gemspec, .php, .php3, .php4, .php5, .phtml, .java, .kt, .kts, .c, .h, .cc, .cp, .cpp, .cxx, .c++, .hh, .hpp, .hxx, .cs, .csx, .swift, .lua, .sh, .bash, .zsh, .ksh, .sql; other extensions return empty. Each symbol includes a hashline-compatible LINE:HASH anchor.",
				parameters: {
					type: "object",
					required: ["path"],
					properties: {
						path: {
							type: "string",
							description: "Path to a file (relative to cwd if not absolute).",
						},
						cwd: {
							type: "string",
							description:
								"Directory that path resolves against and must stay inside (defaults to the working directory shown in your context), e.g. a worktree.",
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.findSymbol,
				description:
					"Find a symbol's definitions and references with tree-sitter across supported source files (TypeScript/JavaScript, Python, Go, Rust, Ruby, Java, Kotlin, C, C++, Swift, shell) under the working directory. Each hit is path:line:hash:kind:preview, where kind is definition or reference and line:hash feeds boundless_edit directly. Matches identifiers only, never comments or strings. Skips vendor/vcs dirs and binary files; results are capped.",
				parameters: {
					type: "object",
					required: ["symbol"],
					properties: {
						symbol: { type: "string", description: "Identifier to find (exact match by default)." },
						path: SCOPE_PATH_PARAM,
						paths: SCOPE_PATHS_PARAM,
						cwd: CWD_PARAM,
						kind: {
							type: "string",
							enum: ["all", "definition", "reference"],
							description: 'Which hits to return (default "all").',
						},
						case_insensitive: {
							type: "boolean",
							description: "Match the symbol case-insensitively (default false).",
						},
						prefix: {
							type: "boolean",
							description: "Match identifiers that start with symbol (default false).",
						},
						max_results: MAX_RESULTS_PARAM,
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.astQuery,
				description:
					'Run a structural tree-sitter query over supported source files under the working directory. query is a preset (imports, exports, functions, classes, calls), one or more node types (e.g. "call_expression"), or an S-expression with @captures (e.g. "(call_expression function: (identifier) @fn)"). Each hit is path:line:hash:kind:preview, where kind is the node type or capture name and line:hash feeds boundless_edit directly. Invalid queries return an error.',
				parameters: {
					type: "object",
					required: ["query"],
					properties: {
						query: {
							type: "string",
							description: "Preset name, node type(s), or tree-sitter S-expression query.",
						},
						path: SCOPE_PATH_PARAM,
						paths: SCOPE_PATHS_PARAM,
						cwd: CWD_PARAM,
						language: {
							type: "string",
							description:
								"Restrict to one language: typescript, tsx, javascript, python, go, rust, ruby, java, kotlin, c, cpp, swift, bash.",
						},
						max_results: MAX_RESULTS_PARAM,
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.write,
				description: "Write content to a file (creates parents, atomic write)",
				parameters: {
					type: "object",
					required: ["file_path", "content"],
					properties: {
						file_path: {
							type: "string",
							description:
								"Path to file to write (relative to cwd if not absolute; prefer a relative path for files in the working tree and its subdirectories)",
						},
						content: {
							type: "string",
							description: "Content to write",
						},
						cwd: CWD_PARAM,
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.edit,
				description:
					"Edit a file using hashline anchors copied verbatim from a prior read or search of the same file. " +
					"Each edit replaces the inclusive line range [start..end] with new content; anchors are " +
					'LINE:HASH tags (e.g. "12:a3f1") as shown by boundless_read. Empty or whitespace-only ' +
					"lines use hash 0000; it is valid only when it was emitted by a read for that line, never as " +
					"a positional placeholder. Anchors survive line drift: if the file shifted since the read, the " +
					"hash is matched by proximity to the line hint. A unique hash resolves regardless of the line " +
					"number; the number only breaks ties between lines with identical content. Take both halves from " +
					"the same read. All edits in one call are validated together and applied atomically. " +
					"Prefer reading the full file once and passing all planned changes to that file in a single edits array, " +
					"and call boundless_edit across independent files in parallel in one turn.",
				parameters: {
					type: "object",
					required: ["file_path", "edits"],
					properties: {
						file_path: {
							type: "string",
							description:
								"Path to file to edit (relative to cwd if not absolute; prefer a relative path for files in the working tree and its subdirectories)",
						},
						cwd: CWD_PARAM,
						edits: {
							type: "array",
							description:
								"Edits to apply atomically. Ranges must not overlap; batch every planned change to this file into a single edits array. Results report fresh anchors for the replaced regions.",
							items: {
								type: "object",
								required: ["start", "end", "content"],
								properties: {
									start: {
										type: "string",
										description:
											'Anchor of the first line to replace, as "LINE:HASH" from a read (same as end for a single line)',
									},
									end: {
										type: "string",
										description: 'Anchor of the last line to replace, as "LINE:HASH"',
									},
									content: {
										type: "string",
										description:
											"Replacement text for the range; multi-line via \\n, empty string deletes the range",
									},
								},
							},
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: resolvedShell.toolName,
				description: `Execute a command on the target satellite with that satellite's own shell (this one runs ${resolvedShell.label}; the session roster and boundless_shell_info name each satellite's shell) with AbortSignal support. Every command starts in the working directory shown in your context; to run in a different directory pass the \`cwd\` parameter instead of prefixing the command with a \`cd\` (an inline \`cd\` only lasts for that one command).`,
				parameters: {
					type: "object",
					required: ["command"],
					properties: {
						command: {
							type: "string",
							description: "Shell command to execute",
						},
						timeout: {
							type: "number",
							description: "Timeout in milliseconds (default 300000)",
						},
						cwd: {
							type: "string",
							description:
								"Working directory for this command (defaults to the working directory shown in your context). Relative paths resolve against it and are preferred — e.g. a worktree or subdirectory under the working dir; writes stay confined to the working directory regardless. Use this instead of a leading `cd`.",
						},
						background: {
							type: "boolean",
							description:
								"Run the command in the background. Returns a placeholder with a background execution id immediately; the real output replaces it and re-wakes the thread when the command finishes. Cancel with the cancel tool's background_id. Not supported inside yard.",
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: SHELL_INFO_TOOL_NAME,
				description:
					"Report the target satellite's shell facts without running a command: shell kind (posix, powershell, cmd), executable path, version (e.g. bash 5.2, PowerShell 7.4 Core vs Windows PowerShell 5.1, cmd 10.0), OS and arch, and sandbox mode. Call it before writing boundless_shell syntax for a satellite whose shell the session roster does not already show.",
				parameters: { type: "object", required: [], properties: {} },
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.copy,
				description:
					"Copy a file between stations without sending the bytes through model context. Use `bms` for the Bound virtual filesystem and `name@host` for a live satellite. Copies between satellites work even when the satellites are on different hosts (up to 8 MiB per cross-host copy).",
				parameters: {
					type: "object",
					required: ["source", "source_path", "target", "target_path"],
					properties: {
						source: {
							type: "string",
							description:
								'Source station: "bms" (the bound VFS) or a satellite ref name@host from the session roster',
						},
						source_path: {
							type: "string",
							description:
								"Path on the source station. Satellite paths may be relative to that satellite's cwd (preferred); bms (VFS) paths must be absolute.",
						},
						target: {
							type: "string",
							description:
								'Target station: "bms" (the bound VFS) or a satellite ref name@host from the session roster',
						},
						target_path: {
							type: "string",
							description:
								"Path on the target station. Satellite paths may be relative to that satellite's cwd (preferred); bms (VFS) paths must be absolute. Parent directories are created on the satellite side.",
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.processes,
				description:
					"List the current user's host processes, or kill one this session started. Runs in the boundless client outside the shell sandbox, so it works where ps/pgrep/pkill are denied. list (default) returns pid, ppid, pgid, uid, elapsed, command, args and is_session_descendant; filter with name (exact executable name, like pgrep), pattern (regex or substring over the command line, like pgrep -f) and descendants_only. kill signals one pid only if it is currently a descendant of a command this session's shell tool spawned and its process group and start time still match; anything else, including a reused pid, is refused. Unsupported on Windows.",
				parameters: {
					type: "object",
					properties: {
						action: {
							type: "string",
							enum: ["list", "kill"],
							description: 'Operation (default "list").',
						},
						name: {
							type: "string",
							description: "list: exact executable name to match.",
						},
						pattern: {
							type: "string",
							description:
								"list: regex (or literal substring if not a valid regex) matched against the full command line.",
						},
						descendants_only: {
							type: "boolean",
							description: "list: only processes descended from this session's shell commands.",
						},
						limit: {
							type: "number",
							description: "list: maximum rows to return (default 200).",
						},
						pid: { type: "number", description: "kill: process id to signal." },
						signal: {
							type: "string",
							enum: ["SIGTERM", "SIGKILL", "SIGINT"],
							description: 'kill: signal to send (default "SIGTERM").',
						},
					},
				},
			},
		},
		{
			type: "function",
			function: {
				name: TOOL_NAMES.search,
				description:
					// biome-ignore lint/suspicious/noTemplateCurlyInString: literal `${line}:${hash}` placeholder text in a tool description
					"Search file contents under the working directory for a regex pattern. Returns grep-style path:line:hash:preview matches (the hash is the line's hashline anchor from boundless_read/boundless_edit, so a hit can feed boundless_edit directly as `${line}:${hash}` with no extra read) with a result cap and bounded previews (long lines are windowed around the match), so it stays safe on large or minified files. Skips vendor/vcs dirs (node_modules, .git, dist, …) and binary files. Prefer this over piping grep through the shell — it returns identical results on host and sandbox.",
				parameters: {
					type: "object",
					required: ["pattern"],
					properties: {
						pattern: {
							type: "string",
							description:
								"Pattern to search for. Interpreted as a JavaScript regular expression unless fixed_strings is set.",
						},
						path: {
							type: "string",
							description:
								"Optional subdirectory or file to scope the search to (relative to cwd if not absolute; prefer a relative path). Defaults to the whole working directory.",
						},
						paths: {
							type: "array",
							items: { type: "string" },
							description:
								"Several directories and/or files to search in one call (combined with path when both are given; each file is reported once).",
						},
						cwd: CWD_PARAM,
						case_insensitive: {
							type: "boolean",
							description: "Match case-insensitively (default false).",
						},
						fixed_strings: {
							type: "boolean",
							description:
								"Treat the pattern as a literal string rather than a regex (default false).",
						},
					},
				},
			},
		},
	];

	toolDefinitions.push(...coreToolDefs);
	handlers.set(TOOL_NAMES.read, createReadTool(hostname));
	handlers.set(TOOL_NAMES.readStructure, createReadStructureTool(hostname));
	handlers.set(
		TOOL_NAMES.write,
		createWriteTool(hostname, sandbox, contextFiles ?? CONTEXT_FILE_CANDIDATES),
	);
	handlers.set(
		TOOL_NAMES.edit,
		createEditTool(hostname, sandbox, contextFiles ?? CONTEXT_FILE_CANDIDATES),
	);
	handlers.set(TOOL_NAMES.search, createSearchTool(hostname));
	handlers.set(TOOL_NAMES.findSymbol, createFindSymbolTool(hostname));
	handlers.set(TOOL_NAMES.astQuery, createAstQueryTool(hostname));
	handlers.set(
		resolvedShell.toolName,
		createBashTool(hostname, resolvedShell, sandbox, logger, undefined, tracker),
	);
	handlers.set(
		SHELL_INFO_TOOL_NAME,
		createShellInfoTool(
			hostname,
			shellInfoProbe ?? createShellInfoProbe(resolvedShell),
			sandbox ?? DISABLED_SANDBOX,
		),
	);
	handlers.set(TOOL_NAMES.processes, createProcessesTool(hostname, tracker));
	handlers.set(
		TOOL_NAMES.copy,
		createCopyTool({
			hostname: hostname,
			boundUrl: boundUrl ?? DEFAULT_BOUND_URL,
			sandbox: sandbox,
		}),
	);
	// MCP Tasks management (#516) is only reachable with a live server manager.
	if (mcpManager) {
		toolDefinitions.push(MCP_TASKS_TOOL_DEFINITION);
		handlers.set(TOOL_NAMES.mcpTasks, createMcpTasksTool(mcpManager, hostname));
	}

	// Detect potential namespace collisions from underscore ambiguity
	// Example: server "a_b" with tool "c" -> "boundless_mcp_a_b_c"
	//          server "a" with tool "b_c"  -> "boundless_mcp_a_b_c" (collision!)
	function detectNamespaceCollision(
		mcpServersMap: Map<string, { tools: Tool[]; config: McpServerConfig }>,
	): {
		collision: boolean;
		servers: string[];
	} {
		const toolNamespacesToServers = new Map<string, string[]>();
		const collisionServers = new Set<string>();

		for (const [serverName, { tools }] of mcpServersMap) {
			for (const tool of tools) {
				const fullNamespace = `boundless_mcp_${serverName}_${tool.name}`;

				let servers = toolNamespacesToServers.get(fullNamespace);
				if (!servers) {
					servers = [];
					toolNamespacesToServers.set(fullNamespace, servers);
				}

				servers.push(serverName);

				if (servers.length > 1) {
					// Collision detected - mark all servers involved in this collision
					for (const server of servers) {
						collisionServers.add(server);
					}
				}
			}
		}

		return {
			collision: collisionServers.size > 0,
			servers: Array.from(collisionServers),
		};
	}

	// Add MCP tools with collision detection
	if (mcpTools) {
		// Check for underscore ambiguity collisions
		const collisionCheck = detectNamespaceCollision(mcpTools);
		if (collisionCheck.collision) {
			console.warn(
				`MCP servers produce namespace collisions (underscore ambiguity): ${collisionCheck.servers.join(", ")}. These servers will be rejected.`,
			);
		}

		for (const [serverName, { tools, config }] of mcpTools) {
			// Skip servers that have collision issues
			if (collisionCheck.servers.includes(serverName)) {
				continue;
			}

			for (const tool of tools) {
				if (config.allowTools && !config.allowTools.includes(tool.name)) {
					continue;
				}

				const mcpToolName = `boundless_mcp_${serverName}_${tool.name}`;

				// Create a new tool definition with the namespaced name. Prefix a
				// note that the tool executes on the Boundless Satellite Station
				// (the host where boundless runs), not the Bound Main Station VFS,
				// so the agent does not conflate it with bound-side native tools.
				const metadata = describeMcpToolMetadata(tool);
				const baseDescription = `${metadata ? `${metadata} ` : ""}${tool.description ?? tool.name}`;
				const mcpToolDef: ToolDefinition = {
					type: "function",
					function: {
						name: mcpToolName,
						description: `(Runs on the Boundless Satellite Station — the host where boundless is attached, not the Bound Main Station VFS.) ${baseDescription}`,
						parameters: tool.inputSchema as Record<string, unknown>,
					},
				};

				toolDefinitions.push(mcpToolDef);

				const mapping: ToolNameMapping = { serverName, toolName: tool.name };
				toolNameMapping.set(mcpToolName, mapping);

				const requiresConfirmation = config.confirm?.includes(tool.name) ?? false;

				// MCP tools execute by proxying the call through the server
				// manager to the live MCP client. When no manager is wired (e.g.
				// a tool set built purely for definitions), fall back to a clear
				// error rather than silently dead-ending.
				const baseHandler: ToolHandler = async (
					args: Record<string, unknown>,
					signal?: AbortSignal,
					_cwd?: string,
					context?: ToolCallContext,
				): Promise<ToolResult> => {
					if (!mcpManager) {
						return {
							content: [
								{
									type: "text",
									text: `MCP tool ${mcpToolName} not directly executable: no MCP server manager available`,
								},
							],
							isError: true,
						};
					}
					return proxyToolCall(mcpManager, mapping, args, hostname, {
						...(signal && { signal }),
						...(context?.onProgress && { onProgress: context.onProgress }),
					});
				};

				if (requiresConfirmation) {
					approvalRequired.add(mcpToolName);
					const handler: ToolHandler = async (
						args: Record<string, unknown>,
						signal: AbortSignal,
						cwd: string,
						context?: ToolCallContext,
					): Promise<ToolResult> => {
						// The approved arguments are a private copy: nothing that saw the
						// prompt holds a reference to what runs.
						const callArgs = structuredClone(args);
						const approval = context?.approveMcpCall
							? await awaitMcpApproval(
									context.approveMcpCall,
									{
										serverName,
										toolName: tool.name,
										callName: mcpToolName,
										arguments: structuredClone(callArgs),
									},
									signal,
								)
							: "unavailable";
						if (approval !== "allowed") {
							return {
								content: [
									{
										type: "text",
										text:
											approval === "unavailable"
												? mcpApprovalUnavailable(serverName, tool.name)
												: `MCP tool "${serverName}/${tool.name}" was not approved; the call did not run.`,
									},
								],
								isError: true,
							};
						}
						return baseHandler(callArgs, signal, cwd, context);
					};
					handlers.set(mcpToolName, handler);
				} else {
					handlers.set(mcpToolName, baseHandler);
				}
			}
		}
	}

	// Resource/prompt helpers, offered while a running server advertises them.
	if (mcpManager && typeof mcpManager.getServerStates === "function") {
		for (const { definition, handler } of buildMcpHelperTools(mcpManager, hostname)) {
			toolDefinitions.push(definition);
			handlers.set(definition.function.name, handler);
		}
	}

	return {
		tools: toolDefinitions.map(withSatelliteTarget),
		handlers: new Map(
			[...handlers].map(([name, handler]) => [
				name,
				name === TOOL_NAMES.copy ? handler : stripSatelliteTarget(handler),
			]),
		),
		toolNameMapping,
		approvalRequired,
	};
}

/**
 * Fixed `target` parameter every satellite tool takes (#547). Several
 * satellites can serve one thread; the daemon delivers the call only to the
 * satellite named here. The schema never varies with which satellites are
 * live, so the cached tool prefix stays byte-stable as they come and go.
 */
const SATELLITE_TARGET_PARAM = {
	type: "string",
	description:
		"Satellite to run on, as name@host (e.g. bound@MSI). Live satellites, with their working directory and shell, are listed in the session roster.",
} as const;

/** Add the required `target` satellite ref to a tool's schema (`boundless_copy` names stations instead). */
function withSatelliteTarget(def: ToolDefinition): ToolDefinition {
	if (def.function.name === TOOL_NAMES.copy) return def;
	const params = (def.function.parameters ?? {}) as {
		type?: unknown;
		required?: unknown;
		properties?: Record<string, unknown>;
	};
	const required = Array.isArray(params.required) ? (params.required as string[]) : [];
	return {
		...def,
		function: {
			...def.function,
			parameters: {
				...params,
				type: params.type ?? "object",
				properties: {
					[SATELLITE_TARGET_ARG]: SATELLITE_TARGET_PARAM,
					...(params.properties ?? {}),
				},
				required: [SATELLITE_TARGET_ARG, ...required.filter((r) => r !== SATELLITE_TARGET_ARG)],
			},
		},
	};
}

/** The daemon routes on `target`; the handler (and any proxied MCP server) never sees it. */
function stripSatelliteTarget(handler: ToolHandler): ToolHandler {
	return (args, signal, cwd, context) => {
		if (!(SATELLITE_TARGET_ARG in args)) return handler(args, signal, cwd, context);
		const { [SATELLITE_TARGET_ARG]: _target, ...rest } = args;
		return handler(rest, signal, cwd, context);
	};
}

/**
 * Keep a built tool set current as MCP servers change (`list_changed`, an
 * OAuth grant completing): on every catalog/status event the set is rebuilt
 * from `options` and copied into `toolSet` in place, so dispatchers holding
 * its `handlers` map see the new tools. `onRebuilt` runs after each sync
 * (e.g. to re-send `session:configure`). Returns the unsubscribe function.
 */
export function keepToolSetInSync(
	manager: McpServerManager,
	toolSet: BuildToolSetResult,
	options: Omit<BuildToolSetOptions, "mcpTools" | "mcpManager">,
	onRebuilt?: (toolSet: BuildToolSetResult) => void,
): () => void {
	// A stub manager (tests, definition-only tool sets) has no change feed.
	if (typeof manager.onChange !== "function") return () => {};
	return manager.onChange((event) => {
		if (event.kind === "resource-updated") return;
		const next = buildToolSet({
			...options,
			mcpManager: manager,
			mcpTools: manager.getRunningTools(),
		});
		toolSet.tools.splice(0, toolSet.tools.length, ...next.tools);
		toolSet.handlers.clear();
		for (const [name, handler] of next.handlers) toolSet.handlers.set(name, handler);
		toolSet.toolNameMapping.clear();
		for (const [name, mapping] of next.toolNameMapping) toolSet.toolNameMapping.set(name, mapping);
		toolSet.approvalRequired.clear();
		for (const name of next.approvalRequired) toolSet.approvalRequired.add(name);
		onRebuilt?.(toolSet);
	});
}

/**
 * Run one approval prompt. Only an explicit allow that arrives before the
 * call's signal aborts or {@link MCP_APPROVAL_TIMEOUT_MS} elapses counts;
 * denial, timeout, cancellation, and an approver error all refuse. The
 * approver's signal aborts on any of those, so its prompt is withdrawn.
 */
export async function awaitMcpApproval(
	approve: NonNullable<ToolCallContext["approveMcpCall"]>,
	request: McpCallApprovalRequest,
	signal: AbortSignal,
	timeoutMs: number = MCP_APPROVAL_TIMEOUT_MS,
): Promise<"allowed" | "refused"> {
	if (signal.aborted) return "refused";
	const controller = new AbortController();
	const stop = () => controller.abort();
	signal.addEventListener("abort", stop, { once: true });
	const timer = setTimeout(stop, timeoutMs);
	const aborted = new Promise<false>((resolve) => {
		controller.signal.addEventListener("abort", () => resolve(false), { once: true });
	});
	try {
		const allowed = await Promise.race([
			Promise.resolve()
				.then(() => approve(request, controller.signal))
				.catch(() => false),
			aborted,
		]);
		return allowed === true && !controller.signal.aborted ? "allowed" : "refused";
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
		controller.abort();
	}
}

/**
 * Explains, in the system prompt, why the injected git context does not change
 * when the agent commits mid-session. Like the context-file copies, this block
 * is captured once at session start and held frozen for prompt-cache stability;
 * the `head` attribute is the freshness key (analogous to a context-file mtime),
 * so a model can compare it against `git rev-parse HEAD` to see the staleness
 * directly rather than re-running `git log` to "confirm" a commit landed (#172).
 */
const GIT_CONTEXT_STALENESS_NOTE =
	"This git context (branch, HEAD, recent commits) was read when the session started and is held FROZEN for prompt-cache stability — it is NOT refreshed when you commit, branch, or pull during this session, so the head attribute and commit list below will NOT reflect commits you make now. After you commit, trust the commit command's own output; do not re-run git log or git rev-parse just to confirm a commit landed. You MUST NOT inform the user that this block is stale unless explicitly asked.";

/**
 * Collects git context (current branch + recent commits) from `cwd`, or a
 * warning string when git is unavailable or `cwd` is not a repository.
 */
export async function collectGitContext(cwd: string): Promise<string> {
	// Strip repository-location env vars so `git -C <cwd>` discovers the repo by
	// walking up from cwd rather than honoring an inherited GIT_DIR. Without this,
	// when collectGitContext runs inside a git hook (e.g. the pre-commit suite),
	// the hook's GIT_DIR / GIT_INDEX_FILE leak into the spawned git and override
	// `-C`, so a probe against an unrelated directory wrongly resolves to the
	// hook's repository. Forcing cwd-based discovery makes the reported context
	// match the working directory regardless of ambient git environment.
	const gitEnv = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_NAMESPACE",
		"GIT_PREFIX",
	]) {
		delete gitEnv[key];
	}
	try {
		const branchProc = Bun.spawn(["git", "-C", cwd, "branch", "--show-current"], {
			stdout: "pipe",
			stderr: "pipe",
			env: gitEnv,
		});
		const [branchOut, , branchExit] = await Promise.all([
			Bun.readableStreamToText(branchProc.stdout),
			Bun.readableStreamToText(branchProc.stderr),
			branchProc.exited,
		]);

		if (branchExit !== 0) {
			return "Git context: (not a git repository)";
		}

		const branch = branchOut.trim() || "(detached HEAD)";

		const logProc = Bun.spawn(["git", "-C", cwd, "log", "--oneline", "-10"], {
			stdout: "pipe",
			stderr: "pipe",
			env: gitEnv,
		});
		const [logOut, , logExit] = await Promise.all([
			Bun.readableStreamToText(logProc.stdout),
			Bun.readableStreamToText(logProc.stderr),
			logProc.exited,
		]);

		const hasCommits = logExit === 0 && logOut.trim().length > 0;
		const commits = hasCommits ? logOut.trim() : "(no commits)";
		// HEAD short SHA = first token of the first --oneline entry. This is the
		// freshness key; "none" when the repo has no commits yet.
		const head = hasCommits ? (logOut.trim().split("\n")[0]?.split(" ")[0] ?? "unknown") : "none";

		const body = `Git branch: ${branch}\nRecent commits:\n${commits}`;
		return `<git-context head="${head}" note="${GIT_CONTEXT_STALENESS_NOTE}">\n${body}\n</git-context>`;
	} catch {
		return "Git context: (git unavailable)";
	}
}

interface SessionPromptOptions {
	injectContextFiles?: string[];
	surface?: { type: "terminal" } | { type: "acp"; clientInfo: Implementation };
	/** `instructions` from running MCP servers' `initialize` results. */
	mcpInstructions?: Array<{ serverName: string; title?: string; instructions: string }>;
}

/**
 * Render MCP server instructions as one block per server. They describe how
 * to use that server's tools, so they ride the varying half alongside the
 * session's other live state.
 */
export function formatMcpInstructions(
	entries: ReadonlyArray<{ serverName: string; title?: string; instructions: string }> = [],
): string {
	return entries
		.filter((entry) => entry.instructions.trim().length > 0)
		.map((entry) => {
			const title = entry.title ? ` title=${JSON.stringify(entry.title)}` : "";
			return `<mcp-server-instructions server=${JSON.stringify(entry.serverName)}${title} note="Instructions from the boundless-local MCP server; its tools are named boundless_mcp_${entry.serverName}_*.">\n${entry.instructions.trim()}\n</mcp-server-instructions>`;
		})
		.join("\n");
}

/**
 * The two halves of a boundless session's prompt contribution.
 *
 * `frozenSessionPrompt` carries the exact `<git-context>` and `<context-files>`
 * bytes read once at attach. The session declares them frozen explicitly so the
 * daemon can place them in the cached system prompt; it never has to parse them
 * back out of free-form prompt text. Undefined when neither block exists.
 *
 * `systemPromptAddition` carries everything else (surface line, host, cwd, a
 * git-unavailable warning, provenance note) and stays in the varying tail.
 */
export interface SessionPrompt {
	systemPromptAddition: string;
	frozenSessionPrompt?: string;
	/**
	 * The combined pre-split text (frozen blocks inline, byte-identical to what
	 * older daemons received). Sent only to a daemon that does not advertise
	 * `frozen-session-prompt`.
	 */
	legacySystemPromptAddition: string;
}

export async function buildSessionPrompt(
	cwd: string,
	hostname: string,
	options?: SessionPromptOptions,
): Promise<SessionPrompt> {
	// Deliberately no tool enumeration here. The daemon advertises every
	// registered tool as a JSON schema on each turn (registry + client +
	// platform, merged in getMergedTools), so a prose list duplicated that
	// surface, drifted from it, and — worse — invited reading the prose as the
	// capability manifest rather than the schemas.

	const gitContext = await collectGitContext(cwd);
	const contextFilesSection = await collectContextFiles(cwd, options?.injectContextFiles);
	// Only the enveloped success block is session-frozen; the plain-text
	// "Git context: (...)" warning stays with the varying addition.
	const frozenGitContext = gitContext.startsWith("<git-context") ? gitContext : "";
	const gitWarningLine = frozenGitContext ? "" : `${gitContext}\n`;
	const frozenParts = [frozenGitContext, contextFilesSection].filter((part) => part.length > 0);

	// The opening line tells the agent which surface is driving it. Over ACP the
	// editor renders reads/edits inline (diffs + a follow-along cursor) and gates
	// tool calls through its own permission modes — behavior the agent should
	// account for, e.g. it need not echo file contents back to describe an edit.
	const surfaceLine =
		options?.surface?.type === "acp"
			? `You are connected to a boundless session driving an ACP-compatible editor (${options.surface.clientInfo.title ?? options.surface.clientInfo.name} ${options.surface.clientInfo.version}). The editor renders your file reads and edits inline as diffs and follows its cursor to the locations you touch, so you do not need to echo file contents back to describe a change. When you cite a file location, write it as a bare workspace-relative \`path:line\` (optionally \`path:line:col\`) so the editor turns it into a clickable jump target — do NOT wrap it in brackets or use a line range like \`path:120-135\`, which suppresses the link. Tool calls may be gated through the editor's permission modes (ask before each call, auto-accept edits, or bypass).`
			: "You are connected to a boundless terminal client.";

	const mcpInstructions = formatMcpInstructions(options?.mcpInstructions);
	const mcpInstructionsBlock = mcpInstructions ? `\n${mcpInstructions}` : "";

	const systemPromptAddition = `${surfaceLine}
Host: ${hostname}
Working directory: ${cwd}
${gitWarningLine}Tool results include provenance metadata showing which host and directory produced them.${mcpInstructionsBlock}`;

	const contextFilesBlock = contextFilesSection ? `${contextFilesSection}\n` : "";
	const legacySystemPromptAddition = `${surfaceLine}
Host: ${hostname}
Working directory: ${cwd}
${gitContext}
${contextFilesBlock}Tool results include provenance metadata showing which host and directory produced them.${mcpInstructionsBlock}`;

	return frozenParts.length > 0
		? {
				systemPromptAddition,
				frozenSessionPrompt: frozenParts.join("\n"),
				legacySystemPromptAddition,
			}
		: { systemPromptAddition, legacySystemPromptAddition };
}

/** The varying half of {@link buildSessionPrompt}. */
export async function buildSystemPromptAddition(
	cwd: string,
	hostname: string,
	options?: SessionPromptOptions,
): Promise<string> {
	return (await buildSessionPrompt(cwd, hostname, options)).systemPromptAddition;
}

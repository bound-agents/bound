import { Box, Text, useInput } from "ink";
import type React from "react";
import { useEffect, useState } from "react";
import type { McpServerConfig } from "../../config";
import type { McpServerManager, McpServerState } from "../../mcp/manager";
import { ActionBar, Badge, ModalOverlay, SelectList } from "../components";
import { useTerminalSize } from "../hooks/useTerminalSize";
import { tokens } from "../theme";

export interface McpViewProps {
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	/**
	 * Apply a new server list: persist it to `mcp.json`, reconcile the running
	 * servers, and re-send `session:configure` (R-BL18). A rejection is shown
	 * in the view.
	 */
	onConfigChange: (configs: McpServerConfig[]) => void | Promise<void>;
	onCancel: () => void;
}

type Mode =
	| { kind: "list" }
	| { kind: "confirm-delete"; name: string }
	| { kind: "add-name"; name: string }
	| { kind: "add-url"; name: string; url: string };

/** Tool names shown in an expanded row before the remainder is summarized. */
const MAX_DETAIL_TOOLS = 20;

/**
 * Secondary lines under a server row: `serverInfo`, catalog counts, the
 * first line of its instructions, and a pending authorization URL.
 */
export function serverDetailLines(state: Partial<McpServerState> | undefined): string[] {
	if (!state) return [];
	const lines: string[] = [];
	if (state.authUrl) lines.push(`authorize: ${state.authUrl}`);
	if (state.serverInfo) {
		const { name, title, version } = state.serverInfo;
		lines.push(`${title ? `${title} (${name})` : name} v${version}`);
	}
	if (state.status === "running") {
		const counts = [
			`${state.tools?.length ?? 0} tools`,
			`${state.resources?.length ?? 0} resources`,
			`${state.resourceTemplates?.length ?? 0} templates`,
			`${state.prompts?.length ?? 0} prompts`,
		];
		if (state.subscriptions && state.subscriptions.length > 0) {
			counts.push(`${state.subscriptions.length} subscribed`);
		}
		lines.push(counts.join(" · "));
	}
	const instructions = state.instructions?.trim().split("\n")[0];
	if (instructions) {
		lines.push(
			`instructions: ${instructions.length > 100 ? `${instructions.slice(0, 99)}…` : instructions}`,
		);
	}
	return lines;
}

/** Lines an expanded row adds: the endpoint and the server's tool names. */
export function serverExpandedLines(
	config: McpServerConfig,
	state: Partial<McpServerState> | undefined,
): string[] {
	const lines = [
		config.transport === "http"
			? `url: ${config.url}`
			: `command: ${[config.command, ...(config.args ?? [])].join(" ")}`,
	];
	const tools = state?.status === "running" ? (state.tools ?? []) : [];
	if (state?.status !== "running") {
		lines.push("tools: available once the server is running");
	} else if (tools.length === 0) {
		lines.push("tools: none");
	} else {
		const shown = tools.slice(0, MAX_DETAIL_TOOLS).map((tool) => tool.name);
		const rest = tools.length - shown.length;
		lines.push(`tools: ${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}`);
	}
	return lines;
}

/** Validate an inline-added http server; returns an error message or null. */
export function validateNewServer(
	name: string,
	url: string,
	existing: McpServerConfig[],
): string | null {
	if (!name) return "Name is required";
	if (existing.some((config) => config.name === name)) return `Server '${name}' already exists`;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return `Invalid URL: ${url || "(empty)"}`;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return "URL must start with http:// or https://";
	}
	return null;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * McpView: Modal overlay for the boundless MCP servers in `mcp.json`.
 *
 * Space enables/disables the highlighted server, `d` removes it after a
 * confirmation, Enter expands its endpoint and tool list, and `a` adds a
 * remote http server from an inline name + URL prompt.
 */
export function McpView({
	mcpManager,
	mcpConfigs,
	onConfigChange,
	onCancel,
}: McpViewProps): React.ReactElement {
	const { rows: termRows } = useTerminalSize();
	const [mode, setMode] = useState<Mode>({ kind: "list" });
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [, setRevision] = useState(0);

	// Re-render on status and catalog changes so badges track the manager.
	useEffect(() => {
		if (typeof mcpManager.onChange !== "function") return;
		return mcpManager.onChange(() => setRevision((n) => n + 1));
	}, [mcpManager]);

	const serverStates = mcpManager.getServerStates();
	const items = mcpConfigs.map((config) => ({ config, state: serverStates.get(config.name) }));

	const apply = async (next: McpServerConfig[]) => {
		setBusy(true);
		setError(null);
		try {
			await onConfigChange(next);
		} catch (err) {
			setError(errorText(err));
		} finally {
			setBusy(false);
			setRevision((n) => n + 1);
		}
	};

	const toggle = (name: string) => {
		void apply(
			mcpConfigs.map((config) =>
				config.name === name ? { ...config, enabled: !config.enabled } : config,
			),
		);
	};

	const remove = (name: string) => {
		void apply(mcpConfigs.filter((config) => config.name !== name));
	};

	const toggleExpanded = (name: string) => {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const submitAdd = (name: string, url: string) => {
		const problem = validateNewServer(name, url, mcpConfigs);
		if (problem) {
			setError(problem);
			return;
		}
		setMode({ kind: "list" });
		void apply([...mcpConfigs, { transport: "http", name, url, enabled: true }]);
	};

	useInput((input, key) => {
		if (busy || key.escape) return;
		if (mode.kind === "list") {
			// Space and d act on a row, so SelectList's onKey handles them with
			// its live highlight; a key right after an arrow sees the new row.
			if (input === "a") {
				setError(null);
				setMode({ kind: "add-name", name: "" });
			}
			return;
		}
		if (mode.kind === "confirm-delete") {
			if (input === "y" || input === "Y") {
				setMode({ kind: "list" });
				remove(mode.name);
			} else if (input === "n" || input === "N") {
				setMode({ kind: "list" });
			}
			return;
		}
		// Inline text prompt for the add flow.
		const field = mode.kind === "add-name" ? mode.name : mode.url;
		let nextField = field;
		if (key.return) {
			if (mode.kind === "add-name") {
				const name = mode.name.trim();
				const problem = !name
					? "Name is required"
					: mcpConfigs.some((config) => config.name === name)
						? `Server '${name}' already exists`
						: null;
				setError(problem);
				if (!problem) setMode({ kind: "add-url", name, url: "" });
			} else {
				submitAdd(mode.name, mode.url.trim());
			}
			return;
		}
		if (key.backspace || key.delete) nextField = field.slice(0, -1);
		else if (input && !key.ctrl && !key.meta && !key.tab && !key.upArrow && !key.downArrow) {
			nextField = field + input.replace(/[\r\n\t]/g, "");
		}
		if (nextField === field) return;
		setMode(
			mode.kind === "add-name"
				? { kind: "add-name", name: nextField }
				: { kind: "add-url", name: mode.name, url: nextField },
		);
	});

	const onDismiss = () => {
		if (busy) return;
		if (mode.kind !== "list") {
			setError(null);
			setMode({ kind: "list" });
			return;
		}
		onCancel();
	};

	const actions =
		mode.kind === "confirm-delete"
			? [
					{ keys: "y", label: "remove" },
					{ keys: "n", label: "keep" },
				]
			: mode.kind === "add-name"
				? [
						{ keys: "Enter", label: "next" },
						{ keys: "Esc", label: "cancel" },
					]
				: mode.kind === "add-url"
					? [
							{ keys: "Enter", label: "add" },
							{ keys: "Esc", label: "cancel" },
						]
					: items.length === 0
						? [
								{ keys: "a", label: "add" },
								{ keys: "Esc", label: "back" },
							]
						: [
								{ keys: "space", label: "enable/disable" },
								{ keys: "Enter", label: "details" },
								{ keys: "d", label: "remove" },
								{ keys: "a", label: "add" },
								{ keys: "Esc", label: "back" },
							];

	const body = (
		<ModalOverlay onDismiss={onDismiss}>
			<Box flexDirection="column">
				<Text bold>MCP Server Configuration</Text>

				{items.length === 0 ? (
					<Text color={tokens.warningNotice}>No servers configured</Text>
				) : (
					<Box marginTop={1}>
						<SelectList
							items={items}
							onSelect={(item) => {
								if (item) toggleExpanded(item.config.name);
							}}
							onKey={(input, _key, item) => {
								if (input === " ") toggle(item.config.name);
								else if (input === "d") {
									setMode({ kind: "confirm-delete", name: item.config.name });
								}
							}}
							onCancel={onCancel}
							handleCancelKeys={false}
							isActive={mode.kind === "list" && !busy}
							wheel
							renderItem={(item, selected) => (
								<Box flexDirection="column">
									<Box>
										<Text color={selected ? tokens.selectionCaret : undefined}>
											{selected ? "› " : "  "}
										</Text>
										<Text>{item.config.name}</Text>
										<Text> [</Text>
										<Badge
											status={item.state?.status === "running" ? "connected" : "disconnected"}
										/>
										<Text>]</Text>
										{!item.config.enabled && <Text color={tokens.warningNotice}> (disabled)</Text>}
										{item.state?.status === "auth-required" && (
											<Text color={tokens.warningNotice}> (authorization required)</Text>
										)}
										{item.state?.error && item.state.status !== "auth-required" && (
											<Text color={tokens.failureIndicator}> {item.state.error}</Text>
										)}
									</Box>
									{serverDetailLines(item.state).map((line) => (
										<Text key={line} dimColor>
											{"    "}
											{line}
										</Text>
									))}
									{expanded.has(item.config.name) &&
										serverExpandedLines(item.config, item.state).map((line) => (
											<Text key={`expanded-${line}`} dimColor>
												{"    "}
												{line}
											</Text>
										))}
								</Box>
							)}
						/>
					</Box>
				)}

				{mode.kind === "confirm-delete" && (
					<Text color={tokens.warningNotice}>Remove '{mode.name}' from mcp.json? (y/n)</Text>
				)}
				{mode.kind === "add-name" && (
					<Text>
						New http server name: <Text color={tokens.commandHighlight}>{mode.name}</Text>█
					</Text>
				)}
				{mode.kind === "add-url" && (
					<Text>
						URL for '{mode.name}': <Text color={tokens.commandHighlight}>{mode.url}</Text>█
					</Text>
				)}
				{busy && <Text color={tokens.bannerInfo}>Applying…</Text>}
				{error && <Text color={tokens.bannerError}>Error: {error}</Text>}

				<Box marginTop={1}>
					<ActionBar actions={actions} />
				</Box>
			</Box>
		</ModalOverlay>
	);

	// Clip to the terminal height; the wheel moves the selection (#399).
	return (
		<Box flexDirection="column" height={Math.max(1, termRows - 1)} overflow="hidden">
			{body}
		</Box>
	);
}

import { Box, Text } from "ink";
import type React from "react";
import type { McpServerConfig } from "../../config";
import type { McpServerManager, McpServerState } from "../../mcp/manager";
import { ActionBar, Badge, ModalOverlay, SelectList } from "../components";
import { useTerminalSize } from "../hooks/useTerminalSize";
import { tokens } from "../theme";

export interface McpViewProps {
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	onConfigChange: (configs: McpServerConfig[]) => void;
	onCancel: () => void;
}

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

/**
 * McpView: Modal overlay for MCP server configuration.
 *
 * View server list with status badges, server metadata, catalog counts, and
 * pending authorization URLs.
 */
export function McpView({
	mcpManager,
	mcpConfigs,
	onConfigChange: _onConfigChange,
	onCancel,
}: McpViewProps): React.ReactElement {
	const serverStates = mcpManager.getServerStates();
	const { rows: termRows } = useTerminalSize();

	const items = mcpConfigs.map((config) => ({ config, state: serverStates.get(config.name) }));

	const body = (
		<ModalOverlay onDismiss={onCancel}>
			<Box flexDirection="column">
				<Text bold>MCP Server Configuration</Text>

				{items.length === 0 ? (
					<Text color={tokens.warningNotice}>No servers configured</Text>
				) : (
					<Box marginTop={1}>
						<SelectList
							items={items}
							onSelect={() => {
								// TODO: implement selection action (toggle/edit)
							}}
							onCancel={onCancel}
							handleCancelKeys={false}
							wheel
							renderItem={(item) => (
								<Box flexDirection="column">
									<Box>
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
											{"  "}
											{line}
										</Text>
									))}
								</Box>
							)}
						/>
					</Box>
				)}

				<Box marginTop={1}>
					<ActionBar
						actions={[
							{ keys: "space", label: "toggle" },
							{ keys: "d", label: "delete" },
							{ keys: "a", label: "add" },
							{ keys: "Esc", label: "back" },
						]}
					/>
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

import { Box, Text } from "ink";
import type React from "react";
import type { McpServerConfig } from "../../config";
import type { McpServerManager } from "../../mcp/manager";
import { ActionBar, Badge, ModalOverlay, SelectList } from "../components";
import { useTerminalSize } from "../hooks/useTerminalSize";
import { tokens } from "../theme";

export interface McpViewProps {
	mcpManager: McpServerManager;
	mcpConfigs: McpServerConfig[];
	onConfigChange: (configs: McpServerConfig[]) => void;
	onCancel: () => void;
	/** Fullscreen mode (#399): clip to the terminal height; the wheel moves the selection. */
	fullscreen?: boolean;
}

/**
 * McpView: Modal overlay for MCP server configuration.
 *
 * View server list with status badges, add/remove/enable/disable
 */
export function McpView({
	mcpManager,
	mcpConfigs,
	onConfigChange: _onConfigChange,
	onCancel,
	fullscreen = false,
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
							wheel={fullscreen}
							renderItem={(item) => (
								<Box>
									<Text>{item.config.name}</Text>
									<Text> [</Text>
									<Badge status={item.state?.status === "running" ? "connected" : "disconnected"} />
									<Text>]</Text>
									{!item.config.enabled && <Text color={tokens.warningNotice}> (disabled)</Text>}
									{item.state?.error && (
										<Text color={tokens.failureIndicator}> {item.state.error}</Text>
									)}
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

	if (!fullscreen) return body;
	return (
		<Box flexDirection="column" height={Math.max(1, termRows - 1)} overflow="hidden">
			{body}
		</Box>
	);
}

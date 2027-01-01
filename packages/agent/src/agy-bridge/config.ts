/**
 * Harness-side configuration of the Antigravity MCP bridge
 * (2026-12-29-antigravity-external-turns.md R-ET130, R-ET131, R-ET132, R-ET134, R-ET135).
 */
import { randomBytes } from "node:crypto";
import type { UnkernelInternalRoute } from "@bound/sandbox";

/** The name and port the harness guest dials for the bridge (R-ET134). */
const BRIDGE_GUEST_HOST = "bound";
const BRIDGE_GUEST_PORT = 80;
export const BRIDGE_PATH = "/mcp";
const BRIDGE_SERVER_NAME = "bound";

/**
 * Bridge tools that can run for long, run by the harness as its own background
 * tasks (R-ET130). Declared per release.
 */
export const BRIDGE_BACKGROUND_TOOLS: readonly string[] = [
	"bms_bash",
	"aux",
	"yard",
	"boundless_shell",
	"boundless_bash",
	"boundless_pwsh",
	"boundless_cmd",
	"boundless_copy",
];

/**
 * Bridge tools agents use most, loaded eagerly so the model does not open a
 * schema file before it calls them (R-ET131). Declared per release.
 */
export const BRIDGE_EAGER_TOOLS: readonly string[] = [
	"bms_bash",
	"memory",
	"query",
	"aux",
	"boundless_read",
	"boundless_edit",
	"boundless_write",
	"boundless_search",
	"boundless_shell",
	"boundless_bash",
	"boundless_pwsh",
	"boundless_cmd",
];

/** A new bridge token of 256 random bits, base64url (R-ET135). */
export function generateBridgeToken(): string {
	return randomBytes(32).toString("base64url");
}

interface BridgeToolConfig {
	background?: "always";
	eager?: true;
}

export interface BridgeMcpConfig {
	mcpServers: {
		bound: {
			serverUrl: string;
			headers: { Authorization: string };
			timeoutSeconds: number;
			tools: Record<string, BridgeToolConfig>;
		};
	};
}

/**
 * The harness's `mcp_config.json`: the bridge as its only MCP server, reached
 * on the internal route with the token, with no call time limit (R-ET132).
 * With `offeredTools`, only tools the loop offers are named.
 */
export function buildBridgeMcpConfig(opts: {
	token: string;
	offeredTools?: readonly string[];
}): BridgeMcpConfig {
	if (opts.token === "") throw new Error("bridge token is empty");
	const offered = opts.offeredTools ? new Set(opts.offeredTools) : null;
	const tools: Record<string, BridgeToolConfig> = {};
	const entry = (name: string): BridgeToolConfig | null => {
		if (offered && !offered.has(name)) return null;
		tools[name] ??= {};
		return tools[name];
	};
	for (const name of BRIDGE_BACKGROUND_TOOLS) {
		const tool = entry(name);
		if (tool) tool.background = "always";
	}
	for (const name of BRIDGE_EAGER_TOOLS) {
		const tool = entry(name);
		if (tool) tool.eager = true;
	}
	return {
		mcpServers: {
			[BRIDGE_SERVER_NAME]: {
				serverUrl: `http://${BRIDGE_GUEST_HOST}${BRIDGE_PATH}`,
				headers: { Authorization: `Bearer ${opts.token}` },
				timeoutSeconds: -1,
				tools,
			},
		},
	};
}

/** The guest's `bound:80`, relayed to the bridge's loopback listener (R-ET134). */
export function bridgeInternalRoute(port: number): UnkernelInternalRoute {
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error(`bridge listener port ${port} is not a TCP port`);
	}
	return {
		host: BRIDGE_GUEST_HOST,
		port: BRIDGE_GUEST_PORT,
		target: { host: "127.0.0.1", port },
	};
}

/**
 * MCP Apps on stdio servers (#508).
 *
 * The browser-side MCP App host connects to an app-bearing server over
 * Streamable HTTP at the same-origin `/api/mcp-apps/proxy/:site/:name` path. An
 * http server is reached by forwarding that request upstream; a stdio server has
 * no URL, so the owning host terminates the browser's Streamable HTTP request
 * here and answers it from its own connected `MCPClient` (the one process Bound
 * already supervises for that server). The same handler serves both the local
 * web route (LEG A) and the owner side of the cross-host `mcp_app_proxy` relay
 * (LEG B), so a stdio app renders from any host.
 *
 * The endpoint is stateless (no `mcp-session-id`): every request is answered
 * from the shared upstream session. Only the methods an app host needs are
 * served — initialize, ping, notifications, tools/list, tools/call,
 * resources/list, resources/templates/list, resources/read. Everything else is a
 * JSON-RPC `-32601`, so the browser cannot drive server-side features
 * (sampling, completions, subscriptions, logging) through the proxy. The
 * operator's `allow_tools` policy and per-tool disable toggle apply to the
 * listing and to every call: a tool outside policy is neither listed nor
 * callable.
 */
import { mcpApprovalUnavailable } from "@bound/shared";
import {
	LATEST_PROTOCOL_VERSION,
	type Resource,
	type ResourceTemplateType,
	SUPPORTED_PROTOCOL_VERSIONS,
	type Tool,
} from "@modelcontextprotocol/client";

/** The subset of `MCPClient` the bridge drives; a structural seam for tests. */
interface StdioMcpAppClient {
	isConnected(): boolean;
	getServerInfo(): { name?: string; title?: string; version?: string } | undefined;
	getServerInstructions(): string | undefined;
	getServerCapabilities(): Record<string, unknown> | undefined;
	listTools(): Promise<Tool[]>;
	listResources(): Promise<Resource[]>;
	listResourceTemplates(): Promise<ResourceTemplateType[]>;
	callToolRaw(name: string, args: Record<string, unknown>): Promise<unknown>;
	readResourceRaw(uri: string): Promise<unknown>;
}

/** The slice of a server's config entry the bridge reads. */
interface StdioMcpAppServerConfig {
	transport: "stdio" | "http" | "bms" | "builtin";
	allow_tools?: string[];
	confirm?: string[];
}

/** A browser request to a stdio MCP App, method + raw body bytes. */
interface StdioMcpAppRequest {
	method: string;
	body: Uint8Array;
}

/** The HTTP response to hand back to the browser (or relay back to the serving host). */
interface StdioMcpAppResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

/**
 * Serve one browser request against a stdio MCP server. Resolves to `null` when
 * `serverName` is not a stdio server this host configures — the caller then
 * falls through to its http path (or a 404).
 */
export type StdioMcpAppProxy = (
	serverName: string,
	request: StdioMcpAppRequest,
) => Promise<StdioMcpAppResponse | null>;

interface JsonRpcRequest {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
	return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
	return { jsonrpc: "2.0", id, result };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

/**
 * Advertise only the capabilities the bridge actually serves, so the browser
 * client never attempts subscribe/listChanged/prompts/completions against it.
 */
function bridgedCapabilities(
	upstream: Record<string, unknown> | undefined,
): Record<string, unknown> {
	const caps: Record<string, unknown> = {};
	if (upstream?.tools) caps.tools = {};
	if (upstream?.resources) caps.resources = {};
	const extensions = asRecord(upstream?.extensions);
	if (Object.keys(extensions).length > 0) caps.extensions = extensions;
	return caps;
}

async function dispatch(
	client: StdioMcpAppClient,
	policy: AppToolPolicy,
	request: JsonRpcRequest,
): Promise<Record<string, unknown>> {
	const { id } = request;
	const params = asRecord(request.params);
	switch (request.method) {
		case "initialize": {
			const requested = params.protocolVersion;
			const protocolVersion =
				typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
					? requested
					: LATEST_PROTOCOL_VERSION;
			const info = client.getServerInfo();
			const instructions = client.getServerInstructions();
			return rpcResult(id, {
				protocolVersion,
				capabilities: bridgedCapabilities(client.getServerCapabilities()),
				serverInfo: {
					name: info?.name ?? "stdio-mcp-server",
					version: info?.version ?? "0.0.0",
					...(info?.title ? { title: info.title } : {}),
				},
				...(instructions ? { instructions } : {}),
			});
		}
		case "ping":
			return rpcResult(id, {});
		case "tools/list": {
			const tools = (await client.listTools()).filter((tool) => policy.isAllowed(tool.name));
			return rpcResult(id, { tools });
		}
		case "tools/call": {
			const name = params.name;
			if (typeof name !== "string") {
				return rpcError(id, INVALID_PARAMS, "tools/call requires a string `name`");
			}
			if (!policy.isAllowed(name)) {
				return rpcError(id, INVALID_PARAMS, `Tool not available: ${name}`);
			}
			const refusal = policy.approvalRefusal(name);
			if (refusal) return rpcError(id, -32000, refusal);
			return rpcResult(id, await client.callToolRaw(name, asRecord(params.arguments)));
		}
		case "resources/list":
			return rpcResult(id, { resources: await client.listResources() });
		case "resources/templates/list":
			return rpcResult(id, { resourceTemplates: await client.listResourceTemplates() });
		case "resources/read": {
			const uri = params.uri;
			if (typeof uri !== "string") {
				return rpcError(id, INVALID_PARAMS, "resources/read requires a string `uri`");
			}
			return rpcResult(id, await client.readResourceRaw(uri));
		}
		default:
			return rpcError(
				id,
				METHOD_NOT_FOUND,
				`Method not served by the MCP App stdio bridge: ${String(request.method)}`,
			);
	}
}

async function handleMessage(
	client: StdioMcpAppClient,
	policy: AppToolPolicy,
	message: unknown,
): Promise<Record<string, unknown> | null> {
	const request = asRecord(message) as JsonRpcRequest;
	if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
		// A bare response/ack from the browser carries no method; nothing to answer.
		if ("result" in request || "error" in request) return null;
		return rpcError(request.id, INVALID_REQUEST, "Invalid JSON-RPC request");
	}
	// Notifications (no id) are accepted and dropped: the shared upstream session
	// is already initialized, and a browser cancel/initialized has no stdio effect.
	if (request.id === undefined || request.id === null) return null;
	try {
		return await dispatch(client, policy, request);
	} catch (err) {
		return rpcError(request.id, INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
	}
}

/**
 * Terminate one Streamable HTTP request from a browser MCP App host against a
 * connected stdio client. POST carries a JSON-RPC message or batch; GET (the
 * optional server→client SSE stream) and DELETE (session teardown) are 405 —
 * the endpoint is stateless and request/response only, which the SDK transport
 * treats as "not supported" rather than an error.
 */
async function serveStdioMcpAppRequest(
	client: StdioMcpAppClient,
	policy: AppToolPolicy,
	request: StdioMcpAppRequest,
): Promise<StdioMcpAppResponse> {
	if (request.method.toUpperCase() !== "POST") {
		return { status: 405, headers: { allow: "POST" }, body: "" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(request.body));
	} catch {
		return {
			status: 400,
			headers: { ...JSON_HEADERS },
			body: JSON.stringify(rpcError(null, PARSE_ERROR, "Parse error")),
		};
	}
	const batch = Array.isArray(parsed);
	const messages = batch ? (parsed as unknown[]) : [parsed];
	const responses = (
		await Promise.all(messages.map((m) => handleMessage(client, policy, m)))
	).filter((r): r is Record<string, unknown> => r !== null);
	if (responses.length === 0) {
		return { status: 202, headers: {}, body: "" };
	}
	return {
		status: 200,
		headers: { ...JSON_HEADERS },
		body: JSON.stringify(batch ? responses : responses[0]),
	};
}

interface AppToolPolicy {
	isAllowed(name: string): boolean;
	approvalRefusal(name: string): string | undefined;
}

/**
 * Build the stdio MCP App proxy for this host. `getServerConfig` reads the live
 * MCP config (so a SIGHUP reload or a cluster-registered server is honored);
 * `getClient` reads the live connected-client map; `getDisabledTools` returns
 * the operator's per-tool disable toggles for a server (#513).
 */
export function createStdioMcpAppProxy(deps: {
	getServerConfig: (name: string) => StdioMcpAppServerConfig | undefined;
	getClient: (name: string) => StdioMcpAppClient | undefined;
	getDisabledTools?: (name: string) => Set<string>;
}): StdioMcpAppProxy {
	return async (serverName, request) => {
		const config = deps.getServerConfig(serverName);
		// BMS-jailed servers (#467) are local connected clients just like stdio ones.
		// Built-in in-process servers (#167) are answered the same way.
		if (
			config?.transport !== "stdio" &&
			config?.transport !== "bms" &&
			config?.transport !== "builtin"
		) {
			return null;
		}
		const client = deps.getClient(serverName);
		if (!client?.isConnected()) {
			return {
				status: 503,
				headers: { ...JSON_HEADERS },
				body: JSON.stringify({ error: `MCP App stdio server "${serverName}" is not connected` }),
			};
		}
		const disabled = deps.getDisabledTools?.(serverName) ?? new Set<string>();
		return serveStdioMcpAppRequest(
			client,
			{
				isAllowed: (name) =>
					(!config.allow_tools || config.allow_tools.includes(name)) && !disabled.has(name),
				approvalRefusal: (name) =>
					config.confirm?.includes(name) ? mcpApprovalUnavailable(serverName, name) : undefined,
			},
			request,
		);
	};
}

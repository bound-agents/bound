/**
 * Cluster-registered remote MCP servers (#492).
 *
 * Each server lives in synced `cluster_config` under `mcp.remote:<name>` as a
 * JSON value validated by {@link clusterRemoteMcpServerSchema}. The stored value
 * names credentials by id only: plaintext headers and OAuth client secrets are
 * sealed into the replicated credential store (#493) and never appear in
 * `cluster_config`.
 */
import { z } from "zod";
import { isBuiltinMcpServerName, reservedMcpServerNameMessage } from "./builtin-mcp.js";
import { mcpLogLevelSchema } from "./config-schemas.js";

export const CLUSTER_REMOTE_MCP_KEY_PREFIX = "mcp.remote:";

/** Server names: letters, digits, `.`, `_`, `-`; must start alphanumeric. */
export const CLUSTER_REMOTE_MCP_NAME_REGEX = /^[a-z0-9][a-z0-9._-]*$/i;

export const MAX_CLUSTER_REMOTE_MCP_NAME_LENGTH = 64;

export const clusterRemoteMcpNameSchema = z
	.string()
	.min(1)
	.max(MAX_CLUSTER_REMOTE_MCP_NAME_LENGTH)
	.regex(CLUSTER_REMOTE_MCP_NAME_REGEX);

/**
 * Name accepted when registering (or storing) a cluster remote or BMS-jailed
 * server: {@link clusterRemoteMcpNameSchema} minus the reserved built-in names
 * (#563). Lookup and delete routes keep the plain schema so a legacy row under
 * a reserved name can still be removed.
 */
export const clusterMcpRegistrationNameSchema = clusterRemoteMcpNameSchema.refine(
	(name) => !isBuiltinMcpServerName(name),
	{ error: (issue) => reservedMcpServerNameMessage(String(issue.input)) },
);

/** `cluster_config` key for a cluster-registered remote MCP server. */
export function clusterRemoteMcpKey(name: string): string {
	return `${CLUSTER_REMOTE_MCP_KEY_PREFIX}${name}`;
}

/** Credential id holding a server's sealed static header map. */
export function clusterRemoteMcpHeadersCredentialId(name: string): string {
	return `mcp:${name}:headers`;
}

/** Credential id holding a server's sealed OAuth client registration. */
export function clusterRemoteMcpClientCredentialId(name: string): string {
	return `mcp:${name}:client`;
}

/** Credential id holding a server's OAuth token bundle. */
export function clusterRemoteMcpOAuthCredentialId(name: string): string {
	return `mcp:${name}:oauth`;
}

/** Credential `scope_id` for every credential a server owns. */
export function clusterRemoteMcpCredentialScope(name: string): string {
	return `mcp:${name}`;
}

const clusterRemoteMcpAuthSchema = z.strictObject({
	type: z.literal("oauth"),
	scopes: z.array(z.string()).optional(),
	client_id: z.string().optional(),
	client_secret_credential_id: z.string().min(1).optional(),
});

/** The stored `cluster_config['mcp.remote:<name>']` value. Secrets are ids only. */
export const clusterRemoteMcpServerSchema = z.strictObject({
	name: clusterMcpRegistrationNameSchema,
	transport: z.literal("http"),
	url: z.string().url(),
	allow_tools: z.array(z.string()).optional(),
	confirm: z.array(z.string()).optional(),
	log_level: mcpLogLevelSchema.optional(),
	headers_credential_id: z.string().min(1).optional(),
	auth: clusterRemoteMcpAuthSchema.optional(),
});

export type ClusterRemoteMcpServer = z.infer<typeof clusterRemoteMcpServerSchema>;

/**
 * Write-path input accepted by `PUT /api/mcp/remote/:name` and `boundctl mcp`.
 * `headers` and `auth.client_secret` are plaintext here and are sealed into
 * the credential store before anything reaches `cluster_config`. Credential id
 * fields are server-assigned, so the input does not accept them.
 */
export const clusterRemoteMcpServerInputSchema = z.strictObject({
	name: clusterMcpRegistrationNameSchema.optional(),
	transport: z.literal("http").default("http"),
	url: z.string().url(),
	allow_tools: z.array(z.string()).optional(),
	confirm: z.array(z.string()).optional(),
	headers: z.record(z.string(), z.string()).optional(),
	auth: z
		.strictObject({
			type: z.literal("oauth"),
			scopes: z.array(z.string()).optional(),
			client_id: z.string().optional(),
			client_secret: z.string().min(1).optional(),
		})
		.optional(),
});

export type ClusterRemoteMcpServerInput = z.input<typeof clusterRemoteMcpServerInputSchema>;

/** Metadata projection returned by the management surfaces (never plaintext). */
export interface ClusterRemoteMcpServerMetadata {
	name: string;
	transport: "http";
	url: string;
	allow_tools?: string[];
	confirm?: string[];
	auth?: { type: "oauth"; scopes?: string[]; client_id?: string };
	has_headers: boolean;
	has_client_secret: boolean;
	modified_at: string;
}

/** Parse a stored value; null when malformed (logged by callers, never thrown). */
export function parseClusterRemoteMcpServer(
	key: string,
	value: string,
): ClusterRemoteMcpServer | null {
	if (!key.startsWith(CLUSTER_REMOTE_MCP_KEY_PREFIX)) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return null;
	}
	const parsed = clusterRemoteMcpServerSchema.safeParse(raw);
	if (!parsed.success) return null;
	if (parsed.data.name !== key.slice(CLUSTER_REMOTE_MCP_KEY_PREFIX.length)) return null;
	return parsed.data;
}

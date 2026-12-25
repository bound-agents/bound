/**
 * BMS-jailed local MCP servers (#467).
 *
 * Server declarations live in synced `cluster_config` as JSON validated by
 * {@link clusterBmsMcpServerSchema}. The server's program runs inside the
 * unkernel BMS guest (the same Linux userland `bms_bash` uses),
 * with `/home/user` staged from the ClusterFs, so its files under
 * `/home/user/mcp-servers/<name>/` replicate like any other workspace file.
 * The value carries no secrets: `env` is plain configuration.
 */
import { z } from "zod";
import { clusterMcpRegistrationNameSchema } from "./cluster-mcp.js";
import { mcpLogLevelSchema } from "./config-schemas.js";

export const CLUSTER_BMS_MCP_KEY_PREFIX = "mcp.bms:";

/** Guest directory BMS-jailed MCP servers are installed under. */
export const BMS_MCP_SERVERS_ROOT = "/home/user/mcp-servers";

/** Legacy `cluster_config` key for a BMS-jailed MCP server. */
export function clusterBmsMcpKey(name: string): string {
	return `${CLUSTER_BMS_MCP_KEY_PREFIX}${name}`;
}

/** The default guest working directory for server `name`. */
export function defaultBmsMcpCwd(name: string): string {
	return `${BMS_MCP_SERVERS_ROOT}/${name}`;
}

/** Guest networking for a BMS-jailed server's VM. */
export const bmsMcpNetworkSchema = z.enum(["deny", "allow"]);

export type BmsMcpNetwork = z.infer<typeof bmsMcpNetworkSchema>;

/**
 * Runtimes a BMS-jailed server can declare (#817). Each is installed once
 * into the server VM's persistent guest root by its kw installer, before the
 * first spawn on a host; later boots find it installed and download nothing.
 */
export const BMS_MCP_RUNTIMES = ["bun", "node", "uv", "claude", "opencode", "fx"] as const;

const bmsMcpRuntimeSchema = z.enum(BMS_MCP_RUNTIMES);
const bmsMcpRuntimeListSchema = z.array(bmsMcpRuntimeSchema);

export type BmsMcpRuntime = z.infer<typeof bmsMcpRuntimeSchema>;

/** Normalize a runtime declaration at an install boundary before validating names. */
export const bmsMcpRuntimeInputSchema = z
	.array(z.string())
	.transform((list) => [
		...new Set(
			list
				.flatMap((name) => name.split(","))
				.map((name) => name.trim())
				.filter(Boolean),
		),
	])
	.pipe(bmsMcpRuntimeListSchema);

/** An absolute guest path without `.`/`..` segments or NUL bytes. */
const guestPathSchema = z
	.string()
	.min(1)
	.max(1024)
	.refine((path) => path.startsWith("/") && !/\/\.{1,2}(\/|$)/.test(path) && !path.includes("\0"), {
		message: "must be an absolute guest path without . or .. segments",
	});

/** Environment variable names the guest accepts. */
const envNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

/** A stored BMS MCP server declaration, before operator policy is applied. */
export const clusterBmsMcpServerSchema = z.strictObject({
	name: clusterMcpRegistrationNameSchema,
	transport: z.literal("bms"),
	command: z.string().min(1),
	args: z.array(z.string()).optional(),
	cwd: guestPathSchema.optional(),
	env: z.record(envNameSchema, z.string()).optional(),
	allow_tools: z.array(z.string()).optional(),
	confirm: z.array(z.string()).optional(),
	log_level: mcpLogLevelSchema.optional(),
	network: bmsMcpNetworkSchema.optional(),
	runtimes: bmsMcpRuntimeListSchema.optional(),
});

export type ClusterBmsMcpServer = z.infer<typeof clusterBmsMcpServerSchema>;

/** Full operator policy replacement; omitted fields clear the respective restriction. */
export const clusterBmsMcpPolicySchema = clusterBmsMcpServerSchema.pick({
	allow_tools: true,
	confirm: true,
});

export type ClusterBmsMcpPolicy = z.infer<typeof clusterBmsMcpPolicySchema>;

/** Metadata projection returned by the management surfaces. */
export interface ClusterBmsMcpServerMetadata {
	name: string;
	transport: "bms";
	command: string;
	args: string[];
	/** Resolved guest working directory (the default when unset). */
	cwd: string;
	network: BmsMcpNetwork;
	/** Declared runtimes installed before the first spawn (#817). */
	runtimes: string[];
	/** Environment variable names only; values stay out of list views. */
	env_keys: string[];
	allow_tools?: string[];
	confirm?: string[];
	log_level?: string;
	modified_at: string;
}

/** `bms-mcp inspect` / `GET /api/mcp/bms/:name`: config plus this host's live status. */
export interface ClusterBmsMcpServerStatus extends ClusterBmsMcpServerMetadata {
	/** Whether the server's directory exists in the ClusterFs (null when unknown). */
	directory_exists: boolean | null;
	/** `connected` (session live), `idle` (VM parked until next use), `disconnected`, or `unknown`. */
	connection: "connected" | "idle" | "disconnected" | "unknown";
	/** Tool names from the hosts inventory, when this host has listed them. */
	tools: string[];
	/** This host's last connect/start-up failure for the server, or null. */
	last_error?: string | null;
	last_error_at?: string | null;
	/** How the server's most recent guest program ended on this host. */
	last_exit?: { kind: string; exit_code: number | null } | null;
	/** The latest stderr lines the server's guest program wrote on this host. */
	stderr_tail?: string[];
}

/** The guest working directory a server runs in. */
export function resolveBmsMcpCwd(server: Pick<ClusterBmsMcpServer, "name" | "cwd">): string {
	return server.cwd ?? defaultBmsMcpCwd(server.name);
}

/** The guest network policy a server's VM boots with (default `deny`). */
export function resolveBmsMcpNetwork(server: Pick<ClusterBmsMcpServer, "network">): BmsMcpNetwork {
	return server.network ?? "deny";
}

/** Metadata projection of a stored server. */
export function toClusterBmsMcpMetadata(
	server: ClusterBmsMcpServer,
	modifiedAt: string,
): ClusterBmsMcpServerMetadata {
	return {
		name: server.name,
		transport: "bms",
		command: server.command,
		args: server.args ?? [],
		cwd: resolveBmsMcpCwd(server),
		network: resolveBmsMcpNetwork(server),
		runtimes: server.runtimes ?? [],
		env_keys: Object.keys(server.env ?? {}).sort(),
		...(server.allow_tools && { allow_tools: server.allow_tools }),
		...(server.confirm && { confirm: server.confirm }),
		...(server.log_level && { log_level: server.log_level }),
		modified_at: modifiedAt,
	};
}

/** Parse a stored value; null when malformed (logged by callers, never thrown). */
export function parseClusterBmsMcpServer(key: string, value: string): ClusterBmsMcpServer | null {
	if (!key.startsWith(CLUSTER_BMS_MCP_KEY_PREFIX)) return null;
	let raw: unknown;
	try {
		raw = JSON.parse(value);
	} catch {
		return null;
	}
	const parsed = clusterBmsMcpServerSchema.safeParse(raw);
	if (!parsed.success) return null;
	if (parsed.data.name !== key.slice(CLUSTER_BMS_MCP_KEY_PREFIX.length)) return null;
	return parsed.data;
}

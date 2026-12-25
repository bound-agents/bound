import type { Database } from "bun:sqlite";
import {
	deleteClusterBmsMcpServer,
	getClusterBmsMcpServer,
	listClusterBmsMcpServers,
	listHostMcpInfo,
	setClusterBmsMcpPolicy,
	upsertClusterBmsMcpServer,
} from "@bound/core";
import {
	bmsMcpNetworkSchema,
	bmsMcpRuntimeInputSchema,
	type ClusterBmsMcpServer,
	type ClusterBmsMcpServerStatus,
	clusterBmsMcpPolicySchema,
	clusterBmsMcpServerSchema,
	clusterMcpRegistrationNameSchema,
	clusterRemoteMcpNameSchema,
	defaultBmsMcpCwd,
	toClusterBmsMcpMetadata,
} from "@bound/shared";
import { type Context, Hono } from "hono";
import {
	BmsBundleError,
	type BmsBundleLimits,
	type BmsBundleManifestDefaults,
	DEFAULT_BMS_BUNDLE_LIMITS,
	loadBmsBundle,
} from "../bms-bundle";
import type { BmsBundleWriter } from "../bms-bundle-store";

/**
 * Operator surface for BMS-jailed local MCP servers (#467), mounted at
 * `/api/mcp/bms` on the web router. Servers are installed from `bms_bash`
 * (`bms-mcp install`) or uploaded as a `.zip` / `.mcpb` bundle (#589); the
 * web UI observes, inspects, uploads, and removes them.
 */

/** This host's live view of one server's MCP client. */
export type McpBmsConnectionProbe = (name: string) => ClusterBmsMcpServerStatus["connection"];

export interface McpBmsRoutesDeps {
	siteId: string;
	/** Live connection state on this host; absent → `unknown`. */
	connectionOf?: McpBmsConnectionProbe;
	/** Whether a guest path is a directory in this host's ClusterFs; absent → null. */
	directoryExists?: (path: string) => Promise<boolean>;
	/** Writes an uploaded bundle into the ClusterFs; absent → bundle upload is a 503. */
	writeBundle?: BmsBundleWriter;
	/** Archive caps for uploads (tests); absent → {@link DEFAULT_BMS_BUNDLE_LIMITS}. */
	bundleLimits?: BmsBundleLimits;
}

type FormFields = Record<string, string | File>;

class UploadInputError extends Error {}

/** Read the multipart body and the archive in its `bundle` field. */
async function readBundleForm(
	c: Context,
	limits: BmsBundleLimits,
): Promise<{ fields: FormFields; bytes: Uint8Array }> {
	if (!(c.req.header("content-type") ?? "").includes("multipart/form-data")) {
		throw new UploadInputError("Upload the bundle as multipart/form-data");
	}
	let form: FormData;
	try {
		form = await c.req.formData();
	} catch {
		throw new UploadInputError("Malformed multipart body");
	}
	const fields: FormFields = {};
	for (const [key, value] of form.entries()) fields[key] = value;
	const file = fields.bundle;
	if (!(file instanceof File)) throw new UploadInputError("A bundle file is required");
	if (!/\.(zip|mcpb)$/i.test(file.name)) {
		throw new UploadInputError("The bundle must be a .zip or .mcpb archive");
	}
	if (file.size > limits.maxArchiveBytes) {
		throw new BmsBundleError(
			`Archive is larger than ${Math.round(limits.maxArchiveBytes / (1024 * 1024))} MiB`,
		);
	}
	return { fields, bytes: new Uint8Array(await file.arrayBuffer()) };
}

function textField(fields: FormFields, key: string): string | undefined {
	const value = fields[key];
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function jsonField(fields: FormFields, key: string): unknown {
	const raw = textField(fields, key);
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		throw new UploadInputError(`\`${key}\` must be JSON`);
	}
}

/**
 * The registration an upload produces: form fields override the manifest's
 * launch defaults, and `network` comes only from the form (default `deny`).
 */
function buildUploadedServer(
	name: string,
	fields: FormFields,
	manifestDefaults: BmsBundleManifestDefaults | null,
): ClusterBmsMcpServer {
	const manifest = manifestDefaults ?? {};
	const args = jsonField(fields, "args") ?? manifest.args;
	if (args !== undefined && !(Array.isArray(args) && args.every((a) => typeof a === "string"))) {
		throw new UploadInputError("`args` must be a JSON array of strings");
	}
	const env = jsonField(fields, "env") ?? manifest.env;
	if (fields.runtimes instanceof File)
		throw new UploadInputError("`runtimes` must be a JSON array");
	const runtimeInput = jsonField(fields, "runtimes");
	const runtimes = bmsMcpRuntimeInputSchema.safeParse(
		runtimeInput === undefined ? (manifest.runtimes ?? []) : runtimeInput,
	);
	if (!runtimes.success) {
		throw new UploadInputError(`Invalid runtimes: ${runtimes.error.issues[0]?.message}`);
	}
	const networkRaw = textField(fields, "network") ?? "deny";
	const network = bmsMcpNetworkSchema.safeParse(networkRaw);
	if (!network.success) throw new UploadInputError('`network` must be "deny" or "allow"');
	const command = textField(fields, "command") ?? manifest.command;
	if (command === undefined) {
		throw new UploadInputError(
			"A command is required: the bundle has no manifest.json launch command",
		);
	}
	const candidate = {
		name,
		transport: "bms" as const,
		command,
		...(args !== undefined && (args as string[]).length > 0 && { args }),
		...(env !== undefined && Object.keys(env as object).length > 0 && { env }),
		...(runtimes.data.length > 0 && { runtimes: runtimes.data }),
		network: network.data,
	};
	const parsed = clusterBmsMcpServerSchema.safeParse(candidate);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new UploadInputError(
			`Invalid server config${issue ? ` (${issue.path.join(".") || "value"}: ${issue.message})` : ""}`,
		);
	}
	return parsed.data;
}

/** Resolve and validate the server name: form field first, then the manifest. */
function resolveUploadName(fields: FormFields, manifestName: string | undefined): string {
	const name = textField(fields, "name") ?? manifestName;
	if (name === undefined) throw new UploadInputError("A server name is required");
	const parsed = clusterMcpRegistrationNameSchema.safeParse(name);
	if (!parsed.success) {
		throw new UploadInputError(parsed.error.issues[0]?.message ?? `Invalid server name: ${name}`);
	}
	return parsed.data;
}

function uploadErrorResponse(c: Context, error: unknown) {
	if (error instanceof UploadInputError) {
		return c.json({ error: "invalid_request", details: error.message }, 400);
	}
	if (error instanceof BmsBundleError) {
		return c.json({ error: "invalid_bundle", details: error.message }, 400);
	}
	const message = error instanceof Error ? error.message : String(error);
	return c.json({ error: "upload_failed", details: message }, 500);
}

/** Tool names this host advertised for `name` in `hosts.mcp_capabilities`. */
function advertisedTools(db: Database, siteId: string, name: string): string[] {
	for (const host of listHostMcpInfo(db)) {
		if (host.site_id !== siteId) continue;
		try {
			const caps = JSON.parse(host.mcp_capabilities ?? "{}") as Record<
				string,
				{ tools?: Array<{ name?: unknown }> }
			>;
			const tools = caps?.[name]?.tools;
			if (Array.isArray(tools)) {
				return tools
					.map((tool) => tool?.name)
					.filter((tool): tool is string => typeof tool === "string")
					.sort();
			}
		} catch {
			// Malformed inventory: report no tools.
		}
	}
	return [];
}

export function createMcpBmsRoutes(db: Database, deps: McpBmsRoutesDeps) {
	const connection = (name: string): ClusterBmsMcpServerStatus["connection"] =>
		deps.connectionOf?.(name) ?? "unknown";
	const limits = deps.bundleLimits ?? DEFAULT_BMS_BUNDLE_LIMITS;

	return (
		new Hono()
			/**
			 * Preview an archive without installing it (#589): its file count, the
			 * stripped wrapper directory, and the manifest's launch defaults, so the
			 * upload form can pre-fill. `name` (optional) sets the `${__dirname}`
			 * substitution; it defaults to the manifest name.
			 */
			.post("/bundle/inspect", async (c) => {
				try {
					const { fields, bytes } = await readBundleForm(c, limits);
					const bundle = loadBmsBundle(bytes, limits);
					const requested =
						textField(fields, "name") ?? bundle.manifestFor("").manifest?.name ?? undefined;
					const name =
						requested && clusterMcpRegistrationNameSchema.safeParse(requested).success
							? requested
							: null;
					const { manifest, warnings } = bundle.manifestFor(defaultBmsMcpCwd(name ?? "<name>"));
					return c.json({
						name,
						manifest,
						files: bundle.files.length,
						total_bytes: bundle.totalBytes,
						stripped_prefix: bundle.strippedPrefix,
						warnings,
						exists: name ? getClusterBmsMcpServer(db, name) !== null : false,
					});
				} catch (error) {
					return uploadErrorResponse(c, error);
				}
			})
			/**
			 * Install an uploaded `.zip` / `.mcpb` bundle (#589) into
			 * `/home/user/mcp-servers/<name>/` and register it. Multipart fields:
			 * `bundle` (file), `name`, `command`, `args` (JSON array), `env` (JSON
			 * object), `runtimes` (JSON array), `network` (`deny` | `allow`, default
			 * `deny`), and `replace` (`true` to overwrite an existing server). Omitted
			 * launch fields fall back to `manifest.json`; network access never does.
			 */
			.post("/bundle", async (c) => {
				if (!deps.writeBundle) {
					return c.json(
						{ error: "unavailable", details: "This host has no workspace filesystem" },
						503,
					);
				}
				try {
					const { fields, bytes } = await readBundleForm(c, limits);
					const bundle = loadBmsBundle(bytes, limits);
					const name = resolveUploadName(fields, bundle.manifestFor("").manifest?.name);
					const dir = defaultBmsMcpCwd(name);
					const { manifest, warnings } = bundle.manifestFor(dir);
					const server = buildUploadedServer(name, fields, manifest);
					if (getClusterBmsMcpServer(db, name) && textField(fields, "replace") !== "true") {
						return c.json(
							{
								error: "exists",
								details: `A BMS MCP server named "${name}" already exists; confirm replacement to overwrite it`,
							},
							409,
						);
					}
					await deps.writeBundle(dir, bundle.files);
					upsertClusterBmsMcpServer(db, server, deps.siteId);
					const entry = getClusterBmsMcpServer(db, name);
					return c.json(
						{
							server: toClusterBmsMcpMetadata(
								entry?.server ?? server,
								entry?.modified_at ?? new Date().toISOString(),
							),
							files: bundle.files.length,
							stripped_prefix: bundle.strippedPrefix,
							warnings,
						},
						201,
					);
				} catch (error) {
					return uploadErrorResponse(c, error);
				}
			})
			.get("/", (c) => {
				const servers = listClusterBmsMcpServers(db).map((entry) => ({
					...toClusterBmsMcpMetadata(entry.server, entry.modified_at),
					connection: connection(entry.server.name),
				}));
				return c.json({ servers });
			})
			.get("/:name", async (c) => {
				const name = c.req.param("name");
				if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
					return c.json({ error: "invalid_name" }, 400);
				}
				const entry = getClusterBmsMcpServer(db, name);
				if (!entry) return c.json({ error: "not_found" }, 404);
				const meta = toClusterBmsMcpMetadata(entry.server, entry.modified_at);
				let directoryExists: boolean | null = null;
				if (deps.directoryExists) {
					try {
						directoryExists = await deps.directoryExists(meta.cwd);
					} catch {
						directoryExists = false;
					}
				}
				const server: ClusterBmsMcpServerStatus = {
					...meta,
					directory_exists: directoryExists,
					connection: connection(name),
					tools: advertisedTools(db, deps.siteId, name),
				};
				return c.json({ server });
			})
			.put("/:name/policy", async (c) => {
				const name = c.req.param("name");
				if (!clusterMcpRegistrationNameSchema.safeParse(name).success) {
					return c.json({ error: "invalid_name" }, 400);
				}
				let body: unknown;
				try {
					body = await c.req.json();
				} catch {
					return c.json({ error: "invalid_request", details: "Expected a JSON policy" }, 400);
				}
				const policy = clusterBmsMcpPolicySchema.safeParse(body);
				if (!policy.success) {
					return c.json(
						{ error: "invalid_request", details: policy.error.issues[0]?.message },
						400,
					);
				}
				setClusterBmsMcpPolicy(db, name, policy.data, deps.siteId);
				return c.json({ name, policy: policy.data });
			})
			.delete("/:name", (c) => {
				const name = c.req.param("name");
				if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
					return c.json({ error: "invalid_name" }, 400);
				}
				if (!deleteClusterBmsMcpServer(db, name, deps.siteId)) {
					return c.json({ error: "not_found" }, 404);
				}
				return c.json({ deleted: true as const, name });
			})
	);
}

import type { Database } from "bun:sqlite";
import type { CredentialOperationError, CredentialService } from "@bound/agent";
import {
	type ClusterRemoteMcpEntry,
	clearMcpServerToggle,
	deleteClusterRemoteMcpServer,
	findCredentialById,
	getClusterRemoteMcpServer,
	listClusterRemoteMcpServers,
	listMcpLocalServerInventories,
	retireMcpAuthChallengesForServer,
	upsertClusterRemoteMcpServer,
} from "@bound/core";
import {
	type ClusterRemoteMcpServer,
	type ClusterRemoteMcpServerMetadata,
	clusterRemoteMcpClientCredentialId,
	clusterRemoteMcpCredentialScope,
	clusterRemoteMcpHeadersCredentialId,
	clusterRemoteMcpNameSchema,
	clusterRemoteMcpOAuthCredentialId,
	clusterRemoteMcpServerInputSchema,
	clusterRemoteMcpServerSchema,
	isBuiltinMcpServerName,
	reservedMcpServerNameMessage,
} from "@bound/shared";
import { Hono } from "hono";

/**
 * Operator surface for cluster-registered remote MCP servers (#492), mounted at
 * `/api/mcp/remote` on the web router only. Plaintext headers and OAuth client
 * secrets are sealed into the replicated credential store (#493); the stored
 * `cluster_config` value and every response carry credential ids or booleans
 * only, never secret material.
 */

/** The `CredentialService` surface the routes call. */
type McpRemoteCredentialService = Pick<CredentialService, "putCredential" | "deleteCredential">;

export interface McpRemoteRoutesDeps {
	siteId: string;
	credentialService: McpRemoteCredentialService | null;
}

const UNAVAILABLE = { error: "credentials_unavailable", status: "transient_error" } as const;

/** Metadata projection: booleans for secrets, never ids' payloads. */
function toClusterRemoteMcpMetadata(entry: ClusterRemoteMcpEntry): ClusterRemoteMcpServerMetadata {
	const { server } = entry;
	return {
		name: server.name,
		transport: "http",
		url: server.url,
		...(server.allow_tools && { allow_tools: server.allow_tools }),
		...(server.confirm && { confirm: server.confirm }),
		...(server.auth && {
			auth: {
				type: "oauth" as const,
				...(server.auth.scopes && { scopes: server.auth.scopes }),
				...(server.auth.client_id && { client_id: server.auth.client_id }),
			},
		}),
		has_headers: server.headers_credential_id !== undefined,
		has_client_secret: server.auth?.client_secret_credential_id !== undefined,
		modified_at: entry.modified_at,
	};
}

function credentialErrorBody(error: CredentialOperationError): Record<string, unknown> {
	switch (error.status) {
		case "rejected":
		case "transient_error":
			return { error: error.error, status: error.status };
		default:
			return { error: error.status, status: error.status };
	}
}

function credentialErrorStatus(error: CredentialOperationError): 400 | 409 | 503 {
	if (error.status === "rejected") return 400;
	if (error.status === "not_owner") return 409;
	return 503;
}

function isLiveCredential(db: Database, id: string): boolean {
	return findCredentialById(db, id)?.deleted === 0;
}

async function readJson(c: { req: { text(): Promise<string> } }): Promise<unknown> {
	const text = await c.req.text();
	if (text.trim() === "") return {};
	return JSON.parse(text);
}

export function createMcpRemoteRoutes(db: Database, deps: McpRemoteRoutesDeps) {
	const { siteId, credentialService: service } = deps;

	/** Tombstone `ids` that are live; returns the first failure, or null. */
	const deleteCredentials = async (ids: string[]): Promise<CredentialOperationError | null> => {
		for (const id of ids) {
			if (!isLiveCredential(db, id)) continue;
			if (!service) return { status: "transient_error", error: "credentials_unavailable" };
			const result = await service.deleteCredential(id);
			if (!result.ok && result.error.status !== "not_found") return result.error;
		}
		return null;
	};

	return new Hono()
		.get("/", (c) => {
			const servers = listClusterRemoteMcpServers(db).map(toClusterRemoteMcpMetadata);
			return c.json({ servers });
		})
		.put("/:name", async (c) => {
			const name = c.req.param("name");
			if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
				return c.json({ error: "invalid_name" }, 400);
			}
			// Built-in names (#167) are reserved at every registration route (#563).
			if (isBuiltinMcpServerName(name)) {
				return c.json({ error: "reserved_name", detail: reservedMcpServerNameMessage(name) }, 400);
			}
			let body: unknown;
			try {
				body = await readJson(c);
			} catch {
				return c.json({ error: "invalid_json" }, 400);
			}
			const parsed = clusterRemoteMcpServerInputSchema.safeParse(body);
			// Issue paths and codes only; Zod messages never echo input values.
			if (!parsed.success) {
				return c.json(
					{
						error: "invalid_body",
						issues: parsed.error.issues.map((issue) => ({
							path: issue.path.join("."),
							code: issue.code,
						})),
					},
					400,
				);
			}
			const input = parsed.data;
			if (input.name !== undefined && input.name !== name) {
				return c.json({ error: "name_mismatch" }, 400);
			}
			if (input.auth?.client_secret && !input.auth.client_id) {
				return c.json({ error: "client_id_required" }, 400);
			}

			const existing = getClusterRemoteMcpServer(db, name)?.server ?? null;
			const scopeId = clusterRemoteMcpCredentialScope(name);
			const headersId = clusterRemoteMcpHeadersCredentialId(name);
			const clientId = clusterRemoteMcpClientCredentialId(name);
			const oauthId = clusterRemoteMcpOAuthCredentialId(name);

			const wantsSeal =
				(input.headers !== undefined && Object.keys(input.headers).length > 0) ||
				input.auth?.client_secret !== undefined;
			if (wantsSeal && !service) return c.json(UNAVAILABLE, 503);

			// Headers: provided non-empty → seal; `{}` → clear; omitted → keep.
			let headersCredentialId = existing?.headers_credential_id;
			if (input.headers !== undefined) {
				if (Object.keys(input.headers).length > 0 && service) {
					const sealed = await service.putCredential({
						id: headersId,
						kind: "header_map",
						scope_type: "mcp",
						scope_id: scopeId,
						payload: { kind: "header_map", headers: input.headers },
					});
					if (!sealed.ok) {
						return c.json(credentialErrorBody(sealed.error), credentialErrorStatus(sealed.error));
					}
					headersCredentialId = headersId;
				} else {
					headersCredentialId = undefined;
				}
			}

			// OAuth: a new secret seals; an auth block without one keeps the prior
			// secret only while the client_id is unchanged (a secret belongs to the
			// client it was issued for); no auth block drops OAuth and its credentials.
			let auth: ClusterRemoteMcpServer["auth"];
			if (input.auth) {
				let clientSecretCredentialId = existing?.auth?.client_secret_credential_id;
				if (!input.auth.client_secret && input.auth.client_id !== existing?.auth?.client_id) {
					clientSecretCredentialId = undefined;
				}
				if (input.auth.client_secret && input.auth.client_id && service) {
					const sealed = await service.putCredential({
						id: clientId,
						kind: "oauth_client",
						scope_type: "mcp",
						scope_id: scopeId,
						payload: {
							kind: "oauth_client",
							client_id: input.auth.client_id,
							client_secret: input.auth.client_secret,
						},
					});
					if (!sealed.ok) {
						return c.json(credentialErrorBody(sealed.error), credentialErrorStatus(sealed.error));
					}
					clientSecretCredentialId = clientId;
				}
				auth = {
					type: "oauth",
					...(input.auth.scopes && { scopes: input.auth.scopes }),
					...(input.auth.client_id && { client_id: input.auth.client_id }),
					...(clientSecretCredentialId && {
						client_secret_credential_id: clientSecretCredentialId,
					}),
				};
			}

			const stale: string[] = [];
			if (existing?.headers_credential_id && !headersCredentialId) stale.push(headersId);
			if (existing?.auth && !auth) stale.push(clientId, oauthId);
			else if (existing?.auth?.client_secret_credential_id && !auth?.client_secret_credential_id) {
				stale.push(clientId);
			}

			const server = clusterRemoteMcpServerSchema.parse({
				name,
				transport: "http",
				url: input.url,
				...(input.allow_tools && { allow_tools: input.allow_tools }),
				...(input.confirm && { confirm: input.confirm }),
				...(headersCredentialId && { headers_credential_id: headersCredentialId }),
				...(auth && { auth }),
			});
			upsertClusterRemoteMcpServer(db, server, siteId);

			const failed = await deleteCredentials(stale);
			if (failed) {
				return c.json(
					{
						...credentialErrorBody(failed),
						detail: "server saved; stale credential cleanup failed",
					},
					credentialErrorStatus(failed),
				);
			}
			const saved = getClusterRemoteMcpServer(db, name);
			if (!saved) return c.json({ error: "write_failed" }, 500);
			return c.json({ server: toClusterRemoteMcpMetadata(saved) }, existing ? 200 : 201);
		})
		.delete("/:name", async (c) => {
			const name = c.req.param("name");
			if (!clusterRemoteMcpNameSchema.safeParse(name).success) {
				return c.json({ error: "invalid_name" }, 400);
			}
			const ids = [
				clusterRemoteMcpHeadersCredentialId(name),
				clusterRemoteMcpClientCredentialId(name),
				clusterRemoteMcpOAuthCredentialId(name),
			];
			if (!service && ids.some((id) => isLiveCredential(db, id))) {
				return c.json(UNAVAILABLE, 503);
			}
			if (!deleteClusterRemoteMcpServer(db, name, siteId)) {
				return c.json({ error: "not_found" }, 404);
			}
			// A removed server's on/off toggle is orphaned state (#557), and so are
			// its OAuth challenges (#609), except on hosts whose local mcp.json still
			// declares the name.
			clearMcpServerToggle(db, name, siteId);
			const keepOwners = new Set<string>();
			for (const [owner, names] of listMcpLocalServerInventories(db)) {
				if (names.has(name)) keepOwners.add(owner);
			}
			retireMcpAuthChallengesForServer(db, name, siteId, { keepOwners });
			const failed = await deleteCredentials(ids);
			if (failed) {
				return c.json(
					{
						...credentialErrorBody(failed),
						detail: "server removed; credential cleanup failed",
					},
					credentialErrorStatus(failed),
				);
			}
			return c.json({ deleted: true as const, name });
		});
}

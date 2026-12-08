import type { Database } from "bun:sqlite";
import type { CredentialOperationError, CredentialService } from "@bound/agent";
import { findCredentialById, listCredentialsMetadata } from "@bound/core";
import {
	type CredentialMetadata,
	credentialKindSchema,
	credentialPayloadSchema,
	credentialScopeTypeSchema,
} from "@bound/shared";
import { Hono } from "hono";
import { z } from "zod";

/**
 * Operator surface for the replicated credential store
 * (docs/design/specs/2026-12-07-replicated-credential-store.md §4.4). Mounted on
 * the web router only, never on the sync router (R-CS6). Every response is
 * metadata only: no route ever returns ciphertext, nonces, key bytes, or a
 * decrypted payload.
 */

/** The `CredentialService` surface the routes call. */
export type CredentialRouteService = Pick<
	CredentialService,
	| "listMetadata"
	| "vaultStatus"
	| "putCredential"
	| "deleteCredential"
	| "setOwner"
	| "rotateKey"
	| "pruneKeys"
>;

const MAX_CREDENTIAL_ID_LENGTH = 256;

const putBodySchema = z.strictObject({
	kind: credentialKindSchema,
	scope_type: credentialScopeTypeSchema,
	scope_id: z.string().min(1).max(MAX_CREDENTIAL_ID_LENGTH),
	payload: credentialPayloadSchema,
	refresh_owner: z.string().min(1).optional(),
});

const ownerBodySchema = z.strictObject({ target_site_id: z.string().min(1) });

const pruneBodySchema = z.strictObject({ key_id: z.string().min(1).optional() });

type ErrorStatus = 400 | 404 | 409 | 503;

/** HTTP status for a service error. Errors carry codes only, never secrets. */
function errorStatus(error: CredentialOperationError): ErrorStatus {
	switch (error.status) {
		case "not_found":
			return 404;
		case "owner_unreachable":
		case "transient_error":
			return 503;
		case "not_owner":
			return 409;
		case "rejected":
			return error.error === "key_in_use" || error.error === "generation_conflict" ? 409 : 400;
	}
}

function errorBody(error: CredentialOperationError): Record<string, unknown> {
	switch (error.status) {
		case "not_found":
			return { error: "not_found", status: "not_found" };
		case "owner_unreachable":
			return { error: "owner_unreachable", status: "owner_unreachable" };
		case "not_owner":
			return { error: "not_owner", status: "not_owner", current_owner: error.current_owner };
		case "transient_error":
			return { error: error.error, status: "transient_error" };
		case "rejected":
			return {
				error: error.error,
				status: "rejected",
				...(error.count !== undefined && { count: error.count }),
			};
	}
}

const UNAVAILABLE = { error: "credentials_unavailable", status: "transient_error" } as const;

/** Parse a JSON body; an absent or empty body parses as `{}`. */
async function readJson(c: { req: { text(): Promise<string> } }): Promise<unknown> {
	const text = await c.req.text();
	if (text.trim() === "") return {};
	return JSON.parse(text);
}

function validId(id: string): boolean {
	return id.length > 0 && id.length <= MAX_CREDENTIAL_ID_LENGTH;
}

export function createCredentialsRoutes(db: Database, service: CredentialRouteService | null) {
	return new Hono()
		.get("/", (c) => {
			const scopeParam = c.req.query("scope_type");
			let scopeType: z.infer<typeof credentialScopeTypeSchema> | undefined;
			if (scopeParam !== undefined) {
				const parsed = credentialScopeTypeSchema.safeParse(scopeParam);
				if (!parsed.success) return c.json({ error: "invalid_scope_type" }, 400);
				scopeType = parsed.data;
			}
			const credentials: CredentialMetadata[] = service
				? service.listMetadata(scopeType)
				: listCredentialsMetadata(db, scopeType ? { scopeType } : undefined);
			const vault = service?.vaultStatus() ?? { vault_ready: false, active_key_id: null };
			return c.json({ credentials, ...vault });
		})
		.put("/:id", async (c) => {
			if (!service) return c.json(UNAVAILABLE, 503);
			const id = c.req.param("id");
			if (!validId(id)) return c.json({ error: "invalid_id" }, 400);
			let body: unknown;
			try {
				body = await readJson(c);
			} catch {
				return c.json({ error: "invalid_json" }, 400);
			}
			const parsed = putBodySchema.safeParse(body);
			// Zod issues name paths and codes; `.message` never echoes input values.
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
			const existedLive = findCredentialById(db, id)?.deleted === 0;
			const result = await service.putCredential({ id, ...parsed.data });
			if (!result.ok) return c.json(errorBody(result.error), errorStatus(result.error));
			return c.json(result.value, existedLive ? 200 : 201);
		})
		.delete("/:id", async (c) => {
			if (!service) return c.json(UNAVAILABLE, 503);
			const id = c.req.param("id");
			if (!validId(id)) return c.json({ error: "invalid_id" }, 400);
			const result = await service.deleteCredential(id);
			if (!result.ok) return c.json(errorBody(result.error), errorStatus(result.error));
			return c.json({ deleted: true as const, credential: result.value });
		})
		.post("/rotate-key", async (c) => {
			if (!service) return c.json(UNAVAILABLE, 503);
			const result = await service.rotateKey();
			if (!result.ok) return c.json(errorBody(result.error), errorStatus(result.error));
			return c.json({
				key_id: result.value.keyId,
				re_sealed: result.value.resealed,
				failed: result.value.failed,
			});
		})
		.post("/prune-keys", async (c) => {
			if (!service) return c.json(UNAVAILABLE, 503);
			let body: unknown;
			try {
				body = await readJson(c);
			} catch {
				return c.json({ error: "invalid_json" }, 400);
			}
			const parsed = pruneBodySchema.safeParse(body);
			if (!parsed.success) return c.json({ error: "invalid_body" }, 400);
			const result = service.pruneKeys(parsed.data.key_id);
			if (!result.ok) return c.json(errorBody(result.error), errorStatus(result.error));
			if (result.value.status === "rejected") {
				const rejected = { status: "rejected" as const, error: result.value.error };
				return c.json(
					{ ...rejected, ...(result.value.count !== undefined && { count: result.value.count }) },
					result.value.error === "key_in_use" ? 409 : 400,
				);
			}
			return c.json({ pruned_key_ids: result.value.key_ids });
		})
		.post("/:id/owner", async (c) => {
			if (!service) return c.json(UNAVAILABLE, 503);
			const id = c.req.param("id");
			if (!validId(id)) return c.json({ error: "invalid_id" }, 400);
			let body: unknown;
			try {
				body = await readJson(c);
			} catch {
				return c.json({ error: "invalid_json" }, 400);
			}
			const parsed = ownerBodySchema.safeParse(body);
			if (!parsed.success) return c.json({ error: "invalid_body" }, 400);
			const result = await service.setOwner(id, parsed.data.target_site_id);
			if (!result.ok) return c.json(errorBody(result.error), errorStatus(result.error));
			return c.json(result.value);
		});
}

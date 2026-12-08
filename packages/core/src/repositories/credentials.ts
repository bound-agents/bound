import type { Database } from "bun:sqlite";
import {
	CREDENTIAL_METADATA_COLUMNS,
	type CredentialMetadata,
	type CredentialRow,
	type CredentialScopeType,
} from "@bound/shared";
import { getAll, getOne, queryBuilder } from "../query-builder";

/**
 * Repository for the synced `credentials` table (replicated credential store,
 * docs/design/specs/2026-12-07-replicated-credential-store.md §4.1). Metadata
 * finders never select `ciphertext` or `nonce` (R-CS6).
 */

function selectCredentials() {
	return queryBuilder.selectFrom("credentials").selectAll().$castTo<CredentialRow>();
}

/** The row for `id`, live or tombstoned, or null. */
export function findCredentialById(db: Database, id: string): CredentialRow | null {
	return getOne(db, selectCredentials().where("id", "=", id));
}

/** Non-secret metadata for live credentials, optionally filtered by scope type. */
export function listCredentialsMetadata(
	db: Database,
	options?: { scopeType?: CredentialScopeType },
): CredentialMetadata[] {
	let query = queryBuilder
		.selectFrom("credentials")
		.select([...CREDENTIAL_METADATA_COLUMNS])
		.where("deleted", "=", 0);
	if (options?.scopeType) query = query.where("scope_type", "=", options.scopeType);
	return getAll(db, query.orderBy("id").$castTo<CredentialMetadata>());
}

/** Every live credential row (sealed), ordered by id. */
export function listLiveCredentials(db: Database): CredentialRow[] {
	return getAll(db, selectCredentials().where("deleted", "=", 0).orderBy("id"));
}

/**
 * Live `active` oauth bundles with a non-null `expires_at` at or before
 * `dueBeforeIso` (R-CS21), optionally limited to the given owners.
 */
export function listDueOAuthBundles(
	db: Database,
	options: { dueBeforeIso: string; ownerSiteIds?: readonly string[] },
): CredentialRow[] {
	let query = selectCredentials()
		.where("deleted", "=", 0)
		.where("kind", "=", "oauth_bundle")
		.where("status", "=", "active")
		.where("expires_at", "is not", null)
		.where("expires_at", "<=", options.dueBeforeIso);
	if (options.ownerSiteIds) {
		if (options.ownerSiteIds.length === 0) return [];
		query = query.where("refresh_owner", "in", [...options.ownerSiteIds]);
	}
	return getAll(db, query.orderBy("expires_at").orderBy("id"));
}

export function countLiveCredentials(db: Database): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("credentials")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("deleted", "=", 0),
	);
	return row?.count ?? 0;
}

/** Live rows sealed under `keyId` — gates pruning (R-CS13b). */
export function countLiveCredentialsByKeyId(db: Database, keyId: string): number {
	const row = getOne(
		db,
		queryBuilder
			.selectFrom("credentials")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.where("deleted", "=", 0)
			.where("key_id", "=", keyId),
	);
	return row?.count ?? 0;
}

/**
 * Live rows to re-seal on rotation (R-CS13): with `activeKeyId`, only rows not
 * already sealed under it; otherwise every live row.
 */
export function listAllCredentialsForKeyRotation(
	db: Database,
	activeKeyId?: string,
): CredentialRow[] {
	let query = selectCredentials().where("deleted", "=", 0);
	if (activeKeyId !== undefined) query = query.where("key_id", "!=", activeKeyId);
	return getAll(db, query.orderBy("id"));
}

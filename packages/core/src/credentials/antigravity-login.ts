/**
 * The Antigravity login as a replicated credential
 * (2026-12-29-antigravity-external-turns.md R-ET62, R-ET63, R-ET64, R-ET69, R-ET169).
 *
 * The login is an opaque string (the harness's token files, bundled by the
 * caller). Bound seals, reads, and deletes it; it never parses or refreshes
 * it (R-ET63). Errors name the failure code only, never the login bytes.
 */
import type { Database } from "bun:sqlite";
import { findCredentialById } from "../repositories/credentials";
import { openCredentialPayload, type SealingKey, type VaultKeyResolver } from "./envelope";
import { deleteCredentialRow, putStaticCredential } from "./store";

export const ANTIGRAVITY_LOGIN_CREDENTIAL_ID = "provider:antigravity:login";
const ANTIGRAVITY_PROVIDER_SCOPE_ID = "antigravity";

/** Seal `login` as the provider's one `secret` credential (R-ET62, R-ET64). */
export function sealAntigravityLogin(
	db: Database,
	siteId: string,
	login: string,
	sealingKey: SealingKey | null,
): void {
	const written = putStaticCredential(
		db,
		siteId,
		{
			id: ANTIGRAVITY_LOGIN_CREDENTIAL_ID,
			kind: "secret",
			scope_type: "provider",
			scope_id: ANTIGRAVITY_PROVIDER_SCOPE_ID,
			payload: { kind: "secret", value: login },
		},
		sealingKey,
	);
	if (!written.ok) throw new Error(`cannot seal the Antigravity login: ${written.error}`);
}

/** The sealed login, or null when absent, tombstoned, or sealed under a key this host lacks. */
export function readAntigravityLogin(
	db: Database,
	resolveKey: VaultKeyResolver | null,
): string | null {
	if (!resolveKey) return null;
	const row = findCredentialById(db, ANTIGRAVITY_LOGIN_CREDENTIAL_ID);
	if (!row) return null;
	const opened = openCredentialPayload(row, resolveKey);
	if (!opened.ok || opened.value.kind !== "secret") return null;
	return opened.value.value;
}

/** Tombstone the login at sign-out (R-ET69); a missing row is a no-op. */
export function deleteAntigravityLogin(db: Database, siteId: string): void {
	deleteCredentialRow(db, siteId, ANTIGRAVITY_LOGIN_CREDENTIAL_ID);
}

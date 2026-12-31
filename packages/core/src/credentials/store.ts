/**
 * Credential row writes for the replicated credential store
 * (docs/design/specs/2026-12-07-replicated-credential-store.md).
 *
 * Locally originated mutations go through the change-log outbox (R-CS28).
 * {@link applyCredentialRowGenerationMonotonic} is the one non-outbox apply:
 * a requester installing the owner's sealed row from a `credential_refresh` /
 * `credential_mutate` response (R-CS11, R-CS19) without echoing a change_log
 * entry the owner already replicates.
 */
import type { Database } from "bun:sqlite";
import {
	type CredentialKind,
	type CredentialPayload,
	type CredentialRow,
	type CredentialScopeType,
	err,
	generateHlc,
	ok,
	type Result,
	type TypedEventEmitter,
} from "@bound/shared";
import { dangerouslyExecuteRawWrite, insertRow, updateRowIf, withTx } from "../change-log";
import { findCredentialById } from "../repositories/credentials";
import {
	type CredentialOpenError,
	openCredentialPayload,
	projectExpiresAt,
	type SealingKey,
	sealCredentialPayload,
	type VaultKeyResolver,
} from "./envelope";

/** Ordering key of a credential row (R-CS27). */
export interface CredentialVersion {
	generation: number;
	modified_at: string;
	updated_by: string;
}

/** Lexicographic `(generation, modified_at, updated_by)` comparison: -1, 0, or 1. */
export function compareCredentialVersion(a: CredentialVersion, b: CredentialVersion): -1 | 0 | 1 {
	const ga = Number(a.generation);
	const gb = Number(b.generation);
	if (ga !== gb) return ga < gb ? -1 : 1;
	if (a.modified_at !== b.modified_at) return a.modified_at < b.modified_at ? -1 : 1;
	if (a.updated_by !== b.updated_by) return a.updated_by < b.updated_by ? -1 : 1;
	return 0;
}

/**
 * Fixed-width string that sorts like {@link compareCredentialVersion}, used as
 * the consistency-entry ordering key so digest merge decisions respect
 * generation (R-CS27).
 */
export function credentialVersionKey(version: CredentialVersion): string {
	return `${String(Number(version.generation)).padStart(20, "0")}|${version.modified_at}|${version.updated_by}`;
}

const CREDENTIAL_COLUMNS = [
	"id",
	"kind",
	"scope_type",
	"scope_id",
	"ciphertext",
	"nonce",
	"key_id",
	"generation",
	"updated_by",
	"refresh_owner",
	"expires_at",
	"status",
	"last_refreshed_at",
	"last_error",
	"created_at",
	"modified_at",
	"deleted",
] as const satisfies readonly (keyof CredentialRow)[];

/**
 * Install `row` iff it is strictly newer than the local copy (R-CS27), without
 * a change_log entry. Emits local `changelog:written` for `credentials` after
 * commit when the row advanced and an event bus is supplied (R-CS19, R-CS24).
 */
export function applyCredentialRowGenerationMonotonic(
	db: Database,
	row: CredentialRow,
	options?: { eventBus?: TypedEventEmitter; siteId?: string },
): { applied: boolean } {
	const applied = withTx(
		db,
		() => {
			const local = findCredentialById(db, row.id);
			if (local && compareCredentialVersion(row, local) <= 0) return false;
			const values = CREDENTIAL_COLUMNS.map((column) => row[column] ?? null);
			dangerouslyExecuteRawWrite(db, {
				sql: `INSERT INTO credentials (${CREDENTIAL_COLUMNS.join(", ")}) VALUES (${CREDENTIAL_COLUMNS.map(() => "?").join(", ")})
				ON CONFLICT(id) DO UPDATE SET ${CREDENTIAL_COLUMNS.filter((c) => c !== "id")
					.map((c) => `${c} = excluded.${c}`)
					.join(", ")}`,
				params: values,
				reason:
					"R-CS11/R-CS19 requester-side apply of the refresh_owner's sealed row; the owner's own outbox entry replicates it, so a local change_log entry would only echo",
			});
			return true;
		},
		{ immediate: true },
	);
	if (applied && options?.eventBus) {
		options.eventBus.emit("changelog:written", {
			hlc: generateHlc(new Date().toISOString(), null, options.siteId ?? row.updated_by),
			tableName: "credentials",
			siteId: options.siteId ?? row.updated_by,
		});
	}
	return { applied };
}

export type CredentialWriteError =
	"unsupported_kind" | "kind_mismatch" | "scope_mismatch" | "not_found" | "no_sealing_key";

export interface PutStaticCredentialInput {
	id: string;
	kind: Extract<CredentialKind, "secret" | "header_map" | "oauth_client">;
	scope_type: CredentialScopeType;
	scope_id: string;
	payload: CredentialPayload;
}

const STATIC_KINDS = new Set<CredentialKind>(["secret", "header_map", "oauth_client"]);

/**
 * Create or update a static credential locally through the outbox (R-CS11):
 * a new id seals at generation 1, a tombstone un-deletes at `N + 1`, and a live
 * static row advances to `local.generation + 1`.
 */
export function putStaticCredential(
	db: Database,
	siteId: string,
	input: PutStaticCredentialInput,
	sealingKey: SealingKey | null,
	nowIso: string = new Date().toISOString(),
): Result<CredentialRow, CredentialWriteError> {
	if (!STATIC_KINDS.has(input.kind) || input.payload.kind !== input.kind) {
		return err(STATIC_KINDS.has(input.kind) ? "kind_mismatch" : "unsupported_kind");
	}
	if (!sealingKey) return err("no_sealing_key");
	return withTx(db, () => {
		const local = findCredentialById(db, input.id);
		if (local && local.deleted === 0) {
			if (local.kind !== input.kind) return err("kind_mismatch");
			if (local.scope_type !== input.scope_type || local.scope_id !== input.scope_id) {
				return err("scope_mismatch");
			}
		}
		const generation = local ? Number(local.generation) + 1 : 1;
		const identity = {
			id: input.id,
			kind: input.kind,
			scope_type: input.scope_type,
			scope_id: input.scope_id,
			generation,
		};
		const sealed = sealCredentialPayload(identity, input.payload, sealingKey);
		const row: CredentialRow = {
			...identity,
			...sealed,
			updated_by: siteId,
			refresh_owner: null,
			expires_at: projectExpiresAt(input.payload),
			status: "active",
			last_refreshed_at: null,
			last_error: null,
			created_at: local?.created_at ?? nowIso,
			modified_at: nowIso,
			deleted: 0,
		};
		if (!local) {
			insertRow(db, "credentials", row, siteId);
		} else {
			const { id: _id, ...updates } = row;
			if (
				!updateRowIf(db, "credentials", input.id, { generation: local.generation }, updates, siteId)
			) {
				throw new Error(`credential ${input.id} changed concurrently`);
			}
		}
		return ok(findCredentialById(db, input.id) as CredentialRow);
	});
}

/**
 * Tombstone a credential through the outbox (R-CS12): zero `ciphertext`,
 * `nonce`, and `key_id`, increment `generation`, set `deleted = 1`. Deleting an
 * already-tombstoned row is a no-op that returns it unchanged.
 */
export function deleteCredentialRow(
	db: Database,
	siteId: string,
	id: string,
): Result<CredentialRow, "not_found"> {
	return withTx(db, () => {
		const local = findCredentialById(db, id);
		if (!local) return err("not_found");
		if (local.deleted === 1) return ok(local);
		const updated = updateRowIf(
			db,
			"credentials",
			id,
			{ generation: local.generation },
			{
				ciphertext: "",
				nonce: "",
				key_id: "",
				generation: Number(local.generation) + 1,
				deleted: 1,
				updated_by: siteId,
			},
			siteId,
		);
		if (!updated) throw new Error(`credential ${id} changed concurrently`);
		return ok(findCredentialById(db, id) as CredentialRow);
	});
}

export type ReSealResult =
	| { status: "resealed"; row: CredentialRow }
	| { status: "generation_conflict"; current: CredentialRow }
	| { status: "not_found" }
	| { status: "tombstone" }
	| { status: "open_failed"; error: Exclude<CredentialOpenError, "tombstone"> };

export interface ReSealOptions {
	/** Transform the decrypted payload before sealing (e.g. owner re-authorization). */
	transformPayload?: (payload: CredentialPayload) => CredentialPayload;
	/** Column overrides written alongside the new generation (e.g. `refresh_owner`). */
	columns?: Partial<
		Pick<CredentialRow, "refresh_owner" | "status" | "last_error" | "last_refreshed_at">
	>;
}

/**
 * Decrypt and re-seal under `sealingKey` at `generation + 1`, compare-and-swap
 * on `expectedGeneration` (R-CS13). A concurrent advance returns
 * `generation_conflict` with the current row so the caller re-reads and retries.
 */
export function reSealCredentialRowWithCas(
	db: Database,
	siteId: string,
	id: string,
	expectedGeneration: number,
	sealingKey: SealingKey,
	resolveKey: VaultKeyResolver,
	options?: ReSealOptions,
): ReSealResult {
	return withTx(db, (): ReSealResult => {
		const local = findCredentialById(db, id);
		if (!local) return { status: "not_found" };
		if (local.deleted === 1) return { status: "tombstone" };
		if (Number(local.generation) !== expectedGeneration) {
			return { status: "generation_conflict", current: local };
		}
		const opened = openCredentialPayload(local, resolveKey);
		if (!opened.ok) {
			if (opened.error === "tombstone") return { status: "tombstone" };
			return { status: "open_failed", error: opened.error };
		}
		const payload = options?.transformPayload
			? options.transformPayload(opened.value)
			: opened.value;
		const generation = expectedGeneration + 1;
		const sealed = sealCredentialPayload({ ...local, generation }, payload, sealingKey);
		const updated = updateRowIf(
			db,
			"credentials",
			id,
			{ generation: local.generation },
			{
				...sealed,
				generation,
				updated_by: siteId,
				expires_at: projectExpiresAt(payload),
				...options?.columns,
			},
			siteId,
		);
		if (!updated) {
			return {
				status: "generation_conflict",
				current: findCredentialById(db, id) as CredentialRow,
			};
		}
		return { status: "resealed", row: findCredentialById(db, id) as CredentialRow };
	});
}

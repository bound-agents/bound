/**
 * Every host, leader or not, sweeps its login copies when the Antigravity
 * login credential is tombstoned, locally or by sync
 * (2026-12-29-antigravity-external-turns.md R-ET69).
 */
import type { Database } from "bun:sqlite";
import { findCredentialById } from "@bound/core";
import type { TypedEventEmitter } from "@bound/shared";
import type { AgyLoginController } from "./login";

/** The replicated credential that holds the sealed login bundle. */
export const AGY_LOGIN_CREDENTIAL_ID = "provider:antigravity:login";

export interface AgyLoginTombstoneOptions {
	db: Database;
	eventBus: Pick<TypedEventEmitter, "on" | "off">;
	controller: Pick<AgyLoginController, "onCredentialDeleted">;
	onError?: (error: unknown) => void;
}
/**
 * Subscribe to `credentials` writes; fires once per tombstone, and once at
 * subscribe when the login is already tombstoned (a crash between the
 * tombstone and the sweep). A failed sweep is retried on the next
 * `credentials` write. Returns the unsubscribe.
 */
export function subscribeAgyLoginTombstone(options: AgyLoginTombstoneOptions): () => void {
	const { db, eventBus, controller } = options;
	let deleted = false;
	const evaluate = (): void => {
		const now = findCredentialById(db, AGY_LOGIN_CREDENTIAL_ID)?.deleted === 1;
		const fire = now && !deleted;
		deleted = now;
		if (!fire) return;
		void controller.onCredentialDeleted().catch((error) => {
			deleted = false;
			options.onError?.(error);
		});
	};
	const listener = (event: { tableName: string }): void => {
		if (event.tableName === "credentials") evaluate();
	};
	eventBus.on("changelog:written", listener);
	evaluate();
	return () => eventBus.off("changelog:written", listener);
}

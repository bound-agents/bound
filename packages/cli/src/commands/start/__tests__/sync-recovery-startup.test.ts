import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	type AppContext,
	applySchema,
	recordSyncRecoveryTransfer,
	setSyncRecoveryVerificationFailure,
} from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { initSync } from "../sync.js";

for (const keyring of ["valid", "invalid", "absent"] as const) {
	test(`initSync reconciles local recovery before opening sessions with ${keyring} keyring`, async () => {
		using db = new Database(":memory:");
		applySchema(db);
		const gap = { first_missed_hlc: "first", pruned_through_hlc: "last" };
		recordSyncRecoveryTransfer(db, "kept", gap, "waiting");
		recordSyncRecoveryTransfer(db, "gone", gap, "timeout");
		setSyncRecoveryVerificationFailure(db, "gone", "deadline-exceeded");
		const warnings: string[] = [];
		const result = await initSync(
			{
				db,
				siteId: "local",
				eventBus: new TypedEventEmitter(),
				logger: {
					info() {},
					debug() {},
					warn(message: string) {
						warnings.push(message);
					},
					error() {},
				},
				optionalConfig:
					keyring === "absent"
						? {}
						: {
								keyring:
									keyring === "valid"
										? { ok: true, value: { hosts: { kept: {} } } }
										: { ok: false, error: new Error("invalid keyring") },
							},
			} as unknown as AppContext,
			{ siteId: "local", privateKey: {} as CryptoKey },
			undefined,
		);
		try {
			expect(warnings).toEqual([]);
			expect(result.wsClient).toBeNull();
			expect(
				db
					.query("SELECT peer_site_id, status FROM sync_recovery_transfer ORDER BY peer_site_id")
					.all(),
			).toEqual(
				keyring === "invalid"
					? [
							{ peer_site_id: "gone", status: "timeout" },
							{ peer_site_id: "kept", status: "interrupted" },
						]
					: [],
			);
			expect(
				db.query("SELECT peer_site_id FROM sync_recovery_verification_failures").all(),
			).toEqual(keyring === "invalid" ? [{ peer_site_id: "gone" }] : []);
		} finally {
			result.pruningHandle?.stop();
			result.wsTransport?.stop();
			result.wsClient?.close();
		}
	});
}

import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, recordSyncRecoveryConflict } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import { runSyncStatus } from "../sync-status.js";

const SINCE = "2026-01-01T00:00:00.000Z";

test.each([
	{ scenario: "shows pending recovery for a peer without a sync cursor", legacy: false },
	{ scenario: "shows normal peer status without the recovery obligations table", legacy: true },
])("sync-status $scenario", async ({ legacy }) => {
	// The CLI opens an independent connection to the configured data directory.
	const root = mkdtempSync(join(tmpdir(), "bound-sync-status-recovery-"));
	const dataDir = join(root, "data");
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));
	try {
		mkdirSync(dataDir);
		{
			using db = new Database(join(dataDir, "bound.db"));
			applySchema(db);
			db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', 'hub')");
			db.run(
				"INSERT INTO hosts (site_id, host_name, modified_at) VALUES ('spoke-site', 'spoke', ?)",
				[SINCE],
			);
			const hlc = `${SINCE}_0000_hub`;
			if (legacy) {
				db.run("DROP TABLE sync_recovery_conflicts");
				db.run("DROP TABLE sync_recovery_obligations");
				db.run("DROP TABLE sync_recovery_verification_failures");
				db.run("DROP TABLE sync_recovery_retry");
				db.run("INSERT INTO sync_state (peer_site_id, last_sent) VALUES ('spoke-site', ?)", [hlc]);
			} else {
				db.run(
					"INSERT INTO sync_recovery_obligations VALUES ('spoke-site', ?, ?), ('retry-peer', ?, ?)",
					[hlc, hlc, hlc, hlc],
				);
				db.run(
					"INSERT INTO sync_recovery_retry (peer_site_id, first_missed_hlc, pruned_through_hlc, reason, failure_count, failed_at_ms) VALUES ('retry-peer', ?, ?, 'digest-mismatch', 2, ?)",
					[hlc, hlc, Date.now() + 60_000],
				);
				db.run(
					"INSERT INTO sync_recovery_verification_failures VALUES ('spoke-site', 'deadline-exceeded'), ('other-peer', 'read-failed')",
				);
				db.run(
					`INSERT INTO sync_recovery_conflicts VALUES
					('spoke-site', 'files', 'file-id', 'secondary-unique-conflict', ?)`,
					[SINCE],
				);
				for (let i = 0; i < 65; i++) {
					recordSyncRecoveryConflict(
						db,
						"spoke-site",
						"files",
						`overflow-${i}`,
						"secondary-unique-conflict",
					);
				}
			}
		}
		await runSyncStatus({ configDir: join(root, "config") });
		const output = lines.join("\n");
		if (legacy) {
			expect(output).toContain("Peer sync status:");
			expect(output).toMatch(/│ spoke-si\.\.\s+│ never\s+│ 0\s+│/);
			expect(output).not.toContain("Pending sync recovery");
		} else {
			expect(output).toContain("Pending sync recovery (local to this host):");
			expect(output).toContain(
				`spoke (spoke-site): outbound replay paused (first missed write: ${SINCE})`,
			);
			expect(output).toContain(
				"spoke (spoke-site): recovery verification blocked: deadline-exceeded",
			);
			expect(output).toContain("boundctl sync-recovery-reset spoke-site --yes");
			expect(output).not.toContain("sync-recovery-reset other-peer");
			expect(output).toContain("other-peer: recovery verification blocked: read-failed");
			expect(output).toContain(
				"retry-peer: recovery verification failed: digest-mismatch (2 consecutive failures; retry in 2000 ms)",
			);
			expect(output).toContain(
				`files key "file-id": secondary-unique-conflict (first seen: ${SINCE})`,
			);
			expect(output).toContain(
				"files: additional conflict details omitted: secondary-unique-conflict",
			);
		}
	} finally {
		log.mockRestore();
		await cleanupTmpDir(root);
	}
});

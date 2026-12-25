import { expect, test } from "bun:test";
import { RecoverySchemaMismatch } from "@bound/core";
import { InvalidRecoveryScanRow, InvalidVerificationDatabase } from "../recovery-state.js";
import { encodeRecoveryReply, executeRecoveryJob } from "../recovery-verification-worker.js";
import { recoveryWalFixture } from "./recovery-wal-fixture.js";

test("worker reports the pinned snapshot budget and returns the proof after closing SQLite", () => {
	using wal = recoveryWalFixture();
	using db = wal.open("worker");
	const budgets: number[] = [];
	const reply = executeRecoveryJob({ path: db.filename, options: {} }, (ms) => budgets.push(ms));
	expect(budgets).toHaveLength(1);
	expect(budgets[0]).toBeGreaterThanOrEqual(10_000);
	expect(reply).toEqual({
		kind: "proof",
		proof: {
			digest: expect.stringMatching(/^recovery-v2:[0-9a-f]{64}$/),
			history: { latestRetainedHlc: null, hlcFloor: null, gap: null },
		},
	});
	expect(db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()).toEqual({
		busy: 0,
		log: 0,
		checkpointed: 0,
	});
});

test.each([
	[new RecoverySchemaMismatch("files"), { kind: "schema-mismatch", table: "files" }],
	[new InvalidVerificationDatabase("encoding"), { kind: "invalid-database", database: "encoding" }],
	[new InvalidRecoveryScanRow("files", "private-key"), { kind: "invalid-row-image" }],
	[new Error("private database path"), { kind: "read-failed" }],
])("worker maps %p to a bounded typed reply without error details", (error, expected) => {
	const reply = executeRecoveryJob(
		{ path: "unused", options: {} },
		() => {},
		() => {
			throw error;
		},
	);
	expect(JSON.parse(encodeRecoveryReply(reply))).toEqual(expected);
});

test("worker replaces oversized UTF-8 history with a fixed failure before sending", () => {
	expect(
		encodeRecoveryReply({
			kind: "proof",
			proof: {
				digest: `recovery-v2:${"0".repeat(64)}`,
				history: { latestRetainedHlc: "界".repeat(1500), hlcFloor: null, gap: null },
			},
		}),
	).toBe('{"kind":"read-failed"}');
});

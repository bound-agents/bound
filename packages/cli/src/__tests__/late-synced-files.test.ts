/** #922: a file reaches the live workspace by every way sync can store its row. */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import { createClusterFs, createVfsRehydrator, hydrateWorkspace } from "@bound/sandbox";
import type { ChangeLogEntry } from "@bound/shared";
import { recoveryWalFixture } from "../../../sync/src/__tests__/recovery-wal-fixture";
import { mergeRecoveryPage } from "../../../sync/src/recovery-merge";
import { readRecoveryState } from "../../../sync/src/recovery-state";
import { applyColumnChunk, applySnapshotRows, replayEvents } from "../../../sync/src/reducers";

const PATH = "/home/user/late.txt";
const OLD = "2001-01-01T00:00:00.000Z";
const row = {
	id: PATH,
	path: PATH,
	content: "late",
	is_binary: 0,
	deleted: 0,
	size_bytes: 4,
	created_at: OLD,
	modified_at: OLD,
	created_by: null,
	host_origin: null,
};

let here: Database;
let peer: Database;
beforeEach(() => {
	here = new Database(":memory:");
	peer = new Database(":memory:");
	applySchema(here);
	applySchema(peer);
	insertRow(peer, "files", row, "peer");
});
afterEach(() => {
	here.close();
	peer.close();
});

const ARRIVALS: Array<[string, () => void | Promise<void>]> = [
	[
		"replay",
		() => {
			const log = peer.query("SELECT * FROM change_log").all() as ChangeLogEntry[];
			expect(replayEvents(here, log).applied).toBe(1);
		},
	],
	["snapshot and row backfill", () => void applySnapshotRows(here, "files", [row])],
	[
		"recovery backfill",
		async () => {
			using wal = recoveryWalFixture();
			using source = wal.open("peer");
			insertRow(source, "files", row, "peer");
			for await (const page of readRecoveryState(source)) {
				if (page.table === "files") mergeRecoveryPage(here, page, { role: "hub", siteId: "peer" });
			}
		},
	],
	[
		"chunked content",
		() => {
			applySnapshotRows(here, "files", [{ ...row, content: "" }]);
			applyColumnChunk(here, "files", PATH, "content", 0, "la");
			applyColumnChunk(here, "files", PATH, "content", 1, "te");
		},
	],
];

test.each(ARRIVALS)("%s after the startup load and an earlier run", async (_name, arrive) => {
	const fs = createClusterFs({ hostName: "test", syncEnabled: false });
	await hydrateWorkspace(fs, here);
	const rehydrate = createVfsRehydrator(fs, here);
	await rehydrate();
	await arrive();
	await rehydrate();
	expect(await fs.exists(PATH)).toBe(true);
	expect(await fs.readFile(PATH)).toBe("late");
});

test("chunks that arrive on both sides of a run", async () => {
	const fs = createClusterFs({ hostName: "test", syncEnabled: false });
	const rehydrate = createVfsRehydrator(fs, here);
	applySnapshotRows(here, "files", [{ ...row, content: "" }]);
	applyColumnChunk(here, "files", PATH, "content", 0, "la");
	await rehydrate();
	applyColumnChunk(here, "files", PATH, "content", 1, "te");
	await rehydrate();
	expect(await fs.readFile(PATH)).toBe("late");
});

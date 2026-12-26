import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import { createClusterFs, createVfsRehydrator } from "../cluster-fs";

test("hydration includes same-millisecond arrivals without overwriting later live edits", async () => {
	const db = new Database(":memory:");
	const now = "2026-12-26T12:00:00.000Z";
	setSystemTime(new Date(now));
	try {
		applySchema(db);
		const fs = createClusterFs({ hostName: "test", syncEnabled: false });
		const rehydrate = createVfsRehydrator(fs, db);
		const first = "/home/user/first.txt";
		const second = "/home/user/second.txt";
		const write = (path: string) =>
			insertRow(
				db,
				"files",
				{
					id: path,
					path,
					content: "stored",
					is_binary: 0,
					deleted: 0,
					size_bytes: 6,
					created_at: now,
					modified_at: now,
				},
				"test-site",
			);
		write(first);
		await rehydrate();
		expect(await fs.exists(first)).toBe(true);
		expect(await fs.readFile(first)).toBe("stored");
		await fs.writeFile(first, "unsaved live edit");
		// The previous scan has finished, but the clock has not advanced.
		write(second);
		await rehydrate();
		expect(await fs.readFile(second)).toBe("stored");
		expect(await fs.readFile(first)).toBe("unsaved live edit");
		// A changed row at the same timestamp is not mistaken for a duplicate.
		updateRow(db, "files", first, { content: "new stored", modified_at: now }, "test-site");
		await rehydrate();
		expect(await fs.readFile(first)).toBe("new stored");
	} finally {
		setSystemTime();
		db.close();
	}
});

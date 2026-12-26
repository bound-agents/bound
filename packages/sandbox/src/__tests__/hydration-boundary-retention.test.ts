import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { applySchema, insertRow, updateRow } from "@bound/core";
import { createClusterFs, createVfsRehydrator, rehydrateWorkspaceIncremental } from "../cluster-fs";
import { unsavedEditsOf } from "../unsaved-edits";
import type { MountableFs } from "../vfs";

const T0 = "2026-12-26T12:00:00.000Z";
const FUTURE = "2099-01-01T00:00:00.000Z";
const FIRST = "/home/user/first.txt";
// Rows load in path order, so this one is reached after the others.
const BLOCKED = "/home/user/z-blocked";

function write(db: Database, path: string, content = "stored", modifiedAt = T0) {
	insertRow(
		db,
		"files",
		{
			id: path,
			path,
			content,
			is_binary: 0,
			deleted: 0,
			size_bytes: content.length,
			created_at: modifiedAt,
			modified_at: modifiedAt,
		},
		"test-site",
	);
}

describe("hydration boundary fingerprints", () => {
	let db: Database;
	let fs: MountableFs;

	beforeEach(() => {
		setSystemTime(new Date(T0));
		db = new Database(":memory:");
		applySchema(db);
		fs = createClusterFs({ hostName: "test", syncEnabled: false });
	});

	afterEach(() => {
		setSystemTime();
		db.close();
	});

	test("retries a row a link kept out once the link is removed", async () => {
		const link = "/home/user/latest";
		await fs.symlink("/home/user/uploads/new.txt", link);
		write(db, link, "stored", FUTURE);
		const rehydrate = createVfsRehydrator(fs, db);
		await rehydrate();
		expect(await fs.exists("/home/user/uploads/new.txt")).toBe(false);

		await fs.rm(link);
		await rehydrate();
		expect(await fs.exists(link)).toBe(true);
		expect(await fs.readFile(link)).toBe("stored");
	});

	test("does not reload rows the cursor reaches or passes", async () => {
		const later = "/home/user/later.txt";
		write(db, FIRST);
		write(db, later, "stored", FUTURE);
		const rehydrate = createVfsRehydrator(fs, db);
		await rehydrate();
		await fs.writeFile(FIRST, "live edit");
		await fs.writeFile(later, "live edit");

		for (const time of ["2026-12-26T12:00:01.000Z", "2026-12-26T12:00:02.000Z"]) {
			setSystemTime(new Date(time));
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("live edit");
			expect(await fs.readFile(later)).toBe("live edit");
		}
	});

	test("a failed pass retries and keeps edits to rows loaded before it", async () => {
		const second = "/home/user/second.txt";
		write(db, FIRST);
		const rehydrate = createVfsRehydrator(fs, db);
		await rehydrate();
		await fs.writeFile(FIRST, "live edit");
		await fs.mkdir(BLOCKED);
		write(db, BLOCKED);
		write(db, second);
		await expect(rehydrate()).rejects.toThrow("EISDIR");

		await fs.rm(BLOCKED, { recursive: true });
		await rehydrate();
		expect(await fs.readFile(BLOCKED)).toBe("stored");
		expect(await fs.readFile(second)).toBe("stored");
		expect(await fs.readFile(FIRST)).toBe("live edit");
	});

	test("overlapping runs load the row and later keep a live edit", async () => {
		write(db, FIRST);
		const rehydrate = createVfsRehydrator(fs, db);
		await Promise.all([rehydrate(), rehydrate()]);
		expect(await fs.readFile(FIRST)).toBe("stored");
		await fs.writeFile(FIRST, "live edit");
		await rehydrate();
		expect(await fs.readFile(FIRST)).toBe("live edit");
	});

	test("does not apply one database's fingerprints to another", async () => {
		const other = new Database(":memory:");
		try {
			applySchema(other);
			write(db, FIRST);
			write(other, FIRST);
			const cursor = await rehydrateWorkspaceIncremental(fs, db, T0);
			await fs.writeFile(FIRST, "live edit");
			await rehydrateWorkspaceIncremental(fs, other, cursor);
			expect(await fs.readFile(FIRST)).toBe("stored");
		} finally {
			other.close();
		}
	});

	describe("after a pass that failed part way", () => {
		test("keeps a live edit to a row that pass loaded", async () => {
			await fs.mkdir(BLOCKED);
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.readFile(FIRST)).toBe("stored");
			await fs.writeFile(FIRST, "live edit");

			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(BLOCKED)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("keeps the edit while the row fails repeatedly as time passes", async () => {
			await fs.mkdir(BLOCKED);
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			await fs.writeFile(FIRST, "live edit");
			for (const second of [1, 2, 3]) {
				setSystemTime(new Date(Date.parse(T0) + second * 1000));
				await expect(rehydrate()).rejects.toThrow("EISDIR");
				expect(await fs.readFile(FIRST)).toBe("live edit");
			}
			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(BLOCKED)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("loads a version stored between failing passes, once", async () => {
			await fs.mkdir(BLOCKED);
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			// Same timestamp, so only the content tells the versions apart.
			db.run("UPDATE files SET content = 'newer' WHERE id = ?", [FIRST]);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.readFile(FIRST)).toBe("newer");

			await fs.writeFile(FIRST, "live edit");
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("retries a row a link kept out", async () => {
			const link = "/home/user/latest";
			await fs.symlink("/home/user/uploads/new.txt", link);
			await fs.mkdir(BLOCKED);
			write(db, link);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.exists("/home/user/uploads/new.txt")).toBe(false);

			await fs.rm(link);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.readFile(link)).toBe("stored");
		});

		test("keeps an edit to a row loaded because an earlier edit was dropped", async () => {
			write(db, FIRST);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			await fs.mkdir(BLOCKED);
			write(db, BLOCKED);
			updateRow(db, "files", FIRST, { content: "newer" }, "test-site");
			const { refetch } = unsavedEditsOf(fs);
			refetch.add(FIRST).add(BLOCKED);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect([...refetch]).toEqual([BLOCKED]);
			expect(await fs.readFile(FIRST)).toBe("newer");

			await fs.writeFile(FIRST, "live edit");
			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("forgets rows that are no longer stored while another keeps failing", async () => {
			await fs.mkdir(BLOCKED);
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			db.run("UPDATE files SET deleted = 1 WHERE id = ?", [FIRST]);
			await expect(rehydrate()).rejects.toThrow("EISDIR");

			// The identical version loads again only if its fingerprint is gone.
			await fs.rm(FIRST);
			db.run("UPDATE files SET deleted = 0 WHERE id = ?", [FIRST]);
			await expect(rehydrate()).rejects.toThrow("EISDIR");
			expect(await fs.readFile(FIRST)).toBe("stored");
		});
	});

	describe("overlapping passes of which one fails", () => {
		/** Run `action` in place of the first write to `path`. */
		function onFirstWrite(path: string, action: () => Promise<void>) {
			const original = fs.writeFile.bind(fs);
			let pending = true;
			fs.writeFile = async (target, ...rest) => {
				if (target === path && pending) {
					pending = false;
					await action();
				}
				return original(target, ...rest);
			};
		}

		test("the first fails after a live edit", async () => {
			write(db, FIRST);
			write(db, BLOCKED);
			onFirstWrite(BLOCKED, async () => {
				await fs.writeFile(FIRST, "live edit");
				throw new Error("write failed");
			});
			const rehydrate = createVfsRehydrator(fs, db);
			const results = await Promise.allSettled([rehydrate(), rehydrate()]);
			expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
			expect(await fs.readFile(BLOCKED)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("the second fails on a row stored during the first", async () => {
			const late = "/home/user/late.txt";
			write(db, FIRST);
			write(db, BLOCKED);
			onFirstWrite(BLOCKED, async () => {
				await fs.writeFile(FIRST, "live edit");
				write(db, late);
			});
			onFirstWrite(late, async () => {
				throw new Error("write failed");
			});
			const rehydrate = createVfsRehydrator(fs, db);
			const results = await Promise.allSettled([rehydrate(), rehydrate()]);
			expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
			await rehydrate();
			expect(await fs.readFile(late)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});
	});
});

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

describe("hydration of rows around a failure", () => {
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

	test("does not reload unchanged rows as time passes", async () => {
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
		await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
		write(db, BLOCKED);
		write(db, second);
		await rehydrate();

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
			await rehydrateWorkspaceIncremental(fs, db);
			await fs.writeFile(FIRST, "live edit");
			await rehydrateWorkspaceIncremental(fs, other);
			expect(await fs.readFile(FIRST)).toBe("stored");
		} finally {
			other.close();
		}
	});

	describe("while another row cannot be written", () => {
		test("keeps a live edit to a row that pass loaded", async () => {
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("stored");
			await fs.writeFile(FIRST, "live edit");

			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(BLOCKED)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("keeps the edit while the row fails repeatedly as time passes", async () => {
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			await fs.writeFile(FIRST, "live edit");
			for (const second of [1, 2, 3]) {
				setSystemTime(new Date(Date.parse(T0) + second * 1000));
				await rehydrate();
				expect(await fs.readFile(FIRST)).toBe("live edit");
			}
			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(BLOCKED)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("loads a version stored between failing passes, once", async () => {
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			// Same timestamp, so only the content tells the versions apart.
			db.run("UPDATE files SET content = 'newer' WHERE id = ?", [FIRST]);
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("newer");

			await fs.writeFile(FIRST, "live edit");
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("retries a row a link kept out", async () => {
			const link = "/home/user/latest";
			await fs.symlink("/home/user/uploads/new.txt", link);
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, link);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			expect(await fs.exists("/home/user/uploads/new.txt")).toBe(false);

			await fs.rm(link);
			await rehydrate();
			expect(await fs.readFile(link)).toBe("stored");
		});

		test("keeps an edit to a row loaded because an earlier edit was dropped", async () => {
			write(db, FIRST);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, BLOCKED);
			updateRow(db, "files", FIRST, { content: "newer" }, "test-site");
			const { refetch } = unsavedEditsOf(fs);
			refetch.add(FIRST).add(BLOCKED);
			await rehydrate();
			expect([...refetch]).toEqual([BLOCKED]);
			expect(await fs.readFile(FIRST)).toBe("newer");

			await fs.writeFile(FIRST, "live edit");
			await fs.rm(BLOCKED, { recursive: true });
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});

		test("loads an identical version again after its row was deleted", async () => {
			await fs.writeFile(`${BLOCKED}/mine.txt`, "mine");
			write(db, FIRST);
			write(db, BLOCKED);
			const rehydrate = createVfsRehydrator(fs, db);
			await rehydrate();
			db.run("UPDATE files SET deleted = 1 WHERE id = ?", [FIRST]);
			await rehydrate();

			expect(await fs.exists(FIRST)).toBe(false);
			db.run("UPDATE files SET deleted = 0 WHERE id = ?", [FIRST]);
			await rehydrate();
			expect(await fs.readFile(FIRST)).toBe("stored");
		});
	});

	describe("overlapping passes of which one hits a write error", () => {
		/** Run `action` in place of the first write to `path`, whether plain or guarded. */
		function onFirstWrite(path: string, action: () => Promise<void>) {
			const write = fs.writeFile.bind(fs);
			const writeIf = fs.writeFileIf.bind(fs);
			let pending = true;
			const intercept = async (target: string) => {
				if (target !== path || !pending) return;
				pending = false;
				await action();
			};
			fs.writeFile = async (target, ...rest) => {
				await intercept(target);
				return write(target, ...rest);
			};
			fs.writeFileIf = async (target, ...rest) => {
				await intercept(target);
				return writeIf(target, ...rest);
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
			expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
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
			expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
			await rehydrate();
			expect(await fs.readFile(late)).toBe("stored");
			expect(await fs.readFile(FIRST)).toBe("live edit");
		});
	});
});

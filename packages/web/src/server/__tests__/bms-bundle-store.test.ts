import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, findFileByPathActive } from "@bound/core";
import { createClusterFs } from "@bound/sandbox";
import { TypedEventEmitter } from "@bound/shared";
import { DEFAULT_BMS_BUNDLE_LIMITS } from "../bms-bundle";
import { createBmsBundleWriter } from "../bms-bundle-store";

const DIR = "/home/user/mcp-servers/demo";
const text = (value: string) => new TextEncoder().encode(value);

describe("createBmsBundleWriter", () => {
	let db: Database;
	let eventBus: TypedEventEmitter;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		eventBus = new TypedEventEmitter();
	});

	async function seed() {
		const fs = createClusterFs({ hostName: "localhost", syncEnabled: true });
		const write = createBmsBundleWriter(db, "site-a", eventBus, fs);
		await write(DIR, [
			{ path: "server.js", data: text("v1") },
			{ path: "old.txt", data: text("stale") },
		]);
		return { fs, write };
	}

	it("replaces the directory and persists the difference to the files table", async () => {
		const { fs, write } = await seed();
		await write(DIR, [
			{ path: "server.js", data: text("v2") },
			{ path: "lib/util.js", data: text("util") },
		]);

		expect(await fs.readFile(`${DIR}/server.js`)).toBe("v2");
		expect(await fs.readFile(`${DIR}/lib/util.js`)).toBe("util");
		expect(await fs.exists(`${DIR}/old.txt`)).toBe(false);
		expect(findFileByPathActive(db, `${DIR}/server.js`)?.content).toBe("v2");
		expect(findFileByPathActive(db, `${DIR}/lib/util.js`)?.content).toBe("util");
		expect(findFileByPathActive(db, `${DIR}/old.txt`)).toBeNull();
	});

	it("restores the previous directory when persistence rejects the change set", async () => {
		const { fs, write } = await seed();
		const oversized = new Uint8Array(DEFAULT_BMS_BUNDLE_LIMITS.maxFileBytes + 1);

		await expect(
			write(DIR, [
				{ path: "server.js", data: text("v2") },
				{ path: "huge.bin", data: oversized },
			]),
		).rejects.toThrow();

		expect(await fs.readFile(`${DIR}/server.js`)).toBe("v1");
		expect(await fs.readFile(`${DIR}/old.txt`)).toBe("stale");
		expect(await fs.exists(`${DIR}/huge.bin`)).toBe(false);
		expect(findFileByPathActive(db, `${DIR}/server.js`)?.content).toBe("v1");
		expect(findFileByPathActive(db, `${DIR}/old.txt`)?.content).toBe("stale");
		expect(findFileByPathActive(db, `${DIR}/huge.bin`)).toBeNull();
	});

	it("restores the previous directory when persistence throws", async () => {
		const { fs, write } = await seed();
		db.run("DROP TABLE files");

		await expect(write(DIR, [{ path: "new.js", data: text("new") }])).rejects.toThrow();

		expect(await fs.readFile(`${DIR}/server.js`)).toBe("v1");
		expect(await fs.readFile(`${DIR}/old.txt`)).toBe("stale");
		expect(await fs.exists(`${DIR}/new.js`)).toBe(false);
	});
});

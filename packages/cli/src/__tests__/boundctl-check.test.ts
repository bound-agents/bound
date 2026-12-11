import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { type CliIO, main } from "../boundctl-main";

/**
 * `boundctl check` dispatch bodies driven through main() against a real
 * schema-applied data DB: create → list → show → update → delete, plus the
 * missing-name usage errors.
 */

function captureIO(): { io: CliIO; logs: string[]; errors: string[] } {
	const logs: string[] = [];
	const errors: string[] = [];
	return { io: { log: (m) => logs.push(m), error: (m) => errors.push(m) }, logs, errors };
}

let templateDir: string;
let templateDbPath: string;

beforeAll(() => {
	templateDir = mkdtempSync(
		join(tmpdir(), `boundctl-check-tpl-${randomBytes(4).toString("hex")}-`),
	);
	templateDbPath = join(templateDir, "bound.db");
	const db = new Database(templateDbPath);
	applySchema(db);
	applyMetricsSchema(db);
	db.query("INSERT INTO host_meta (key, value) VALUES (?, ?)").run("site_id", "site-check-cli");
	db.close();
});

afterAll(() => {
	cleanupTmpDirSync(templateDir);
});

describe("boundctl check", () => {
	let tmp: string;
	let dataDir: string;

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), `boundctl-check-${randomBytes(4).toString("hex")}-`));
		dataDir = join(tmp, "data");
		mkdirSync(dataDir);
		copyFileSync(templateDbPath, join(dataDir, "bound.db"));
	});

	afterEach(() => {
		cleanupTmpDirSync(tmp);
	});

	const liveChecks = () => {
		const db = new Database(join(dataDir, "bound.db"), { readonly: true });
		try {
			return db
				.query("SELECT name, command, paused FROM checks WHERE deleted = 0 ORDER BY name")
				.all() as Array<{ name: string; command: string; paused: number }>;
		} finally {
			db.close();
		}
	};

	it("creates, lists, shows, updates, and deletes a check", async () => {
		const create = captureIO();
		expect(
			await main(
				[
					"check",
					"create",
					"--name",
					"disk-free",
					"--command",
					"df -h",
					"--trigger",
					"on_change",
					"--data-dir",
					dataDir,
				],
				create.io,
			),
		).toBe(0);
		expect(create.errors).toEqual([]);
		expect(liveChecks()).toMatchObject([{ name: "disk-free", command: "df -h" }]);

		const list = captureIO();
		expect(await main(["check", "list", "--data-dir", dataDir], list.io)).toBe(0);
		expect(list.errors).toEqual([]);

		const show = captureIO();
		expect(await main(["check", "show", "disk-free", "--data-dir", dataDir], show.io)).toBe(0);
		expect(show.errors).toEqual([]);

		const update = captureIO();
		expect(
			await main(
				[
					"check",
					"update",
					"--name",
					"disk-free",
					"--command",
					"df -k",
					"--pause",
					"--data-dir",
					dataDir,
				],
				update.io,
			),
		).toBe(0);
		expect(update.errors).toEqual([]);
		expect(liveChecks()).toMatchObject([{ name: "disk-free", command: "df -k", paused: 1 }]);

		const del = captureIO();
		expect(await main(["check", "delete", "disk-free", "--data-dir", dataDir], del.io)).toBe(0);
		expect(liveChecks()).toEqual([]);
	});

	it("reports a failing check body as exit 1", async () => {
		const { io, errors } = captureIO();
		expect(await main(["check", "show", "no-such-check", "--data-dir", dataDir], io)).toBe(1);
		expect(errors.join("\n")).toContain("check command failed");
	});

	it("requires a name for show, delete, and run", async () => {
		for (const sub of ["show", "delete", "run"]) {
			const { io, errors } = captureIO();
			expect(await main(["check", sub, "--data-dir", dataDir], io)).toBe(1);
			expect(errors.join("\n")).toContain(`boundctl check ${sub} <name>`);
		}
	});

	it("check run reports an unreachable daemon as exit 1", async () => {
		const { io, errors } = captureIO();
		expect(
			await main(
				["check", "run", "disk-free", "--url", "http://127.0.0.1:9", "--data-dir", dataDir],
				io,
			),
		).toBe(1);
		expect(errors.join("\n")).toContain("check command failed");
	});
});

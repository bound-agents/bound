import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, getDurableWork, insertDurableWork } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { main } from "../boundctl-main";

it("lists previews, redrives, and purges via the local operator CLI", async () => {
	const dir = mkdtempSync(join(tmpdir(), "boundctl-workspool-"));
	const path = join(dir, "bound.db");
	const output: string[] = [];
	const run = (...args: string[]) =>
		main(["workspool", ...args, "--data-dir", dir], {
			log: (line) => output.push(line),
			error: (line) => output.push(line),
		});
	try {
		expect(await run("list")).toBe(1);
		expect(existsSync(path)).toBe(false);
		using db = new Database(path);
		applySchema(db);
		insertDurableWork(db, {
			id: "dead",
			kind: "client_tool",
			target_site_id: "local",
			idempotency_key: "key",
			payload: '{"message":"operator preview"}',
		});
		db.run("UPDATE durable_work SET claim_state = 'dead_letter'");
		expect(await run("list", "--stale-ms", "0")).toBe(0);
		expect(JSON.parse(output.at(-1) ?? "[]")).toMatchObject([
			{ id: "dead", payload_preview: '{"message":"operator preview"}' },
		]);
		expect(await run("redrive", "--id", "dead")).toBe(0);
		expect(getDurableWork(db, "dead")?.claim_state).toBe("pending");
		output.length = 0;
		expect(await run("redrive", "--id", "dead")).toBe(1);
		expect(output).toEqual([
			JSON.stringify([{ id: "dead", outcome: "rejected: not dead-lettered" }], null, 2),
			"1 of 1 rows were not redriven",
		]);
		expect(await run("purge", "--all-unclaimed")).toBe(0);
		expect(getDurableWork(db, "dead")).not.toBeNull();
		expect(await run("purge", "--all-unclaimed", "--force", "--kind", "client_tool")).toBe(0);
		expect(getDurableWork(db, "dead")).toBeNull();
	} finally {
		cleanupTmpDirSync(dir);
	}
});

it.each([
	["redrive", "pass exactly one --id, or --kind with --all-dead-lettered"],
	["purge", "pass --dead-lettered or --all-unclaimed"],
])("rejects %s without a selector", async (action, usage) => {
	const dir = mkdtempSync(join(tmpdir(), "boundctl-workspool-"));
	const output: string[] = [];
	const errors: string[] = [];
	try {
		using db = new Database(join(dir, "bound.db"));
		applySchema(db);
		const code = await main(["workspool", action, "--data-dir", dir], {
			log: (line) => output.push(line),
			error: (line) => errors.push(line),
		});
		expect(code).toBe(1);
		expect(errors).toEqual([usage]);
		expect(output).toEqual([]);
	} finally {
		cleanupTmpDirSync(dir);
	}
});

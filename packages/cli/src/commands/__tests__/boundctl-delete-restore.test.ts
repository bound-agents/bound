/**
 * #1049: a webhook or check deleted by `boundctl` has its cancel restored by the
 * daemon, as a web delete does. The delete runs in its own process, as the
 * command does, and the daemon (this process) restores the overturned cancel.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { reassertCancels } from "@bound/agent/src/task-cancel";
import { applySchema, updateRow } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { checkCreate } from "../check.js";
import { webhookCreate } from "../webhook.js";

const SITE_ID = "test-site";
const commandsDir = resolve(import.meta.dir, "..");

let dir: string;
let dbPath: string;
let db: Database;
let originalLog: typeof console.log;

beforeEach(() => {
	originalLog = console.log;
	console.log = () => {};
	dir = mkdtempSync(join(tmpdir(), "boundctl-delete-"));
	dbPath = join(dir, "bound.db");
	db = new Database(dbPath);
	db.run("PRAGMA journal_mode = WAL");
	applySchema(db);
});

afterEach(() => {
	console.log = originalLog;
	db.close();
	cleanupTmpDirSync(dir);
});

/** Run the delete the way `boundctl` does: in a separate process that then exits. */
function deleteInOwnProcess(module: string, fn: string, name: string): void {
	const script = `
		import { Database } from "bun:sqlite";
		import { ${fn} } from ${JSON.stringify(join(commandsDir, module))};
		console.log = () => {};
		const db = new Database(${JSON.stringify(dbPath)});
		${fn}(db, ${JSON.stringify(SITE_ID)}, ${JSON.stringify(name)});
		db.close();
	`;
	const result = Bun.spawnSync(["bun", "-e", script], { cwd: commandsDir, stderr: "pipe" });
	expect(result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
}

function status(taskId: string): string {
	return (db.query("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string })
		.status;
}

function markRunning(taskId: string): void {
	const now = new Date().toISOString();
	db.run(
		"UPDATE tasks SET status = 'running', claimed_by = 'site-peer', claimed_at = ?, heartbeat_at = ?, lease_id = 'lease-1' WHERE id = ?",
		[now, now, taskId],
	);
}

const cases: Array<[string, () => string, string, string, string]> = [
	[
		"webhook delete",
		() => {
			webhookCreate(db, SITE_ID, { name: "hook" });
			return (
				db.query("SELECT task_id FROM webhooks WHERE name = 'hook'").get() as {
					task_id: string;
				}
			).task_id;
		},
		"webhook.ts",
		"webhookDelete",
		"hook",
	],
	[
		"check delete",
		() => {
			checkCreate(db, SITE_ID, { name: "probe", command: "true" });
			return (
				db.query("SELECT task_id FROM checks WHERE name = 'probe'").get() as {
					task_id: string;
				}
			).task_id;
		},
		"check.ts",
		"checkDelete",
		"probe",
	],
];

describe("#1049: boundctl deletes are restored by the daemon", () => {
	for (const [label, create, module, fn, name] of cases) {
		it(`restores a ${label}'s cancel that the running host overturned`, () => {
			const taskId = create();
			markRunning(taskId);
			deleteInOwnProcess(module, fn, name);
			expect(status(taskId)).toBe("cancelled");

			// A refresh the running peer wrote before it saw the cancel wins LWW.
			updateRow(db, "tasks", taskId, { status: "running", lease_id: "lease-1" }, "site-peer", {
				modifiedAt: new Date(Date.now() + 60_000).toISOString(),
			});
			expect(status(taskId)).toBe("running");

			expect(reassertCancels(db, SITE_ID)).toBe(1);
			expect(status(taskId)).toBe("cancelled");
		});
	}
});

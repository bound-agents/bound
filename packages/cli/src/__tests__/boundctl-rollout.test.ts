import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, haltRollout, insertRow, readRolloutSnapshot } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { type CliIO, main } from "../boundctl-main";
import {
	buildRolloutTarget,
	formatRolloutView,
	rolloutWriteFailure,
	runRolloutClear,
	runRolloutResume,
	runRolloutSet,
} from "../commands/rollout";

const SITE_ID = "site-rollout-ctl";

function captureIO(): { io: CliIO; logs: string[]; errors: string[] } {
	const logs: string[] = [];
	const errors: string[] = [];
	return { io: { log: (m) => logs.push(m), error: (m) => errors.push(m) }, logs, errors };
}

describe("boundctl rollout (#344)", () => {
	let dataDir: string;
	const open = () => new Database(join(dataDir, "bound.db"));

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "boundctl-rollout-"));
		const db = open();
		applySchema(db);
		db.query("INSERT INTO host_meta (key, value) VALUES ('site_id', ?)").run(SITE_ID);
		db.close();
	});
	afterEach(() => cleanupTmpDirSync(dataDir));

	it("sets a target with GitHub defaults, reports status, then clears it", async () => {
		const set = captureIO();
		expect(
			await main(["rollout", "set", "v0.0.280", "--hub-first", "--data-dir", dataDir], set.io),
		).toBe(0);
		let db = open();
		const target = readRolloutSnapshot(db).target;
		db.close();
		expect(target?.version).toBe("0.0.280");
		expect(target?.hub_first).toBe(true);
		expect(target?.sha256sums_url).toBe(
			"https://github.com/bound-agents/bound/releases/download/v0.0.280/SHA256SUMS",
		);
		expect(target?.artifact_url_template).toBe(
			"https://github.com/bound-agents/bound/releases/download/{tag}/{asset}",
		);

		const status = captureIO();
		expect(await main(["rollout", "status", "--data-dir", dataDir], status.io)).toBe(0);
		expect(status.logs[0]).toBe("Target:   0.0.280 (hub first)");

		const json = captureIO();
		expect(await main(["rollout", "status", "--json", "--data-dir", dataDir], json.io)).toBe(0);
		expect(JSON.parse(json.logs[0] ?? "{}").target.version).toBe("0.0.280");

		expect(await main(["rollout", "clear", "--data-dir", dataDir], captureIO().io)).toBe(0);
		db = open();
		expect(readRolloutSnapshot(db).target).toBeNull();
		db.close();
	});

	it("reports the configured hub and blocker from a spoke", async () => {
		const hub = "site-z";
		const hubUrl = "https://hub.example.test";
		writeFileSync(
			join(dataDir, "config.json"),
			JSON.stringify({
				sync: { hub: hubUrl },
				keyring: {
					hosts: { [hub]: { url: `${hubUrl}/`, public_keys: { "ml-dsa-87": "bWxkc2E=" } } },
				},
			}),
		);
		using db = open();
		for (const siteId of [SITE_ID, hub]) {
			insertRow(
				db,
				"hosts",
				{
					site_id: siteId,
					host_name: siteId,
					version: "0.0.279",
					modified_at: new Date().toISOString(),
				},
				SITE_ID,
			);
		}
		expect(
			await main(
				["rollout", "set", "0.0.280", "--hub-first", "--data-dir", dataDir],
				captureIO().io,
			),
		).toBe(0);
		const status = captureIO();
		expect(
			await main(["rollout", "status", "--config-dir", dataDir, "--data-dir", dataDir], status.io),
		).toBe(0);
		expect(status.logs[5]).toContain(`${hub} (hub)`);
		expect(status.logs[6]).toContain(`waiting on ${hub}`);
	});

	it("exits 2 on status while halted and resume lifts the halt", async () => {
		await main(["rollout", "set", "0.0.280", "--data-dir", dataDir], captureIO().io);
		const db = open();
		haltRollout(
			db,
			{
				site_id: "site-b",
				host_name: "spoke-b",
				version: "0.0.280",
				error: "preflight failed",
				halted_at: new Date().toISOString(),
			},
			"site-b",
		);
		db.close();
		const status = captureIO();
		expect(await main(["rollout", "status", "--data-dir", dataDir], status.io)).toBe(2);
		expect(status.logs.some((l) => l.startsWith("HALTED:   spoke-b"))).toBe(true);
		const resume = captureIO();
		expect(await main(["rollout", "resume", "--data-dir", dataDir], resume.io)).toBe(0);
		expect(resume.logs[0]).toContain("Halt lifted");
		expect(await main(["rollout", "status", "--data-dir", dataDir], captureIO().io)).toBe(0);
	});

	it("rejects a half-configured signature, a missing version, and unknown subcommands", async () => {
		const half = captureIO();
		expect(
			await main(
				["rollout", "set", "0.0.280", "--signing-public-key", "AAAA", "--data-dir", dataDir],
				half.io,
			),
		).toBe(1);
		expect(half.errors[0]).toContain("go together");
		const missing = captureIO();
		expect(await main(["rollout", "set", "--data-dir", dataDir], missing.io)).toBe(1);
		const unknown = captureIO();
		expect(await main(["rollout", "bogus"], unknown.io)).toBe(1);
		expect(unknown.errors.join("\n")).toContain("Usage: boundctl rollout");
		const bare = captureIO();
		expect(await main(["rollout"], bare.io)).toBe(1);
	});

	it("formats an empty view and honours explicit URLs", () => {
		expect(
			formatRolloutView({
				target: {
					version: "0.0.280",
					artifact_url_template: "u",
					sha256sums_url: "s",
					set_at: "t",
				},
				halt: null,
				dev_mode: false,
				hosts: [
					{
						site_id: "site-a",
						host_name: "spoke-a",
						version: "0.0.280",
						online_at: null,
						is_hub: false,
						state: "upgraded",
						supervisor_pid: 7,
						supervisor_started_at: "t",
						supervisor_commit: "old1234",
						supervisor_capabilities: ["env-reread"],
						supervisor_stale: true,
					},
				],
			}).at(-1),
		).toContain("site-a [supervisor old1234, stale]");
		expect(formatRolloutView({ target: null, halt: null, hosts: [] })).toEqual([
			"No rollout target is set.",
		]);
		const t = buildRolloutTarget(
			{
				version: "0.0.281",
				artifactUrlTemplate: "https://mirror/{version}/{asset}",
				sha256sumsUrl: "https://mirror/0.0.281/SHA256SUMS",
				sha256sumsSigUrl: "https://mirror/0.0.281/SHA256SUMS.sig",
				signingPublicKey: "AAAA",
				hubFirst: false,
			},
			new Date("2026-12-04T10:00:00.000Z"),
		);
		expect(t).toEqual({
			version: "0.0.281",
			artifact_url_template: "https://mirror/{version}/{asset}",
			sha256sums_url: "https://mirror/0.0.281/SHA256SUMS",
			sha256sums_sig_url: "https://mirror/0.0.281/SHA256SUMS.sig",
			signing_public_key: "AAAA",
			set_at: "2026-12-04T10:00:00.000Z",
		});
	});

	it("supports --hub-only on rollout set and formats it in status", async () => {
		const set = captureIO();
		expect(
			await main(["rollout", "set", "v0.0.299", "--hub-only", "--data-dir", dataDir], set.io),
		).toBe(0);
		expect(set.logs[0]).toContain("hub only");
		const db = open();
		const target = readRolloutSnapshot(db).target;
		db.close();
		expect(target?.hub_only).toBe(true);

		const status = captureIO();
		expect(await main(["rollout", "status", "--data-dir", dataDir], status.io)).toBe(0);
		expect(status.logs[0]).toBe("Target:   0.0.299 (hub only)");
	});

	it("points a read-only database at the daemon tool's rollout actions (#654)", async () => {
		// A live target and halt, so clear and resume have something to write.
		expect(await main(["rollout", "set", "v0.0.299", "--data-dir", dataDir], captureIO().io)).toBe(
			0,
		);
		const writable = open();
		haltRollout(
			writable,
			{
				site_id: "site-b",
				host_name: "spoke-b",
				version: "0.0.299",
				error: "preflight failed",
				halted_at: new Date().toISOString(),
			},
			"site-b",
		);
		writable.close();
		// What a sandboxed shell sees: SQLITE_READONLY on the first write.
		const db = new Database(join(dataDir, "bound.db"), { readonly: true });
		try {
			for (const run of [
				(io: CliIO) =>
					runRolloutSet(db, io, { version: "0.0.303", hubFirst: false, hubOnly: true }),
				(io: CliIO) => runRolloutClear(db, io),
				(io: CliIO) => runRolloutResume(db, io),
			]) {
				const out = captureIO();
				expect(run(out.io)).toBe(1);
				expect(out.logs).toEqual([]);
				expect(run(out.io)).toBe(1);
				const text = out.errors.join("\n");
				expect(text).toContain("readonly database");
				expect(text).toContain("`daemon` tool");
				expect(text).toContain("rollout_set");
				expect(text).toContain("Network > Rollout");
			}
		} finally {
			db.close();
		}
		// Nothing changed: the halt and target are still live.
		const after = open();
		const snapshot = readRolloutSnapshot(after);
		after.close();
		expect(snapshot.target?.version).toBe("0.0.299");
		expect(snapshot.halt?.host_name).toBe("spoke-b");
		expect(rolloutWriteFailure("rollout set", new Error("disk I/O error"))).toBe(
			"rollout set failed: disk I/O error",
		);
	});
});

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySchema, getClusterGuestLayer, publishClusterGuestLayer } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { main } from "../boundctl-main";

const layer = {
	v: 1 as const,
	generation: 2,
	manifest: "a".repeat(64),
	origin: "publisher",
	files: 3,
	bytes: 120,
	arch: "aarch64",
	image: "alpine-test",
};

describe("operator guest-layer CLI (#875)", () => {
	let root: string;
	let configDir: string;
	let db: Database;
	let output: string[];
	let errors: string[];
	const run = (...args: string[]) =>
		main(["guest-layer", ...args, "--config-dir", configDir], {
			log: (line) => output.push(line),
			error: (line) => errors.push(line),
		});
	const count = () => (db.query("SELECT COUNT(*) AS n FROM change_log").get() as { n: number }).n;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "boundctl-guest-layer-"));
		configDir = join(root, "config");
		mkdirSync(join(root, "data"));
		db = new Database(join(root, "data", "bound.db"));
		applySchema(db);
		db.run("INSERT INTO host_meta (key, value) VALUES ('site_id', 'operator-site')");
		output = [];
		errors = [];
	});
	afterEach(() => {
		db.close();
		cleanupTmpDirSync(root);
	});

	it("lists live layers in distro order with metadata and flags malformed values", async () => {
		publishClusterGuestLayer(db, "debian", layer, "publisher");
		publishClusterGuestLayer(db, "alpine", layer, "publisher");
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('sandbox.guest_layer.broken', '{oops', 't', 0)",
		);
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('sandbox.guest_layer.retired', '{}', 't', 1)",
		);
		const before = count();
		expect(await run("list")).toBe(0);
		const text = output.join("\n");
		expect(text).toContain("alpine");
		expect(text).toContain("publisher");
		expect(text).toContain("aarch64");
		expect(text).toContain(layer.manifest);
		expect(text).toContain("120");
		expect(text).toContain("invalid");
		expect(text.indexOf("alpine")).toBeLessThan(text.indexOf("debian"));
		expect(text).not.toContain("retired");
		expect(count()).toBe(before);
		expect(errors).toEqual([]);
	});

	it("reports an empty list", async () => {
		expect(await run("list")).toBe(0);
		expect(output.join("\n")).toContain("No shared guest layers");
	});

	it("lists a stopped daemon WAL database with no WAL or SHM sidecars", async () => {
		expect(db.query("PRAGMA journal_mode = WAL").get()).toEqual({ journal_mode: "wal" });
		publishClusterGuestLayer(db, "alpine", layer, "publisher");
		db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		db.close(true);
		// Model a stopped daemon's checkpointed WAL database without sidecars.
		const path = join(root, "stopped", "data", "bound.db");
		mkdirSync(join(root, "stopped", "data"), { recursive: true });
		copyFileSync(join(root, "data", "bound.db"), path);
		configDir = join(root, "stopped", "config");
		expect(existsSync(`${path}-wal`)).toBe(false);
		expect(existsSync(`${path}-shm`)).toBe(false);
		expect(await run("list")).toBe(0);
		expect(errors).toEqual([]);
		expect(JSON.parse(output[0]!)).toMatchObject({ distro: "alpine", status: "ok" });
		db = new Database(path);
	});

	it("requires explicit --yes without prompting or changing the outbox", async () => {
		publishClusterGuestLayer(db, "alpine", layer, "publisher");
		const before = count();
		expect(await run("remove", "alpine")).toBe(1);
		expect(errors.join("\n")).toContain("--yes");
		expect(count()).toBe(before);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("ok");
	});

	it("removes only the selected layer through a replicated tombstone", async () => {
		publishClusterGuestLayer(db, "alpine", layer, "publisher");
		publishClusterGuestLayer(db, "debian", layer, "publisher");
		const before = count();
		expect(await run("remove", "alpine", "--yes")).toBe(0);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("unset");
		expect(getClusterGuestLayer(db, "debian").status).toBe("ok");
		expect(count()).toBe(before + 1);
		const change = db
			.query(
				"SELECT site_id, table_name, row_id, row_data FROM change_log WHERE site_id = 'operator-site'",
			)
			.get() as { site_id: string; table_name: string; row_id: string; row_data: string };
		expect(change).toMatchObject({
			site_id: "operator-site",
			table_name: "cluster_config",
			row_id: "sandbox.guest_layer.alpine",
		});
		expect(JSON.parse(change.row_data).deleted).toBe(1);
		const text = output.join("\n");
		expect(text).toContain("on this host");
		expect(text).toContain("consistency check");
		expect(text).toContain("sync.ws.backfill_interval");
		expect(text).toContain("300 s");
		expect(text).toContain("0 disables only the periodic check");
		expect(text).toContain("reconnect or daemon start");
		expect(text).toContain("changed files");
		expect(text).toContain("publishing or applying");
		expect(text).toContain("list again later");
		expect(text).toContain("Installed files stay");
		expect(text).toContain("interrupted apply restores or deletes");
		expect(text).not.toContain("next sync");
	});

	it("treats removal of an absent layer as a successful no-op", async () => {
		expect(await run("remove", "alpine", "--yes")).toBe(0);
		expect(output.join("\n")).toContain("No shared guest layer");
		expect(count()).toBe(0);
	});

	it("can remove a malformed layer without parsing its value", async () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('sandbox.guest_layer.alpine', '{oops', 't', 0)",
		);
		expect(await run("remove", "alpine", "--yes")).toBe(0);
		expect(getClusterGuestLayer(db, "alpine").status).toBe("unset");
		expect(count()).toBe(1);
	});

	it.each([
		[],
		["remove"],
		["remove", "../alpine", "--yes"],
		["remove", "Alpine", "--yes"],
		["unknown"],
	])("rejects invalid invocation %j", async (...args) => {
		expect(await run(...args)).toBe(1);
		expect(errors.length).toBeGreaterThan(0);
		expect(count()).toBe(0);
	});

	it("requires an initialized site id before writing", async () => {
		db.run("DELETE FROM host_meta WHERE key = 'site_id'");
		publishClusterGuestLayer(db, "alpine", layer, "publisher");
		expect(await run("remove", "alpine", "--yes")).toBe(1);
		expect(errors.join("\n")).toContain("site_id");
		expect(getClusterGuestLayer(db, "alpine").status).toBe("ok");
	});

	it("does not create a database in an existing empty data directory", async () => {
		configDir = join(root, "empty", "config");
		mkdirSync(join(root, "empty", "data"), { recursive: true });
		expect(await run("list")).toBe(1);
		expect(await run("remove", "alpine", "--yes")).toBe(1);
		expect(existsSync(join(root, "empty", "data", "bound.db"))).toBe(false);
	});

	it("never prints the raw value, including malformed peer data", async () => {
		const raw = "private-value\u001b[31m\nnot-json";
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, 't', 0)", [
			"sandbox.guest_layer.alpine",
			raw,
		]);
		expect(await run("list")).toBe(0);
		expect(output.join("\n")).not.toContain("private-value");
		expect(await run("remove", "alpine", "--yes")).toBe(0);
		expect([...output, ...errors].join("\n")).not.toContain("private-value");
	});

	it("escapes DEL, C1, bidi and zero-width metadata while keeping valid JSON", async () => {
		const unsafe = "publisher\u007f\u0085\u009b\u202e\u2066\u200b\u200d\ufeff";
		publishClusterGuestLayer(
			db,
			"alpine",
			{ ...layer, origin: unsafe, image: unsafe },
			"publisher",
		);
		db.run("UPDATE cluster_config SET modified_at = ?", [unsafe]);
		expect(await run("list")).toBe(0);
		const line = output[0]!;
		expect(line).not.toMatch(/[\u007f-\u009f\u200b\u202e\u2066\ufeff]|\u200d/);
		expect(line).toContain("\\u007f");
		expect(line).toContain("\\u0085");
		expect(line).toContain("\\u202e");
		expect(line).toContain("\\u200b");
		expect(JSON.parse(line)).toMatchObject({ origin: unsafe, image: unsafe, modified_at: unsafe });
	});

	it("lists odd suffixes and removes their exact listed key through softDelete", async () => {
		const key = "sandbox.guest_layer.odd-suffix\u202e";
		db.run("INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, ?, 't', 0)", [
			key,
			"secret-invalid-value",
		]);
		expect(await run("list")).toBe(0);
		expect(JSON.parse(output[0]!)).toMatchObject({ key, name_status: "invalid", remove: key });
		expect(output[0]).not.toContain("secret-invalid-value");
		expect(await run("remove", key, "--yes")).toBe(0);
		const change = db.query("SELECT row_id, row_data FROM change_log").get() as {
			row_id: string;
			row_data: string;
		};
		expect(change.row_id).toBe(key);
		expect(JSON.parse(change.row_data).deleted).toBe(1);
		expect([...output, ...errors].join("\n")).not.toContain("\u202e");
	});

	it("explains names that cannot be passed as CLI arguments", async () => {
		const key = "sandbox.guest_layer.bad\0name";
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES (?, '{}', 't', 0)",
			[key],
		);
		expect(await run("list")).toBe(0);
		expect(JSON.parse(output[0]!)).toMatchObject({
			key,
			name_status: "invalid",
			remove: null,
			removal_error: "Key contains NUL; host CLI arguments cannot contain NUL.",
		});
		expect(await run("remove", key, "--yes")).toBe(1);
		expect(errors.join("\n")).toContain("NUL");
		expect(count()).toBe(0);
	});
});

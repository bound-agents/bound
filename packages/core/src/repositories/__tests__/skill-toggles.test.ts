import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "../../schema";
import { findClusterConfigValueByKey } from "../cluster-config";
import { getDisabledSkillKeys, setSkillEnabled } from "../skill-toggles";

const SITE = "site-a";
let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});
afterEach(() => db.close());

const changeLogCount = (): number =>
	(
		db
			.query(
				"SELECT COUNT(*) AS n FROM change_log WHERE table_name = 'cluster_config' AND row_id = 'skills.disabled'",
			)
			.get() as { n: number }
	).n;

describe("skill toggles (#514)", () => {
	it("reports nothing disabled when no row exists", () => {
		expect([...getDisabledSkillKeys(db)]).toEqual([]);
	});

	it("disables local and MCP-qualified keys through the outbox, sorted", () => {
		expect(setSkillEnabled(db, "pr-review", false, SITE)).toEqual(["pr-review"]);
		expect(setSkillEnabled(db, "github/triage", false, SITE)).toEqual([
			"github/triage",
			"pr-review",
		]);
		expect(findClusterConfigValueByKey(db, "skills.disabled")?.value).toBe(
			'["github/triage","pr-review"]',
		);
		expect(changeLogCount()).toBe(2);
	});

	it("treats a repeated toggle as a no-op write", () => {
		setSkillEnabled(db, "pr-review", false, SITE);
		expect(setSkillEnabled(db, "pr-review", false, SITE)).toEqual(["pr-review"]);
		expect(setSkillEnabled(db, "other", true, SITE)).toEqual(["pr-review"]);
		expect(changeLogCount()).toBe(1);
	});

	it("tombstones the row when the list empties and un-tombstones on re-disable", () => {
		setSkillEnabled(db, "pr-review", false, SITE);
		expect(setSkillEnabled(db, "pr-review", true, SITE)).toEqual([]);
		expect(findClusterConfigValueByKey(db, "skills.disabled")).toBeNull();
		expect(setSkillEnabled(db, "pr-review", false, SITE)).toEqual(["pr-review"]);
		expect([...getDisabledSkillKeys(db)]).toEqual(["pr-review"]);
	});

	it("enabling with no row present writes nothing", () => {
		expect(setSkillEnabled(db, "pr-review", true, SITE)).toEqual([]);
		expect(changeLogCount()).toBe(0);
	});

	it("ignores malformed or non-array values", () => {
		db.run(
			"INSERT INTO cluster_config (key, value, modified_at, deleted) VALUES ('skills.disabled', '{bad', '2026-01-01', 0)",
		);
		expect([...getDisabledSkillKeys(db)]).toEqual([]);
		db.run("UPDATE cluster_config SET value = '{\"a\":1}' WHERE key = 'skills.disabled'");
		expect([...getDisabledSkillKeys(db)]).toEqual([]);
		db.run("UPDATE cluster_config SET value = '[\"x\", 3]' WHERE key = 'skills.disabled'");
		expect([...getDisabledSkillKeys(db)]).toEqual(["x"]);
	});
});

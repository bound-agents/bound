import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ROUTING_MODEL_GROUPS_KEY, ROUTING_PROMPT_ADDITIONS_KEY } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow, softDelete } from "../../change-log";
import {
	findClusterConfigKeyByKeyIncludingDeleted,
	findClusterConfigValueByKey,
} from "../cluster-config";
import {
	getEffectiveModelGroups,
	getStoredModelGroups,
	getStoredPromptAdditions,
	listAdvertisedFamilySources,
	resolveModelPromptAdditions,
	resolveModelPromptAdditionText,
	saveStoredModelGroups,
	saveStoredPromptAdditions,
} from "../model-prompt-additions";

const SITE = "site-local";
let db: Database;
beforeEach(() => {
	db = createCoreTestDb();
});
afterEach(() => db.close());

function advertise(siteId: string, models: string | null): void {
	insertRow(
		db,
		"hosts",
		{ site_id: siteId, host_name: siteId, models, modified_at: "2026-01-01T00:00:00.000Z" },
		SITE,
	);
}
const addition = (text: string, attach: { groups?: string[]; models?: string[] }) => ({
	name: text,
	text,
	groups: attach.groups ?? [],
	models: attach.models ?? [],
});

describe("listAdvertisedFamilySources", () => {
	it("collects routes with a family from live hosts and skips unusable inventories", () => {
		advertise(
			"a",
			JSON.stringify([
				{ logical_model: "opus", family: "claude-opus" },
				{ logical_model: "no-family" },
				"legacy-string",
				null,
			]),
		);
		advertise("no-models", null);
		advertise("malformed", "{");
		advertise("not-a-list", "{}");
		advertise("gone", JSON.stringify([{ logical_model: "old", family: "old" }]));
		softDelete(db, "hosts", "gone", SITE);

		expect(listAdvertisedFamilySources(db)).toEqual([
			{ logical_model: "opus", family: "claude-opus" },
		]);
	});
});

describe("model groups", () => {
	it("applies operator edits on top of the advertised families", () => {
		advertise(
			"a",
			JSON.stringify([
				{ logical_model: "opus", family: "claude-opus" },
				{ logical_model: "haiku", family: "claude-haiku" },
			]),
		);
		saveStoredModelGroups(
			db,
			{ claude: { label: "Claude", members: ["extra"], excluded: ["haiku"] } },
			SITE,
		);

		const groups = new Map(getEffectiveModelGroups(db).map((group) => [group.id, group]));
		expect([...groups.keys()]).toEqual(["claude", "claude-haiku", "claude-opus"]);
		expect(groups.get("claude")).toMatchObject({
			label: "Claude",
			seeded: true,
			members: ["extra", "opus"],
		});
		expect(groups.get("claude-haiku")?.members).toEqual(["haiku"]);
	});

	it("replaces, clears and restores the stored edits in one row", () => {
		saveStoredModelGroups(db, {}, SITE);
		expect(findClusterConfigKeyByKeyIncludingDeleted(db, ROUTING_MODEL_GROUPS_KEY)).toBeNull();

		const mine = { mine: { members: ["a"], excluded: [] } };
		saveStoredModelGroups(db, { old: { members: ["b"], excluded: [] } }, SITE);
		saveStoredModelGroups(db, mine, SITE);
		expect(getStoredModelGroups(db)).toEqual(mine);

		saveStoredModelGroups(db, {}, SITE);
		expect(getStoredModelGroups(db)).toEqual({});
		expect(findClusterConfigKeyByKeyIncludingDeleted(db, ROUTING_MODEL_GROUPS_KEY)).not.toBeNull();

		saveStoredModelGroups(db, mine, SITE);
		expect(getStoredModelGroups(db)).toEqual(mine);
	});
});

describe("prompt additions", () => {
	it("stores additions in id order, whatever order the caller used", () => {
		saveStoredPromptAdditions(
			db,
			{ b: addition("B", { models: ["m"] }), a: addition("A", { models: ["m"] }) },
			SITE,
		);
		const stored = findClusterConfigValueByKey(db, ROUTING_PROMPT_ADDITIONS_KEY)?.value ?? "";
		expect(Object.keys(JSON.parse(stored))).toEqual(["a", "b"]);
		expect(getStoredPromptAdditions(db).b).toEqual(addition("B", { models: ["m"] }));
	});

	it("resolves direct and group attachments for the model in use", () => {
		advertise("a", JSON.stringify([{ logical_model: "opus", family: "claude-opus" }]));
		saveStoredPromptAdditions(
			db,
			{
				direct: addition("be brief", { models: ["opus"] }),
				family: addition("cite sources", { groups: ["claude"] }),
				unrelated: addition("no", { models: ["gpt"] }),
			},
			SITE,
		);

		expect(resolveModelPromptAdditions(db, "opus").map(({ id, via }) => ({ id, via }))).toEqual([
			{ id: "direct", via: ["model"] },
			{ id: "family", via: ["group:claude"] },
		]);
		expect(resolveModelPromptAdditionText(db, "opus")).toBe("be brief\n\ncite sources");
		expect(resolveModelPromptAdditionText(db, "gpt")).toBe("no");
		expect(resolveModelPromptAdditionText(db, "other")).toBeUndefined();
	});

	it("resolves nothing without a model or without additions", () => {
		expect(resolveModelPromptAdditions(db, "opus")).toEqual([]);
		saveStoredPromptAdditions(db, { a: addition("A", { models: ["opus"] }) }, SITE);
		expect(resolveModelPromptAdditions(db, undefined)).toEqual([]);
	});
});

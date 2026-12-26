import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { WEB_SEARCH_PROVIDER_KEY } from "@bound/shared";
import { createCoreTestDb } from "../../__tests__/test-database";
import { insertRow } from "../../change-log";
import {
	clearWebSearchProviderSetting,
	getWebSearchProviderSetting,
	setWebSearchProviderSetting,
} from "../web-search-config";

const SITE = "site-local";
let db: Database;
beforeEach(() => {
	db = createCoreTestDb();
});
afterEach(() => db.close());

describe("web search provider selection", () => {
	it("sets, replaces, clears and sets again", () => {
		expect(getWebSearchProviderSetting(db)).toEqual({ status: "unset" });
		expect(clearWebSearchProviderSetting(db, SITE)).toBe(false);

		setWebSearchProviderSetting(db, "exa", SITE);
		expect(getWebSearchProviderSetting(db)).toMatchObject({ status: "ok", setting: "exa" });
		setWebSearchProviderSetting(db, false, SITE);
		expect(getWebSearchProviderSetting(db)).toMatchObject({ status: "ok", setting: false });

		expect(clearWebSearchProviderSetting(db, SITE)).toBe(true);
		expect(getWebSearchProviderSetting(db)).toEqual({ status: "unset" });
		expect(clearWebSearchProviderSetting(db, SITE)).toBe(false);

		setWebSearchProviderSetting(db, "random", SITE);
		expect(getWebSearchProviderSetting(db)).toMatchObject({ status: "ok", setting: "random" });
	});

	it.each(["{", '"unknown-provider"'])("reports the stored value %s as invalid", (value) => {
		const modified_at = "2026-01-01T00:00:00.000Z";
		insertRow(
			db,
			"cluster_config",
			{ key: WEB_SEARCH_PROVIDER_KEY, value, modified_at, deleted: 0 },
			SITE,
		);
		expect(getWebSearchProviderSetting(db)).toEqual({ status: "invalid", modified_at });
	});
});

import { describe, expect, it } from "bun:test";
import type { PlatformConnectorConfig, PlatformsConfig } from "@bound/shared";
import { planPlatformsConfigReload } from "../live-config.js";

function connector(
	platform: string,
	overrides: Partial<PlatformConnectorConfig> = {},
): PlatformConnectorConfig {
	return {
		platform,
		token: `${platform}-token`,
		allowed_users: ["1"],
		leadership: "auto",
		failover_threshold_ms: 300_000,
		...overrides,
	};
}

const config = (...connectors: PlatformConnectorConfig[]): PlatformsConfig => ({ connectors });

describe("planPlatformsConfigReload (#900)", () => {
	it("applies allowed_users additions and removals live and needs no restart", () => {
		const plan = planPlatformsConfigReload(
			config(connector("discord", { allowed_users: ["1", "2"] }), connector("telegram")),
			config(connector("discord", { allowed_users: ["2", "3"] }), connector("telegram")),
		);
		expect(plan.allowedUsersChanged).toEqual(["discord"]);
		expect(plan.restartRequired).toEqual([]);
		expect(plan.applied.connectors[0]?.allowed_users).toEqual(["2", "3"]);
		expect(plan.applied.connectors[1]?.allowed_users).toEqual(["1"]);
	});

	it("reports every other changed connector setting as needing a restart and keeps it", () => {
		const plan = planPlatformsConfigReload(
			config(connector("discord")),
			config(
				connector("discord", {
					token: "rotated",
					signing_secret: "s",
					leadership: "standby",
					failover_threshold_ms: 600_000,
					allowed_users: [],
				}),
			),
		);
		expect(plan.restartRequired).toEqual([
			"discord.token",
			"discord.signing_secret",
			"discord.leadership",
			"discord.failover_threshold_ms",
		]);
		// allowed_users still applies; the restart-only fields keep their running values.
		expect(plan.allowedUsersChanged).toEqual(["discord"]);
		expect(plan.applied.connectors[0]).toEqual(connector("discord", { allowed_users: [] }));
	});

	it("reports added, removed and reordered connectors as needing a restart", () => {
		expect(
			planPlatformsConfigReload(config(connector("discord")), config(connector("telegram")))
				.restartRequired,
		).toEqual(["telegram (added)", "discord (removed)"]);
		const reordered = planPlatformsConfigReload(
			config(connector("discord"), connector("telegram")),
			config(connector("telegram"), connector("discord")),
		);
		expect(reordered.restartRequired).toEqual(["connector order"]);
		expect(reordered.applied.connectors.map((c) => c.platform)).toEqual(["discord", "telegram"]);
	});

	it("is a no-op when nothing changed", () => {
		const plan = planPlatformsConfigReload(
			config(connector("discord")),
			config(connector("discord")),
		);
		expect(plan).toEqual({
			applied: config(connector("discord")),
			allowedUsersChanged: [],
			restartRequired: [],
		});
	});
});

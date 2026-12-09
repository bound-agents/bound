import { expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOptionalConfigs } from "@bound/core";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import fc from "fast-check";

it("uses a unified empty connector list rather than reviving legacy entries", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uniqueArray(fc.constantFrom("discord", "0", "-1", "__proto__", "events:x"), {
				minLength: 1,
				maxLength: 4,
			}),
			async (names) => {
				const dir = mkdtempSync(join(tmpdir(), "bound-platform-config-"));
				const base = { connectors: names.map((platform) => ({ platform, allowed_users: ["1"] })) };
				try {
					writeFileSync(join(dir, "platforms.json"), JSON.stringify(base));
					const before = (await loadOptionalConfigs(dir)).platforms;
					expect(
						before?.ok && before.value.connectors.map((connector) => connector.platform),
					).toEqual(names);
					writeFileSync(
						join(dir, "config.json"),
						JSON.stringify({ platforms: { connectors: [] } }),
					);
					const after = (await loadOptionalConfigs(dir)).platforms;
					expect(after?.ok && after.value.connectors).toEqual([]);
				} finally {
					await cleanupTmpDir(dir);
				}
			},
		),
		{ numRuns: 12 },
	);
});

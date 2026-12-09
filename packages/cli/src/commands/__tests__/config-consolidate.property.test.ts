import { expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigSection, resolveConfigSectionSource } from "@bound/core";
import { networkSchema, syncSchema } from "@bound/shared";
import { cleanupTmpDir } from "@bound/shared/test-utils";
import fc from "fast-check";
import { runConfigConsolidate } from "../config-consolidate";

const layers = ["config.js", "config.json", "network.js", "network.json"] as const;
const data = fc.array(fc.constantFrom("https://a/", "https://b/", "0", "-1", "", "="), {
	maxLength: 3,
});

it("selects an entire network section, including [] over a nonempty base, after arbitrary layer edits", async () => {
	const spec = fc.record({
		layer: fc.constantFrom(...layers),
		value: fc.oneof(data, fc.constantFrom("broken", "omitted", "missing")),
		observe: fc.boolean(),
	});
	await fc.assert(
		fc.asyncProperty(fc.array(spec, { minLength: 3, maxLength: 12 }), async (ops) => {
			const dir = mkdtempSync(join(tmpdir(), "layered-config-property-"));
			try {
				type Entry = string[] | "broken" | "omitted";
				const model = new Map<string, Entry>([["network.json", ["https://base/"]]]);
				const write = (layer: string, value: Entry | "missing") => {
					const path = join(dir, layer);
					if (value === "missing") {
						model.delete(layer);
						rmSync(path, { force: true });
						return;
					}
					model.set(layer, value);
					const section = { allowedUrlPrefixes: value === "omitted" ? [] : value };
					const json = JSON.stringify(
						layer.startsWith("config")
							? value === "omitted"
								? {}
								: { network: section }
							: section,
					);
					writeFileSync(
						path,
						value === "broken" ? "{" : layer.endsWith(".js") ? `export default ${json};` : json,
					);
				};
				const check = async () => {
					const unified = layers.slice(0, 2).find((name) => model.has(name));
					const legacy = layers.slice(2).find((name) => model.has(name));
					const winner = unified && model.get(unified) !== "omitted" ? unified : legacy;
					const value = winner && model.get(winner);
					const source = winner
						? { filename: winner, unified: winner.startsWith("config") }
						: undefined;
					const loaded = await loadConfigSection(dir, "network", networkSchema);
					expect(loaded.source).toEqual(source);
					const resolved = await resolveConfigSectionSource(dir, "network");
					if (source) expect(resolved).toMatchObject(source);
					else expect(resolved).toBeNull();
					if (Array.isArray(value) || value === "omitted") {
						expect(loaded.result.ok && loaded.result.value.allowedUrlPrefixes).toEqual(
							value === "omitted" ? [] : value,
						);
					} else {
						expect(loaded.result.ok).toBe(false);
						expect(!loaded.result.ok && Boolean(loaded.result.error.notFound)).toBe(!winner);
					}
				};
				write("network.json", ["https://base/"]);
				write("config.json", []);
				await check();
				for (const { layer, value, observe } of ops) {
					write(layer, value);
					if (observe) await check();
				}
				await check();
			} finally {
				await cleanupTmpDir(dir);
			}
		}),
		{ numRuns: 30 },
	);
});

it("preserves layered JSON through dry run, a rejected operation, and write/remove", async () => {
	await fc.assert(
		fc.asyncProperty(data, fc.boolean(), async (prefixes, unify) => {
			const dir = mkdtempSync(join(tmpdir(), "consolidate-property-"));
			try {
				const base = { allowedUrlPrefixes: prefixes.length ? prefixes : ["https://base/"] };
				const sync = { hub: "http://hub/" };
				const override = { allowedUrlPrefixes: [] };
				const files = {
					"network.json": base,
					"sync.json": sync,
					...(unify
						? { "config.json": { network: override }, "network.js": "broken but shadowed" }
						: {}),
				};
				for (const [name, value] of Object.entries(files))
					writeFileSync(join(dir, name), typeof value === "string" ? value : JSON.stringify(value));
				const snapshot = () =>
					readdirSync(dir)
						.sort()
						.map((name) => [name, readFileSync(join(dir, name), "utf8")]);
				const before = snapshot();
				const deps = { log: () => {} };
				const expected = { network: unify ? override : base, sync };
				expect(JSON.parse((await runConfigConsolidate({ configDir: dir }, deps)).content)).toEqual(
					expected,
				);
				await expect(
					runConfigConsolidate({ configDir: dir, removeLegacy: true }, deps),
				).rejects.toThrow("requires --write");
				expect(snapshot()).toEqual(before);
				await runConfigConsolidate({ configDir: dir, write: true, removeLegacy: true }, deps);
				expect(readdirSync(dir)).toEqual(["config.json"]);
				const network = await loadConfigSection(dir, "network", networkSchema);
				const after = await loadConfigSection(dir, "sync", syncSchema);
				expect(network.result.ok && network.result.value.allowedUrlPrefixes).toEqual(
					expected.network.allowedUrlPrefixes,
				);
				expect(after.result.ok && after.result.value.hub).toBe(sync.hub);
			} finally {
				await cleanupTmpDir(dir);
			}
		}),
		{ numRuns: 20 },
	);
});

it("rejects an unknown unified key before considering valid legacy files", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom("0", "1", "-1", "", "__proto__", "constructor", "a.b#"),
			async (key) => {
				const dir = mkdtempSync(join(tmpdir(), "config-unknown-key-"));
				try {
					writeFileSync(join(dir, "config.json"), JSON.stringify({ [key]: {} }));
					writeFileSync(join(dir, "sync.json"), JSON.stringify({ hub: "http://legacy/" }));
					const loaded = await loadConfigSection(dir, "sync", syncSchema);
					expect(loaded.source).toEqual({ filename: "config.json", unified: true });
					expect(loaded.result.ok).toBe(false);
					if (!loaded.result.ok)
						expect(Object.keys(loaded.result.error.fieldErrors)).toEqual([key]);
					await expect(
						runConfigConsolidate(
							{ configDir: dir, write: true, removeLegacy: true },
							{ log: () => {} },
						),
					).rejects.toThrow();
					expect(readdirSync(dir).sort()).toEqual(["config.json", "sync.json"]);
				} finally {
					await cleanupTmpDir(dir);
				}
			},
		),
		{ numRuns: 14, examples: [["__proto__"], ["constructor"]] },
	);
});

it("preserves physical template lines and ignores export text in comments and strings", async () => {
	const prefix = fc.constantFrom(
		"",
		"/* export default {} */\n",
		'const note = "export default {}";\n',
	);
	await fc.assert(
		fc.asyncProperty(
			prefix,
			fc.constantFrom(" ", " /* export default {} */ ", " // export default {}\n"),
			fc.constantFrom("", " // tail", " /* tail */"),
			async (leading, between, trailing) => {
				const dir = mkdtempSync(join(tmpdir(), "consolidate-js-property-"));
				try {
					writeFileSync(
						join(dir, "network.js"),
						`${leading}export${between}default { allowedUrlPrefixes: [\`a\nb\`] };${trailing}`,
					);
					const deps = { log: () => {} };
					const before = await loadConfigSection(dir, "network", networkSchema);
					expect(before.result.ok && before.result.value.allowedUrlPrefixes).toEqual(["a\nb"]);
					await runConfigConsolidate({ configDir: dir, write: true, removeLegacy: true }, deps);
					const after = await loadConfigSection(dir, "network", networkSchema);
					expect(after.result).toEqual(before.result);
				} finally {
					await cleanupTmpDir(dir);
				}
			},
		),
		{ numRuns: 14 },
	);
});

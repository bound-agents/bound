import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import { loadDotenvIfReadable, parseDotenv } from "../lib/dotenv";

const keys = [
	"BOUND_PROP_A",
	"BOUND_PROP_B",
	"__proto__",
	"constructor",
	"0",
	"1",
	"-1",
	"",
	"A#",
] as const;
const frame = fc.record({
	key: fc.constantFrom(...keys),
	value: fc
		.array(fc.constantFrom(" ", "#", "=", "\\n", '\\"', "'", "雪", "${A}"), { maxLength: 5 })
		.map((parts) => parts.join("")),
	quote: fc.constantFrom("'", '"'),
	prefix: fc.constantFrom("", "export ", "export \t"),
});
const file = fc.array(frame, { minLength: 1, maxLength: 5 }).map((entries) => ({
	text: entries
		.map(
			({ key, value, quote, prefix }) =>
				`\t# comment\r\n\r\n ${prefix}${key} = ${quote}${value}${quote}  `,
		)
		.join("\r\n"),
	pairs: entries
		.filter(({ key }) => keys.indexOf(key) < 4)
		.map(({ key, value }) => [key, value] as const),
}));

it("parses generated physical lines with literal quoted interiors and last-write wins", () => {
	fc.assert(
		fc.property(file, ({ text, pairs }) => {
			expect([...parseDotenv(text)]).toEqual([...new Map(pairs)]);
		}),
	);
});

it("applies repeated file loads only to unset keys, with supervised and missing loads as no-ops", () => {
	const mode = fc.constantFrom("manual", "supervisor", "child", "missing", "observe");
	fc.assert(
		fc.property(fc.array(fc.tuple(file, mode), { minLength: 3, maxLength: 12 }), (steps) => {
			const dir = mkdtempSync(join(tmpdir(), "dotenv-property-"));
			try {
				const path = join(dir, ".env");
				const concrete: NodeJS.ProcessEnv = { BOUND_PROP_A: "" };
				const model = new Map<string, string>([["BOUND_PROP_A", ""]]);
				const check = () => expect(new Map(Object.entries(concrete))).toEqual(model);
				for (const [{ text, pairs }, mode] of steps) {
					if (mode === "observe") {
						check();
						continue;
					}
					if (mode === "missing") rmSync(path, { force: true });
					else writeFileSync(path, text);
					if (mode === "child") concrete.BOUND_SUPERVISED = "1";
					loadDotenvIfReadable(dir, [mode === "supervisor" ? "supervise" : "start"], concrete);
					delete concrete.BOUND_SUPERVISED;
					if (mode === "manual")
						for (const [key, value] of new Map(pairs)) {
							if (!model.has(key)) model.set(key, value);
						}
				}
				check();
			} finally {
				cleanupTmpDirSync(dir);
			}
		}),
		{ numRuns: 40 },
	);
});

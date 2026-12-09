import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import {
	parseEnvAssignment,
	parseServiceEnv,
	readServiceEnvFile,
	writeServiceEnvFile,
} from "../env-file";

const key = fc.constantFrom(
	"A",
	"B",
	"_",
	"__proto__",
	"constructor",
	"0",
	"1",
	"-1",
	"",
	"A#",
	"A\t",
);
const validKeys = new Set(["A", "B", "_", "__proto__", "constructor"]);
const value = fc
	.array(fc.constantFrom("x", " ", "\t", "=", "#", '"', "'", "\\n", "${A}", "雪"), { maxLength: 6 })
	.map((parts) => parts.join(""));

it("interprets raw LF/CRLF frames literally and reports the first invalid line", () => {
	const frame = fc.oneof(
		fc
			.tuple(key, value)
			.map(([k, v]) => ({ text: `${k}=${v}`, pair: [k, v] as const, invalid: !validKeys.has(k) })),
		fc.constantFrom("", " \t", "  # A=B", "no separator", "export A=1").map((text) => ({
			text,
			pair: undefined,
			invalid: text === "no separator" || text === "export A=1",
		})),
	);
	fc.assert(
		fc.property(
			fc.array(fc.tuple(frame, fc.constantFrom("\n", "\r\n")), { minLength: 3, maxLength: 12 }),
			fc.boolean(),
			(frames, terminated) => {
				const text = frames
					.map(([f, ending], i) => f.text + (i < frames.length - 1 || terminated ? ending : ""))
					.join("");
				const expected = new Map<string, string>();
				for (const [i, [f]] of frames.entries()) {
					if (f.invalid) {
						expect(parseServiceEnv(text)).toMatchObject({
							ok: false,
							error: expect.stringMatching(new RegExp(`^line ${i + 1}:`)),
						});
						return;
					}
					if (f.pair) expected.set(...f.pair);
				}
				const result = parseServiceEnv(text);
				expect(result.ok && [...result.value]).toEqual([...expected]);
			},
		),
	);
});

it("atomically replaces sorted snapshots without disturbing the last good write on error", () => {
	const op = fc.record({
		k: key,
		v: fc.oneof(value, fc.constantFrom("\n", "\r", "a\nb")),
		observe: fc.boolean(),
	});
	fc.assert(
		fc.property(fc.array(op, { minLength: 3, maxLength: 12 }), (ops) => {
			const dir = mkdtempSync(join(tmpdir(), "service-env-property-"));
			try {
				const path = join(dir, "service.env");
				let expected = new Map<string, string>();
				const check = () => {
					const entries = [...expected].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
					const loaded = readServiceEnvFile(path);
					expect(loaded.ok && [...loaded.value]).toEqual(entries);
					if (existsSync(path))
						expect(readFileSync(path, "utf8")).toBe(
							entries.map(([k, v]) => `${k}=${v}\n`).join(""),
						);
					expect(existsSync(`${path}.tmp`)).toBe(false);
				};
				for (const { k, v, observe } of ops) {
					const next = new Map(expected).set(k, v);
					if (validKeys.has(k) && !v.includes("\n") && !v.includes("\r")) {
						writeServiceEnvFile(path, next);
						expected = next;
					} else {
						expect(() => writeServiceEnvFile(path, next)).toThrow();
					}
					if (observe) check();
				}
				check();
			} finally {
				cleanupTmpDirSync(dir);
			}
		}),
		{ numRuns: 40 },
	);
});

it("copies bare keys only when present in the supplied environment", () => {
	fc.assert(
		fc.property(key, fc.option(value, { nil: undefined }), (k, v) => {
			const env = v === undefined ? {} : { [k]: v };
			const result = parseEnvAssignment(k, env);
			if (!validKeys.has(k) || v === undefined) expect(result.ok).toBe(false);
			else expect(result).toEqual({ ok: true, value: [k, v] });
		}),
	);
});

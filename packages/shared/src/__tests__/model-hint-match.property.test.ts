import { expect, test } from "bun:test";
import fc from "fast-check";
import {
	hintMatchesAnyLogicalModel,
	hintMatchesLogicalModel,
	isValidModelRoleName,
	resolveModelRoleTarget,
} from "../model-hint-match";

const name = fc.constantFrom(
	"0",
	"1",
	"-1",
	"",
	"__proto__",
	"constructor",
	"a@b",
	"x:y",
	"x.1",
	"X-1",
	"heavy",
);
const key = (value: string) => value.toLowerCase().replaceAll(".", "-");

test("logical matching is existential over the current inventory, independent of order", () => {
	fc.assert(
		fc.property(name, fc.array(name, { minLength: 1, maxLength: 10 }), (hint, inventory) => {
			const normalize = (provider: string, value: string) => {
				expect(provider).toBe("openai-compatible");
				return { key: key(value) };
			};
			const expected = new Set(inventory.map(key)).has(key(hint));
			for (const entry of inventory)
				expect(hintMatchesLogicalModel(hint, entry, normalize)).toBe(key(hint) === key(entry));
			expect(hintMatchesAnyLogicalModel(hint, new Set(inventory), normalize)).toBe(expected);
			expect(hintMatchesAnyLogicalModel(hint, [...inventory].reverse(), normalize)).toBe(expected);
			expect(hintMatchesAnyLogicalModel(hint, [], normalize)).toBe(false);
			// The pair matcher promises literal equality before consulting normalization.
			expect(
				hintMatchesLogicalModel(hint, hint, () => {
					throw new Error("unexpected normalization");
				}),
			).toBe(true);
		}),
		{ numRuns: 100 },
	);
});

test("role lookup reads exact own config entries without recursive alias expansion", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(name, name), { minLength: 3, maxLength: 12 }),
			name,
			(entries, hint) => {
				for (const [alias, target] of entries) {
					const valid = alias !== "" && alias.split("@").length === 1;
					expect(isValidModelRoleName(alias)).toBe(valid);
					if (!valid) continue;
					const model = new Map(entries);
					const roles = Object.fromEntries(entries);
					const inherited = Object.create({ [alias]: target });
					expect(resolveModelRoleTarget(roles, alias)).toBe(model.get(alias) || null);
					expect(resolveModelRoleTarget(inherited, alias)).toBeNull();
					if (isValidModelRoleName(hint))
						expect(resolveModelRoleTarget(roles, hint)).toBe(model.get(hint) || null);
				}
			},
		),
		{ numRuns: 100 },
	);
});

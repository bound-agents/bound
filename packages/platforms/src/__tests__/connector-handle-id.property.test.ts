import { expect, it } from "bun:test";
import fc from "fast-check";
import { connectorHandleId } from "../connector-handle-id.js";

const key = fc.constantFrom("0", "1", "-1", "", "__proto__", ":", "|", '"', "\\", "\u0000");
const args = fc.array(fc.tuple(key, fc.jsonValue()), { maxLength: 5 }).map(Object.fromEntries);
const identity = fc.tuple(key, key, args);

// JSON objects are unordered, arrays are ordered. Use tagged arrays to normalize
// independently of the implementation's object serialization and UUID hashing.
function jsonShape(value: unknown): unknown {
	if (Array.isArray(value)) return ["array", value.map(jsonShape)];
	if (value !== null && typeof value === "object") {
		return [
			"object",
			Object.keys(value)
				.sort()
				.map((k) => [k, jsonShape((value as Record<string, unknown>)[k])]),
		];
	}
	return value;
}

it("maps distinct JSON identities to distinct handles, independent of object key order", () => {
	fc.assert(
		fc.property(fc.array(identity, { minLength: 3, maxLength: 12 }), (identities) => {
			const handles = new Map<string, string>();
			for (const [server, event, eventArgs] of identities) {
				const id = connectorHandleId(server, event, eventArgs);
				const shape = JSON.stringify(jsonShape([server, event, eventArgs]));
				expect(handles.get(id) ?? shape).toBe(shape);
				handles.set(id, shape);
				expect(
					connectorHandleId(server, event, Object.fromEntries(Object.entries(eventArgs).reverse())),
				).toBe(id);
			}
		}),
		{ numRuns: 100 },
	);
});

it("distinguishes delimiter shifts and explicit empty arrays from populated arguments", () => {
	fc.assert(
		fc.property(
			key,
			key,
			key,
			args,
			fc.array(key, { minLength: 1, maxLength: 5 }),
			(a, b, c, base, ids) => {
				expect(connectorHandleId(`${a}:${b}`, c, base)).not.toBe(
					connectorHandleId(a, `${b}:${c}`, base),
				);
				expect(connectorHandleId(a, b, { ...base, ids })).not.toBe(
					connectorHandleId(a, b, { ...base, ids: [] }),
				);
			},
		),
		{ numRuns: 100 },
	);
});

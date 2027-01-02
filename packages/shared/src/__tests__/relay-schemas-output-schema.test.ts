/**
 * The inference request's optional `output_schema` (R-ET12, §4.3).
 */
import { describe, expect, it } from "bun:test";
import { inferenceRequestPayloadSchema } from "../relay-schemas";

const base = { model: "m", segments: [], nowMs: 0 };

describe("inferenceRequestPayloadSchema output_schema", () => {
	it("keeps an object schema verbatim", () => {
		const schema = { type: "object", properties: { label: { type: "string" } } };
		const parsed = inferenceRequestPayloadSchema.parse({ ...base, output_schema: schema });
		expect(parsed.output_schema).toEqual(schema);
	});

	it("is optional, so an older peer's request stays valid", () => {
		const parsed = inferenceRequestPayloadSchema.parse(base);
		expect(parsed.output_schema).toBeUndefined();
	});

	it("rejects a schema that is not an object", () => {
		for (const bad of ["{}", ["x"], 3, null]) {
			expect(inferenceRequestPayloadSchema.safeParse({ ...base, output_schema: bad }).success).toBe(
				false,
			);
		}
	});
});

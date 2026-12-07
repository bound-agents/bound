import { describe, expect, it } from "bun:test";
import { flattenSql, summarizeToolArgs } from "../transcript";

describe("query tool SQL display (#463)", () => {
	it("flattens multi-line SQL onto one line", () => {
		expect(flattenSql("SELECT id\n  FROM tasks\n\tWHERE x = 1 ")).toBe(
			"SELECT id FROM tasks WHERE x = 1",
		);
	});

	it("summarizes a query call as its SQL instead of sql=…", () => {
		expect(summarizeToolArgs("query", { sql: "SELECT 1\nFROM t" })).toBe("SELECT 1 FROM t");
	});

	it("keeps key=value summaries for non-query tools", () => {
		expect(summarizeToolArgs("memory", { sql: "SELECT 1" })).toBe("sql=SELECT 1");
	});
});

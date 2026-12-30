import { describe, expect, it } from "bun:test";
import { serviceCompilerArgs } from "./build-service-helper.ts";

describe("build-service-helper", () => {
	it("compiles warning-clean as UTF-8 against advapi32", () => {
		const args = serviceCompilerArgs("src.cpp", "out.exe");
		expect(args).toContain("/utf-8");
		expect(args).toContain("/W4");
		expect(args).toContain("/WX");
		expect(args).toContain("advapi32.lib");
		expect(args).toContain("/Fe:out.exe");
	});
});

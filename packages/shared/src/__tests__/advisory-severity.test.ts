import { describe, expect, it } from "bun:test";
import { advisorySeverity } from "../advisory-severity";
import * as browser from "../browser";
import * as root from "../index";

describe("advisorySeverity", () => {
	it("maps friction to yellow", () => {
		expect(advisorySeverity("friction")).toBe("yellow");
	});

	it("maps every operator-facing type to red", () => {
		for (const type of [
			"route_auth_expired",
			"route_driver_bug",
			"model_reference_dangling",
			"cost",
			"memory",
			"general",
			"frequency",
			"model",
		]) {
			expect(advisorySeverity(type)).toBe("red");
		}
	});

	it("defaults unknown types to red", () => {
		expect(advisorySeverity("something-new")).toBe("red");
		expect(advisorySeverity("")).toBe("red");
	});

	it("is exported from both the server and browser roots", () => {
		expect(root.advisorySeverity).toBe(advisorySeverity);
		expect(browser.advisorySeverity).toBe(advisorySeverity);
	});
});

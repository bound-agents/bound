import { describe, expect, it } from "bun:test";
import { isUnderRoute, lineRoute, parseLineRoute, routeSection } from "../lib/route-utils";

describe("lineRoute", () => {
	it("returns the correct route for a thread id", () => {
		expect(lineRoute("abc123")).toBe("/line/abc123");
		expect(lineRoute("uuid-with-dashes-1234")).toBe("/line/uuid-with-dashes-1234");
	});

	it("is the inverse of parseLineRoute", () => {
		const id = "test-thread-id";
		expect(parseLineRoute(lineRoute(id)).threadId).toBe(id);
	});
});

describe("parseLineRoute", () => {
	it("extracts threadId from route without from param", () => {
		expect(parseLineRoute("/line/abc123")).toEqual({ threadId: "abc123", from: undefined });
	});

	it("extracts threadId and from param when present", () => {
		expect(parseLineRoute("/line/abc123?from=/timetable")).toEqual({
			threadId: "abc123",
			from: "/timetable",
		});
	});

	it("handles empty from param gracefully", () => {
		const result = parseLineRoute("/line/abc123?from=");
		expect(result.threadId).toBe("abc123");
		expect(result.from).toBeUndefined();
	});
});

describe("routeSection", () => {
	const SECTIONS = ["persona", "skills", "files"] as const;

	it("returns the default section for the bare base route", () => {
		expect(routeSection("/depot", "/depot", SECTIONS)).toBe("persona");
	});

	it("returns the matching sub-section", () => {
		expect(routeSection("/depot/files", "/depot", SECTIONS)).toBe("files");
		expect(routeSection("/depot/skills?x=1", "/depot", SECTIONS)).toBe("skills");
	});

	it("falls back to the default for an unknown segment", () => {
		expect(routeSection("/depot/nope", "/depot", SECTIONS)).toBe("persona");
	});
});

describe("isUnderRoute", () => {
	it("matches the base and nested paths but not sibling prefixes", () => {
		expect(isUnderRoute("/network", "/network")).toBe(true);
		expect(isUnderRoute("/network/models", "/network")).toBe(true);
		expect(isUnderRoute("/network?x=1", "/network")).toBe(true);
		expect(isUnderRoute("/networking", "/network")).toBe(false);
	});
});

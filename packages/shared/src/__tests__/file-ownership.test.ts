import { describe, expect, it } from "bun:test";
import { canUserReadFile, workspaceLocation } from "../file-ownership";

describe("workspaceLocation (#865)", () => {
	it.each([
		["/home/user/notes.md", "/home/user/notes.md"],
		["/home/user/uploads/a.txt", "/home/user/uploads/a.txt"],
		["shown-media/id/a.png", "/shown-media/id/a.png"],
		["mcp-resource/id", "/mcp-resource/id"],
		["mcp-resource/id#https://h/a.png", "/mcp-resource/id#https:/h/a.png"],
		["mcp-resource/id#https://h/", "/mcp-resource/id#https:/h"],
		// Dot segments that stay inside the row's own entry are harmless.
		["mcp-resource/id#https://h/a?q=/../b", "/mcp-resource/id#https:/h/b"],
	])("%s is loaded at %s", (stored, location) => {
		expect(workspaceLocation(stored)).toBe(location);
	});

	it.each([
		"mcp-resource/id#https://h/?q=/../../../../home/user/uploads/a.txt",
		"mcp-resource/id#https://h/?q=/../../../../home/user/.refusal-captures/host/a.body",
		"mcp-resource/id#https://h/?q=/../../../../home/user/notes.md",
		"mcp-resource/id#https://h/?q=/../../../other",
		"mcp-resource/id#https://h/?q=/../../..",
		"mcp-resource/../shown-media/id/a.png",
		"connector-attachment/id/../../home/user/uploads/a.txt",
		"/home/user/uploads/../notes.md",
		"/home/user/uploads/x/../a.txt",
		"/home/user/x/../uploads/a.txt",
		"home/user/uploads/a.txt",
	])("%s has no location", (stored) => {
		expect(workspaceLocation(stored)).toBeNull();
	});
});

describe("canUserReadFile (#865)", () => {
	it("treats a media file saved under its workspace path as user-owned", () => {
		const file = { path: "/shown-media/id/a.png", created_by: null };
		expect(canUserReadFile(file, new Set(["bob"]))).toBe(false);
	});
});

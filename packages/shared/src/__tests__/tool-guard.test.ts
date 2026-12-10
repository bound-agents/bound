import { describe, expect, it } from "bun:test";
import {
	formatToolGuard,
	parseToolGuard,
	splitToolGuardNotes,
	TOOL_GUARD_PREFIX,
	toolGuardLabel,
} from "../tool-guard";

describe("tool-guard format (#581)", () => {
	it("renders a header line plus detail lines", () => {
		const text = formatToolGuard({
			guard: "db-guard",
			action: "blocked",
			summary: "refused.",
			detail: ["why", "what instead"],
		});
		expect(text).toBe("[guard:db-guard] blocked: refused.\nwhy\nwhat instead");
		expect(text.startsWith(TOOL_GUARD_PREFIX)).toBe(true);
	});

	it("renders advisories as a single line", () => {
		const text = formatToolGuard({
			guard: "shell-file-substitute",
			action: "advisory",
			summary: "prefer x",
		});
		expect(text).toBe("[guard:shell-file-substitute] advisory: prefer x");
		expect(text).not.toContain("\n");
	});

	it("round-trips through parseToolGuard", () => {
		const verdict = {
			guard: "shell-complexity",
			action: "blocked" as const,
			summary: "too complex: 5 simple commands (limit 3).",
			detail: ["split it", "use the tools"],
		};
		expect(parseToolGuard(formatToolGuard(verdict))).toEqual(verdict);
		expect(parseToolGuard(`\n${formatToolGuard({ ...verdict, detail: [] })}\n`)).toEqual({
			guard: verdict.guard,
			action: verdict.action,
			summary: verdict.summary,
		});
	});

	it("rejects bodies that are not guard verdicts", () => {
		expect(parseToolGuard("Error: boom")).toBeNull();
		expect(parseToolGuard("[guard:db-guard] maybe: x")).toBeNull();
		expect(parseToolGuard("Exit code: 0\nstdout:\n[guard:db-guard] blocked: x")).toBeNull();
		expect(parseToolGuard("[guard:Bad_Id] blocked: x")).toBeNull();
	});
	expect(parseToolGuard("[guard:Bad_Id] blocked: x")).toBeNull();
	// An advisory header followed by a normal result is a note, not a verdict body.
	expect(
		parseToolGuard("[guard:shell-file-substitute] advisory: x\nExit code: 0\nstdout:\n"),
	).toBeNull();
	it("splits guard header lines out of mixed notes", () => {
		const { guards, rest } = splitToolGuardNotes(
			"[sandbox] ran unsandboxed\n[guard:shell-file-substitute] advisory: prefer read\n",
		);
		expect(guards).toEqual([
			{ guard: "shell-file-substitute", action: "advisory", summary: "prefer read" },
		]);
		expect(rest).toBe("[sandbox] ran unsandboxed");
	});

	it("labels verdicts uniformly", () => {
		expect(toolGuardLabel({ guard: "db-guard", action: "blocked" })).toBe("db-guard · blocked");
	});
});

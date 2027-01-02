import { describe, expect, it, vi } from "bun:test";
import { render } from "ink-testing-library";
import React from "react";
import type { McpServerConfig } from "../../../config";
import type { McpServerManager } from "../../../mcp/manager";
import { McpView, serverExpandedLines, validateNewServer } from "../McpView";

const tick = () => new Promise((resolve) => setTimeout(resolve, 60));

function makeManager(states: Map<string, unknown> = new Map()): McpServerManager {
	return {
		getServerStates: vi.fn().mockReturnValue(states),
	} as unknown as McpServerManager;
}

const github: McpServerConfig = {
	name: "github",
	transport: "stdio",
	command: "gh-mcp",
	args: ["--stdio"],
	enabled: true,
};
const slack: McpServerConfig = {
	name: "slack",
	transport: "http",
	url: "https://slack.example/mcp",
	enabled: false,
};

function mount(
	configs: McpServerConfig[],
	onConfigChange: (c: McpServerConfig[]) => void | Promise<void> = vi.fn(),
	states: Map<string, unknown> = new Map(),
) {
	return render(
		React.createElement(McpView, {
			mcpManager: makeManager(states),
			mcpConfigs: configs,
			onConfigChange,
			onCancel: vi.fn(),
		}),
	);
}

async function type(stdin: { write(s: string): void }, text: string) {
	for (const ch of text) {
		stdin.write(ch);
		await tick();
	}
}

describe("McpView actions (#1117)", () => {
	it("Space toggles the highlighted server's enabled flag", async () => {
		const onConfigChange = vi.fn();
		const { stdin } = mount([github, slack], onConfigChange);
		await tick();
		stdin.write(" ");
		await tick();
		expect(onConfigChange).toHaveBeenCalledTimes(1);
		expect(onConfigChange.mock.calls[0][0]).toEqual([{ ...github, enabled: false }, slack]);
	});

	it("Space acts on the row moved to with the arrow keys", async () => {
		const onConfigChange = vi.fn();
		const { stdin } = mount([github, slack], onConfigChange);
		await tick();
		stdin.write("\x1b[B"); // down
		await tick();
		stdin.write(" ");
		await tick();
		expect(onConfigChange.mock.calls[0][0]).toEqual([github, { ...slack, enabled: true }]);
	});

	it("d asks for confirmation; y removes, n keeps", async () => {
		const onConfigChange = vi.fn();
		const { stdin, lastFrame } = mount([github, slack], onConfigChange);
		await tick();
		stdin.write("d");
		await tick();
		expect(lastFrame() ?? "").toContain("Remove 'github' from mcp.json? (y/n)");
		stdin.write("n");
		await tick();
		expect(onConfigChange).not.toHaveBeenCalled();
		expect(lastFrame() ?? "").not.toContain("Remove 'github'");
		stdin.write("d");
		await tick();
		stdin.write("y");
		await tick();
		expect(onConfigChange.mock.calls[0][0]).toEqual([slack]);
	});

	it("Enter expands the server's endpoint and tool list without changing config", async () => {
		const onConfigChange = vi.fn();
		const states = new Map([
			[
				"github",
				{
					status: "running",
					tools: [{ name: "search_issues" }, { name: "create_pr" }],
					resources: [],
					resourceTemplates: [],
					prompts: [],
				},
			],
		]);
		const { stdin, lastFrame } = mount([github], onConfigChange, states);
		await tick();
		expect(lastFrame() ?? "").not.toContain("search_issues");
		stdin.write("\r");
		await tick();
		const out = lastFrame() ?? "";
		expect(out).toContain("command: gh-mcp --stdio");
		expect(out).toContain("tools: search_issues, create_pr");
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").not.toContain("search_issues");
		expect(onConfigChange).not.toHaveBeenCalled();
	});

	it("a adds a remote http server from an inline name + URL prompt", async () => {
		const onConfigChange = vi.fn();
		const { stdin, lastFrame } = mount([github], onConfigChange);
		await tick();
		stdin.write("a");
		await tick();
		expect(lastFrame() ?? "").toContain("New http server name:");
		await type(stdin, "docs");
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("URL for 'docs':");
		await type(stdin, "https://docs.example/mcp");
		stdin.write("\r");
		await tick();
		expect(onConfigChange.mock.calls[0][0]).toEqual([
			github,
			{ transport: "http", name: "docs", url: "https://docs.example/mcp", enabled: true },
		]);
	});

	it("a works from the empty list, and Esc cancels the prompt", async () => {
		const onConfigChange = vi.fn();
		const { stdin, lastFrame } = mount([], onConfigChange);
		await tick();
		expect(lastFrame() ?? "").toContain("add");
		expect(lastFrame() ?? "").not.toContain("enable/disable");
		stdin.write("a");
		await tick();
		expect(lastFrame() ?? "").toContain("New http server name:");
		stdin.write("\x1b");
		await tick();
		expect(lastFrame() ?? "").not.toContain("New http server name:");
		expect(onConfigChange).not.toHaveBeenCalled();
	});

	it("rejects a duplicate name and a non-http URL with an inline error", async () => {
		const onConfigChange = vi.fn();
		const { stdin, lastFrame } = mount([github], onConfigChange);
		await tick();
		stdin.write("a");
		await tick();
		await type(stdin, "github");
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("Error: Server 'github' already exists");
		for (let i = 0; i < 6; i++) {
			stdin.write("\x7f");
			await tick();
		}
		await type(stdin, "x");
		stdin.write("\r");
		await tick();
		await type(stdin, "ftp://x");
		stdin.write("\r");
		await tick();
		expect(lastFrame() ?? "").toContain("Error: URL must start with http:// or https://");
		expect(onConfigChange).not.toHaveBeenCalled();
	});

	it("shows an error when applying a change fails", async () => {
		const onConfigChange = vi.fn().mockRejectedValue(new Error("Could not start github"));
		const { stdin, lastFrame } = mount([github], onConfigChange);
		await tick();
		stdin.write(" ");
		await tick();
		await tick();
		expect(lastFrame() ?? "").toContain("Error: Could not start github");
	});

	it("advertises only keys it handles", async () => {
		const { lastFrame } = mount([github]);
		await tick();
		const out = lastFrame() ?? "";
		for (const label of ["enable/disable", "details", "remove", "add", "back"]) {
			expect(out).toContain(label);
		}
	});
});

describe("McpView helpers", () => {
	it("serverExpandedLines describes http endpoints and stopped servers", () => {
		expect(serverExpandedLines(slack, { status: "disabled" })).toEqual([
			"url: https://slack.example/mcp",
			"tools: available once the server is running",
		]);
		expect(serverExpandedLines(github, { status: "running", tools: [] })).toEqual([
			"command: gh-mcp --stdio",
			"tools: none",
		]);
		const many = Array.from({ length: 25 }, (_, i) => ({ name: `t${i}` }));
		expect(serverExpandedLines(github, { status: "running", tools: many as never })[1]).toEndWith(
			", +5 more",
		);
	});

	it("validateNewServer checks name and URL", () => {
		expect(validateNewServer("", "https://x", [])).toBe("Name is required");
		expect(validateNewServer("a", "not a url", [])).toBe("Invalid URL: not a url");
		expect(validateNewServer("a", "", [])).toBe("Invalid URL: (empty)");
		expect(validateNewServer("a", "https://x/mcp", [])).toBeNull();
	});
});

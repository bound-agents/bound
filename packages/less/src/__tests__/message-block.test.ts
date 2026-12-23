import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatWithHashes } from "@bound/shared";
import { render } from "ink-testing-library";
import React from "react";
import { MessageBlock } from "../tui/components/MessageBlock";
import { parseMessageContent } from "../tui/util/message-text";
import { textContentLines, withoutBoundlessProvenance } from "../tui/util/transcript";

/** Let React effects flush */
const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

import { renderMessageBlock, messageFixture as sharedMessageFixture } from "./tui-message-fixtures";

const messageFixture = (overrides: Parameters<typeof sharedMessageFixture>[0]) =>
	sharedMessageFixture({ thread_id: "t-1", created_at: new Date().toISOString(), ...overrides });

describe("MessageBlock content normalization", () => {
	it("parses block transport, removes provenance only when content remains, and trims result lines", () => {
		const blocks = parseMessageContent(
			JSON.stringify([
				{ type: "text", text: "[boundless] host=test" },
				{ type: "text", text: "\u001b[32m\nanswer\n\u001b[0m" },
			]),
		);
		expect(textContentLines(withoutBoundlessProvenance(blocks))).toEqual(["answer"]);
		expect(
			withoutBoundlessProvenance(
				parseMessageContent('[{"type":"text","text":"[boundless] only"}]'),
			),
		).toEqual([{ type: "text", text: "[boundless] only" }]);
	});
});

describe("MessageBlock", () => {
	it("renders cache read/write usage on assistant cards and omits empty usage", () => {
		const baseMessage = messageFixture({
			id: "assistant-cache",
			role: "assistant" as const,
			content: "Done.",
			model_id: "test-model",
			tool_name: null,
			exit_code: null,
			metadata: JSON.stringify({ cache_usage: { read: 12_300, write: 400 } }),
		});
		const withCache =
			render(
				React.createElement(MessageBlock, {
					message: baseMessage,
					terminalColumns: 120,
				}),
			).lastFrame() ?? "";
		const withoutCache =
			render(
				React.createElement(MessageBlock, {
					message: { ...baseMessage, id: "assistant-no-cache", metadata: null },
					terminalColumns: 120,
				}),
			).lastFrame() ?? "";

		expect(withCache).toContain("cache 12.3k r / 0.4k w");
		expect(withoutCache).not.toContain("cache");
	});
	it("renders aux tool results as clipped markdown with closed fences", () => {
		const sourceLines = [
			"# Aux report",
			"",
			"- first",
			"- second",
			"",
			"```ts",
			...Array.from({ length: 40 }, (_, i) => `const value${i} = ${i};`),
		];
		const message = messageFixture({
			id: "aux-result",
			role: "tool_result" as const,
			content: sourceLines.join("\n"),
			tool_name: "aux-1",
		});
		const frame =
			renderMessageBlock(message, { toolName: "aux", terminalColumns: 120 }).lastFrame() ?? "";
		expect(frame).toContain("Aux report");
		expect(frame).toContain("• first");
		expect(frame).toContain("… 14 more lines");
		expect(frame).not.toContain("```ts");
		expect(frame).not.toContain("```\n");
	});

	it("keeps non-aux tool result rendering unchanged", () => {
		const message = messageFixture({
			id: "bash-result",
			role: "tool_result" as const,
			content: "# literal heading\n- literal bullet",
			tool_name: "bash-1",
		});
		const frame =
			renderMessageBlock(message, {
				toolName: "boundless_bash",
				terminalColumns: 120,
			}).lastFrame() ?? "";
		expect(frame).toContain("- literal bullet");
		expect(frame).not.toContain("• literal bullet");
	});
	it("keeps syntax colors on edit content while coloring the diff gutter", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-edit-highlight-"));
		const filePath = join(dir, "sample.ts");
		const before = "const oldValue = 1;";
		writeFileSync(filePath, before);
		const anchor = formatWithHashes(before).split("|")[0];
		const edits = [{ start: anchor, end: anchor, content: "const newValue = 2;" }];
		const message = messageFixture({
			id: "call-highlight",
			role: "tool_call" as const,
			content: JSON.stringify([
				{
					type: "tool_use",
					id: "edit-highlight",
					name: "boundless_edit",
					input: { file_path: filePath, edits },
				},
			]),
		});
		try {
			const frame = renderMessageBlock(message, { terminalColumns: 120 }).lastFrame() ?? "";
			expect(frame).toContain("+ const newValue = 2;");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("measures hashline edit stats from the real diff and renders removed text", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-edit-diff-"));
		const filePath = join(dir, "sample.ts");
		const before = ["const keep = 1;", "const same = 2;", "const old = 3;", "const tail = 4;"].join(
			"\n",
		);
		writeFileSync(filePath, before);
		const lines = formatWithHashes(before).split("\n");
		const edits = [
			{
				start: lines[0].split("|")[0],
				end: lines[2].split("|")[0],
				content: ["const keep = 1;", "const same = 2;", "const fresh = 3;"].join("\n"),
			},
		];
		const call = messageFixture({
			id: "call-edit",
			role: "tool_call" as const,
			content: JSON.stringify([
				{
					type: "tool_use",
					id: "edit-1",
					name: "boundless_edit",
					input: { file_path: filePath, edits },
				},
			]),
		});
		const result = messageFixture({
			...call,
			id: "result-edit",
			role: "tool_result" as const,
			content: "Edited",
			tool_name: "edit-1",
		});
		try {
			const callFrame =
				render(
					React.createElement(MessageBlock, { message: call, terminalColumns: 120 }),
				).lastFrame() ?? "";
			expect(callFrame).toContain("const old = 3;");
			const resultFrame =
				render(
					React.createElement(MessageBlock, {
						message: result,
						toolName: "boundless_edit",
						toolInput: { file_path: filePath, edits },
						filePath,
						terminalColumns: 120,
					}),
				).lastFrame() ?? "";
			expect(resultFrame).toContain("+1");
			expect(resultFrame).toContain("−1");
			expect(resultFrame).not.toContain("+3");
			expect(resultFrame).not.toContain("−3");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("renders a one-line edit in a 12,000-line file within the preview budget", () => {
		const dir = mkdtempSync(join(tmpdir(), "bound-large-edit-diff-"));
		const filePath = join(dir, "sample.txt");
		const before = Array.from({ length: 12_000 }, (_, i) => `original line ${i + 1}`).join("\n");
		const anchor = formatWithHashes(before).split("\n")[5999].split("|")[0];
		const edits = [{ start: anchor, end: anchor, content: "replacement line 6000" }];
		const message = messageFixture({
			id: "large-edit-call",
			role: "tool_call",
			content: JSON.stringify([
				{
					type: "tool_use",
					id: "large-edit",
					name: "boundless_edit",
					input: { file_path: filePath, edits },
				},
			]),
		});
		try {
			writeFileSync(filePath, before);
			const start = performance.now();
			const frame = renderMessageBlock(message, { terminalColumns: 120 }).lastFrame() ?? "";
			// Allow headroom for Ink and a busy runner, not a 144M-cell LCS table.
			expect(performance.now() - start).toBeLessThan(500);
			expect(frame).toContain("− original line 6000");
			expect(frame).toContain("+ replacement line 6000");
			expect(frame).not.toContain("original line 5999");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("marks unreadable hashline removal counts as estimates", () => {
		const edits = [{ start: "4:aaaa", end: "6:bbbb", content: "replacement" }];
		const message = messageFixture({
			id: "result-remote-edit",
			role: "tool_result" as const,
			content: "Edited",
			tool_name: "edit-1",
		});
		const frame =
			render(
				React.createElement(MessageBlock, {
					message,
					toolName: "bms_edit",
					toolInput: { path: "/missing.ts", edits },
					terminalColumns: 120,
				}),
			).lastFrame() ?? "";
		expect(frame).toContain("−~3");
	});

	describe("tool_call rendering", () => {
		it("formats tool_use blocks with tool names, not raw JSON", async () => {
			const content = JSON.stringify([
				{
					type: "tool_use",
					id: "tooluse_aaa111",
					name: "boundless_write",
					input: { file_path: "/tmp/test.txt", content: "hello" },
				},
			]);

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "tool_call",
						content,
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should show tool names with boundless_ prefix stripped
			expect(frame).toContain("write");
			expect(frame).not.toContain("boundless_");
			// Should NOT dump raw JSON
			expect(frame).not.toContain('"type":"tool_use"');
			expect(frame).not.toContain("tool_use");
		});

		it("suppresses parallel multi-tool_use call rows — requests render on their results", async () => {
			// The call row renders before any result exists, so pairing
			// request with result means re-rendering the ⏵ row on
			// each result (MessageBlock's showRequest prop). The call itself
			// commits nothing.
			const content = JSON.stringify([
				{
					type: "tool_use",
					id: "tooluse_aaa111",
					name: "boundless_bash",
					input: { command: "echo one" },
				},
				{
					type: "tool_use",
					id: "tooluse_bbb222",
					name: "boundless_bash",
					input: { command: "echo two" },
				},
			]);

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "tool_call",
						content,
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			expect((lastFrame() ?? "").trim()).toBe("");
		});

		it("suppresses a lone yard call row — the execution card carries the program", async () => {
			// The Yard execution card replaces BOTH the request and result rows:
			// it renders the program (highlighted), input, graph, and result
			// itself, so a separate request card above it showed the same
			// payload twice (thread 2b372dca).
			const content = JSON.stringify([
				{
					type: "tool_use",
					id: "tooluse_yard1",
					name: "yard",
					input: { program: "function* main() { return 1; }", budget: { timeout_seconds: 60 } },
				},
			]);

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-yard",
						role: "tool_call",
						content,
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			expect((lastFrame() ?? "").trim()).toBe("");
		});

		it("badges bms_ tools and leaves daemon built-ins unbadged (#627)", async () => {
			// Single-use calls: multi-use (parallel) calls are suppressed — their
			// ⏵ rows render on the results — so formatting is pinned per-use here.
			const renderCall = (id: string, name: string, input: Record<string, unknown>) =>
				render(
					React.createElement(MessageBlock, {
						message: messageFixture({
							id: "msg-1",
							role: "tool_call",
							content: JSON.stringify([{ type: "tool_use", id, name, input }]),
						}),
						terminalColumns: 120,
					}),
				);

			const read = renderCall("tooluse_ccc333", "bms_write", { path: "/x.md", content: "hi" });
			const memorize = renderCall("tooluse_ddd444", "memorize", { key: "test", value: "hello" });
			await tick();

			expect(read.lastFrame()).toContain("[bms] write");
			expect(memorize.lastFrame()).toContain("memorize");
			expect(memorize.lastFrame()).not.toContain("[remote]");
			expect(memorize.lastFrame()).not.toContain("[bms]");
		});

		// A lone shell call row is suppressed (#534): its name, [remote] tag, and
		// command ride the result's first line, so these render the result.
		const renderShellResult = (name: string, command: string, body = "hi") =>
			render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-r",
						role: "tool_result",
						tool_name: "tu-1",
						content: `Exit code: 0\nstdout:\n${body}\nstderr:\n`,
						exit_code: 0,
					}),
					toolName: name,
					toolInput: { command },
					terminalColumns: 120,
				}),
			);

		it("suppresses a lone shell tool_call row (#534)", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "tool_call",
						content: JSON.stringify([
							{
								type: "tool_use",
								id: "tooluse_eee555",
								name: "boundless_bash",
								input: { command: "echo hi" },
							},
						]),
					}),
					terminalColumns: 120,
				}),
			);
			await tick();
			expect((lastFrame() ?? "").trim()).toBe("");
		});

		it("does not badge boundless_ tools", async () => {
			const { lastFrame } = renderShellResult("boundless_bash", "echo hi");
			await tick();
			const frame = lastFrame();
			expect(frame).toContain("bash");
			expect(frame).not.toContain("boundless_");
			expect(frame).not.toContain("[bms]");
		});

		it("strips the bms_ prefix but keeps the [bms] badge for VFS tools", async () => {
			const { lastFrame } = renderShellResult("bms_bash", "echo hi");
			await tick();
			const frame = lastFrame();
			// Main Station (VFS) tool: prefix stripped for display, but badged
			// [bms] because it executes server-side, not in the local cwd.
			expect(frame).toContain("[bms] bash");
			expect(frame).not.toContain("bms_");
		});

		it("shows the shell command in a readable format", async () => {
			const { lastFrame } = renderShellResult("boundless_bash", "echo hello", "hello");
			await tick();
			const frame = lastFrame();
			expect(frame).not.toContain("boundless_");
			expect(frame).toContain("echo hello");
			expect(frame).not.toContain("command=");
		});

		it("renders non-bash shell commands (pwsh/cmd) as a bare command line", async () => {
			// resolveShell mints boundless_pwsh / boundless_cmd for PowerShell and
			// cmd.exe; the header must render the command line directly, not the
			// generic `command=...` key=value form.
			const pwsh = renderShellResult("boundless_pwsh", "Get-ChildItem -Recurse");
			const cmd = renderShellResult("boundless_cmd", "dir /s");
			await tick();
			expect(pwsh.lastFrame()).toContain("Get-ChildItem -Recurse");
			expect(cmd.lastFrame()).toContain("dir /s");
			expect(pwsh.lastFrame()).not.toContain("command=");
			expect(cmd.lastFrame()).not.toContain("command=");
		});
	});

	describe("alert rendering", () => {
		it("renders alert messages with a red stripe and header", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "alert",
						content: "Error: Bedrock request failed: Expected toolResult blocks",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should show the error message, not "[alert: ...]" fallback
			expect(frame).toContain("Bedrock request failed");
			// Striped like a normal turn (#139): "alert" header + stripe glyph.
			expect(frame).toContain("alert");
			expect(frame).toContain("│");
		});
	});

	describe("tool_result rendering", () => {
		it("does not render a collapsible header with tool name", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-no-header",
						role: "tool_result",
						content: "some output",
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should NOT render a collapsible header like "▾ bash" or "▸ bash"
			expect(frame).not.toContain("▾");
			expect(frame).not.toContain("▸");
			// Should render the output directly
			expect(frame).toContain("some output");
		});

		it("shows a success indicator for non-error results", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-success",
						role: "tool_result",
						content: "file written",
						tool_name: "boundless_write",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should show a success marker (checkmark)
			expect(frame).toContain("✓");
		});

		it("shows an error indicator for error results", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-err",
						role: "tool_result",
						content: "command not found",
						tool_name: "boundless_bash",
						exit_code: 1,
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should show an error marker (cross)
			expect(frame).toContain("✗");
		});

		it("shows a terminal-sized excerpt of tool_result string content", async () => {
			const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
			const content = lines.join("\n");

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-trunc-1",
						role: "tool_result",
						content,
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// The first line is the header. The remaining 49 body rows retain a
			// 16-row head and 16-row tail; 17 rows sit behind the elision marker.
			expect(frame).toContain("line 1");
			expect(frame).toContain("line 17");
			expect(frame).not.toContain("line 18");
			expect(frame).toContain("line 35");
			expect(frame).toContain("line 50");
			expect(frame).toContain("… 17 more lines");
		});

		it("shows ordinary bounded shell output without elision", async () => {
			// This mirrors commands such as `tail -25`: one header row and up to
			// 32 result rows must remain inspectable directly in the transcript.
			const content = Array.from({ length: 33 }, (_, i) => `line ${i + 1}`).join("\n");
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-preview-fit",
						role: "tool_result",
						content,
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			expect(frame).toContain("line 1");
			expect(frame).toContain("line 33");
			expect(frame).not.toContain("more lines");
		});

		it("truncates ContentBlock[] results using the same 16-row head/tail split", async () => {
			const lines = Array.from({ length: 50 }, (_, i) => `output ${i + 1}`);
			const content = JSON.stringify([{ type: "text", text: lines.join("\n") }]);

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-trunc-2",
						role: "tool_result",
						content,
						tool_name: "boundless_read",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			expect(frame).toContain("output 1");
			expect(frame).toContain("output 17");
			expect(frame).not.toContain("output 18");
			expect(frame).toContain("output 35");
			expect(frame).toContain("output 50");
			expect(frame).toContain("… 17 more lines");
		});

		it("strips leading/trailing blank lines before truncating", async () => {
			const lines = ["", "", ...Array.from({ length: 50 }, (_, i) => `content ${i + 1}`), "", ""];
			const content = lines.join("\n");

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-trunc-4",
						role: "tool_result",
						content,
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			expect(frame).toContain("content 1");
			expect(frame).toContain("content 17");
			expect(frame).not.toContain("content 18");
			expect(frame).toContain("content 35");
			expect(frame).toContain("content 50");
			expect(frame).toContain("… 17 more lines");
		});

		it("counts visual rows, not logical lines, when truncating long unbroken bodies", async () => {
			// Issues #74 + #75: a single long body line must be pre-wrapped before
			// the row budget is applied. At 120 columns, 4,000 chars make 36 visual
			// rows; the 32-row preview therefore defers four rows.
			const longBody = "x".repeat(4000);
			const content = `header line\n${longBody}`;

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-trunc-wrap",
						role: "tool_result",
						content,
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame() ?? "";
			expect(frame).toContain("header line");
			expect(frame).toContain("… 4 more lines");
			// At least one wrapped chunk must appear in the body (the row is the
			// "x" run, which by construction never appears in the header).
			expect(frame.match(/x{50,}/g)?.length ?? 0).toBeGreaterThan(0);
		});

		it("renders tool_result with ContentBlock array without crashing", async () => {
			const content = JSON.stringify([
				{ type: "text", text: "boundless bash online: 2026-04-19T20:31:58Z on host" },
			]);

			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "tool_result",
						content,
						tool_name: "boundless_bash",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Should render without Box-inside-Text crash; header strips prefix
			expect(frame).toContain("bash");
			expect(frame).not.toContain("boundless_bash");
			expect(frame).toContain("boundless bash online");
		});
	});

	describe("system message rendering", () => {
		it("renders system messages with a yellow stripe and header", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-1",
						role: "system",
						content: "[Client tool call expired]",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			expect(frame).toContain("Client tool call expired");
			// Striped like a normal turn (#139): "system" header + stripe glyph.
			expect(frame).toContain("system");
			expect(frame).toContain("│");
		});

		it("renders developer messages (system notifications) with a yellow stripe and header", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-dev",
						role: "developer",
						content: "New PR opened: #140",
					}),
					terminalColumns: 120,
				}),
			);
			await tick();

			const frame = lastFrame();
			// Per invariant #19, injected system context lands as role:"developer";
			// it should render with the system stripe + header, not the
			// "[developer: …]" raw fallback (#139).
			expect(frame).toContain("New PR opened: #140");
			expect(frame).toContain("system");
			expect(frame).toContain("│");
			expect(frame).not.toContain("[developer:");
		});
	});

	describe("notification rendering (#323)", () => {
		const PROACTIVE =
			"[notification from background task — agent-authored summary, unverified; verify against source thread before relying]";
		const renderDev = async (content: string, terminalColumns = 120) => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({ id: "msg-notify", role: "developer", content }),
					terminalColumns,
				}),
			);
			await tick();
			return lastFrame() ?? "";
		};

		it("strips the proactive disclaimer and shows a notification header", async () => {
			const frame = await renderDev(`${PROACTIVE} Build **finished** cleanly.`);
			expect(frame).toContain("◆ notification");
			expect(frame).toContain("background task");
			expect(frame).toContain("finished");
			expect(frame).not.toContain("**finished**");
			expect(frame).not.toContain("agent-authored summary");
			expect(frame).not.toContain("[notification");
			expect(frame).not.toMatch(/^│ system/m);
		});

		it("labels introspect requests with their source thread", async () => {
			const frame = await renderDev(
				"[introspect request from thread t-42 — agent-authored framing, unverified; verify against source thread before relying] Why did it stop?",
			);
			expect(frame).toContain("◆ introspect");
			expect(frame).toContain("from t-42");
			expect(frame).toContain("Why did it stop?");
			expect(frame).not.toContain("agent-authored framing");
		});

		it("renders task_complete and generic notifications without the tag", async () => {
			const task = await renderDev('[notification] Task "nightly" completed. Result: ok');
			expect(task).toContain("◆ notification");
			expect(task).toContain("task complete");
			expect(task).toContain('Task "nightly" completed. Result: ok');
			expect(task).not.toContain("[notification]");

			const generic = await renderDev('[notification] {"type":"other"}');
			expect(generic).toContain("◆ notification");
			expect(generic).toContain('{"type":"other"}');
			expect(generic).not.toContain("[notification]");
		});

		it("renders MCP authorization wakes, including legacy JSON rows, readably (#528)", async () => {
			const text =
				'Authorization for MCP server "gh" failed (challenge c1): invalid_grant.\nThe server remains unauthenticated — no grant was obtained.\nThe demand cannot be met as raised.';
			for (const content of [
				`[notification] ${text}`,
				`[notification] ${JSON.stringify({ event_type: "mcp_auth_resolution", text })}`,
			]) {
				const frame = await renderDev(content);
				expect(frame).toContain("◆ notification");
				expect(frame).toContain("MCP authorization failed");
				expect(frame).toContain("invalid_grant");
				expect(frame).toContain("no grant was obtained");
				expect(frame).not.toContain("event_type");
				expect(frame).not.toContain("demand cannot be met");
			}
		});

		it("keeps notification rows inside the stripe width", async () => {
			const frame = await renderDev(`${PROACTIVE} ${"word ".repeat(60)}`, 40);
			const lines = frame.split("\n").filter((l) => l.trim().length > 0);
			expect(lines.length).toBeGreaterThan(2);
			for (const line of lines) {
				expect(line.startsWith("│")).toBe(true);
				expect(line.length).toBeLessThanOrEqual(39);
			}
		});

		it("leaves non-notification developer rows on the system stripe", async () => {
			const frame = await renderDev("New PR opened: #140");
			expect(frame).toContain("system");
			expect(frame).toContain("New PR opened: #140");
			expect(frame).not.toContain("◆");
		});
	});

	describe("stripe width constraint", () => {
		// Regression: long unbroken content used to soft-wrap at the terminal
		// edge (column 0), placing wrapped fragments OUTSIDE the colored
		// stripe. With an explicit `width` on the StripeBox, Ink wraps
		// content INSIDE the stripe, so every rendered row begins with the
		// stripe glyph for `borderStyle="single"`: U+2502 BOX DRAWINGS LIGHT
		// VERTICAL ("│").
		it("wraps long content inside the stripe at narrow terminal widths", async () => {
			const longLine = "abcdefghij".repeat(20); // 200 chars, no whitespace breaks
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-wrap",
						role: "user",
						content: longLine,
					}),
					terminalColumns: 40,
				}),
			);
			await tick();

			const frame = lastFrame() ?? "";
			const lines = frame.split("\n").filter((l) => l.trim().length > 0);
			// Sanity: long content must produce more than one rendered row.
			expect(lines.length).toBeGreaterThan(1);
			// Every non-empty rendered row must begin with the stripe glyph,
			// i.e. the wrap stays inside the stripe rather than escaping to
			// column 0.
			for (const line of lines) {
				expect(line.startsWith("│")).toBe(true);
			}
			// And no rendered row exceeds the configured width budget
			// (stripeWidth = max(20, 40 - 1) = 39).
			for (const line of lines) {
				expect(line.length).toBeLessThanOrEqual(39);
			}
		});

		it("floors stripe width at 20 columns for absurdly narrow terminals", async () => {
			const longLine = "x".repeat(200);
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "msg-floor",
						role: "assistant",
						content: longLine,
					}),
					terminalColumns: 5,
				}),
			);
			await tick();

			const frame = lastFrame() ?? "";
			const lines = frame.split("\n").filter((l) => l.trim().length > 0);
			expect(lines.length).toBeGreaterThan(1);
			// Floor of 20 means rendered rows can be up to 20 cols wide
			// even though the terminal claims 5.
			for (const line of lines) {
				expect(line.startsWith("│")).toBe(true);
				expect(line.length).toBeLessThanOrEqual(20);
			}
		});
	});

	describe("optimistic pending user message (#88)", () => {
		it("renders the pending placeholder with a sending cue", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "__pending_user__",
						role: "user",
						content: "deploy the thing",
					}),
					terminalColumns: 80,
				}),
			);
			await tick();

			const frame = lastFrame() ?? "";
			expect(frame).toContain("you");
			expect(frame).toContain("sending");
			expect(frame).toContain("deploy the thing");
		});

		it("renders a committed user message without the sending cue", async () => {
			const { lastFrame } = render(
				React.createElement(MessageBlock, {
					message: messageFixture({
						id: "real-1",
						role: "user",
						content: "deploy the thing",
					}),
					terminalColumns: 80,
				}),
			);
			await tick();

			const frame = lastFrame() ?? "";
			expect(frame).toContain("you");
			expect(frame).not.toContain("sending");
			expect(frame).toContain("deploy the thing");
		});
	});
});

describe("JSON-shaped tool_result rendering", () => {
	it("summarizes a JSON object result in the header and pretty-prints the body", async () => {
		// MCP/remote tools usually return one JSON blob on a single line;
		// raw it soft-wraps across rows and becomes its own header label.
		const content = JSON.stringify({
			title: "Mixed-thread conversation state projection",
			state: "open",
			comments: 12,
			body: "Long body text",
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-json-1",
					role: "tool_result",
					content,
					tool_name: "tooluse_gh1",
				}),
				toolName: "github",
				terminalColumns: 120,
			}),
		);
		await tick();

		const frame = lastFrame() ?? "";
		expect(frame).toContain("JSON object · 4 keys");
		// The entire small object stays visible: JSON is pretty-printed first, then
		// consumes the same 32-row result budget as ordinary tool output.
		expect(frame).toContain('"title"');
		expect(frame).toContain('"state": "open"');
		expect(frame).toContain('"comments": 12');
		expect(frame).not.toContain("more lines");
	});

	it("leaves non-JSON results alone", async () => {
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-json-2",
					role: "tool_result",
					content: "{not json at all",
					tool_name: "tooluse_x",
				}),
				terminalColumns: 120,
			}),
		);
		await tick();
		expect(lastFrame() ?? "").toContain("{not json at all");
	});
});

describe("offloaded tool_result rendering", () => {
	it("keeps the operator facts (size, path) and drops agent coaching", async () => {
		const content =
			'[Tool result offloaded: 145445 characters from "boundless_bash"]\n' +
			"The full output was too large for the context window and has been saved to: /var/folders/xx/bound-tool-results/abc.txt\n" +
			"Use bash to read or filter it, e.g.:\n" +
			"  cat /var/folders/xx/bound-tool-results/abc.txt | head -100";
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-off-1",
					role: "tool_result",
					content,
					tool_name: "tooluse_b1",
				}),
				toolName: "boundless_bash",
				terminalColumns: 120,
			}),
		);
		await tick();

		const frame = lastFrame() ?? "";
		expect(frame).toContain("output offloaded · 145,445 chars");
		expect(frame).toContain("→ /var/folders/xx/bound-tool-results/abc.txt");
		expect(frame).not.toContain("Use bash");
		expect(frame).not.toContain("too large for the context window");
	});
});

describe("outcome fact fragments (creative round)", () => {
	it("translates conventional exit codes on error results", async () => {
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-exit-hint",
					role: "tool_result",
					content: "sh: nope: command not found",
					tool_name: "tu1",
					exit_code: 127,
				}),
				toolName: "boundless_bash",
				terminalColumns: 120,
			}),
		);
		await tick();
		expect(lastFrame() ?? "").toContain("exit 127 (not found)");
	});

	it("marks anchor-derived edit result stats as estimates", async () => {
		// The target is unreadable, so the line-hint arithmetic is explicitly
		// approximate rather than presented as a measured diff.
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-diffstat",
					role: "tool_result",
					content: "Edited /x/y.ts: applied 2 edits",
					tool_name: "tu1",
					exit_code: 0,
				}),
				toolName: "boundless_edit",
				filePath: "/x/y.ts",
				toolInput: {
					file_path: "/x/y.ts",
					edits: [
						{ start: "12:aaaa", end: "14:bbbb", content: "line one\nline two" },
						{ start: "40:cccc", end: "40:cccc", content: "single" },
					],
				},
				terminalColumns: 120,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("+3");
		expect(frame).toContain("−~4");
	});
});

describe("edit preview removal headers", () => {
	it("marks the removal header count as estimated when source text is unavailable", async () => {
		// Anchor line numbers are hints and may drift; without the pre-edit file,
		// the header must not present their arithmetic as a measured count.
		const content = JSON.stringify([
			{
				type: "tool_use",
				id: "tu-1",
				name: "boundless_edit",
				input: {
					file_path: "/x/y.ts",
					edits: [{ start: "7:f872", end: "13:5ede", content: "a\nb" }],
				},
			},
		]);
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-edit-minus",
					role: "tool_call",
					content,
				}),
				terminalColumns: 120,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("− 7:f872 → 13:5ede · ~7 lines");
		expect(frame).not.toContain("@ 7:f872");
	});
});

describe("full-length tool arguments (no truncation)", () => {
	it("renders a long command in full, wrapped inside the stripe", async () => {
		// Kara's report: truncated args hide exactly the part that
		// distinguishes this call from the last one — heredoc commits all
		// rendered as `git add -A && git commit --author="pol...`.
		const longCmd = `git add -A packages/less && git commit -F - <<'MSG'\nfeat(less): a very long commit message body that continues well past any old eighty character cap\nMSG`;
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-long-cmd",
					role: "tool_result",
					tool_name: "tu-lc",
					content: "Exit code: 0\nstdout:\n\nstderr:\n",
					exit_code: 0,
				}),
				// A lone shell call commits its command on the result row (#534).
				toolName: "boundless_bash",
				toolInput: { command: longCmd },
				terminalColumns: 60,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		// The distinguishing tail must be visible, and no ellipsis marker.
		expect(frame).toContain("eighty character cap");
		expect(frame).not.toContain("...");
		// Wrapped rows stay inside the stripe.
		const lines = frame.split("\n").filter((l) => l.trim().length > 0);
		for (const line of lines) {
			expect(line.startsWith("│")).toBe(true);
		}
	});

	it("renders MCP args in full as key/value rows (#464 parity)", async () => {
		const bigValue = "x".repeat(120);
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-mcp-args",
					role: "tool_call",
					content: JSON.stringify([
						{
							type: "tool_use",
							id: "tu-mcp",
							name: "github",
							input: {
								subcommand: "issue_read",
								owner: "bound-agents",
								repo: "bound",
								body: bigValue,
							},
						},
					]),
				}),
				terminalColumns: 200,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("x".repeat(120));
		expect(frame).not.toContain("...");
		// All four args render, one aligned row each.
		expect(frame).toMatch(/subcommand\s+issue_read/);
		expect(frame).toMatch(/owner\s+bound-agents/);
		expect(frame).toMatch(/repo\s+bound/);
	});

	it("summarizes bms_edit as its file, not an edits JSON dump", async () => {
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-bms-edit",
					role: "tool_call",
					content: JSON.stringify([
						{
							type: "tool_use",
							id: "tu-be",
							name: "bms_edit",
							input: {
								path: "/home/user/notes.md",
								edits: [{ start: "1:aaaa", end: "1:aaaa", content: "hello" }],
							},
						},
					]),
				}),
				terminalColumns: 120,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).toContain("/home/user/notes.md");
		expect(frame).not.toContain("edits=");
	});
});

describe("clickable file paths (OSC 8)", () => {
	const ESC = "\u001B";
	const BEL = "\u0007";

	it("renders a read target as an OSC 8 file:// hyperlink, resolving relative paths against cwd", async () => {
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-osc8-read",
					role: "tool_result",
					content: "1:aaaa|line 0\n2:bbbb|line 1",
					tool_name: "tu1",
					exit_code: 0,
				}),
				toolName: "boundless_read",
				toolInput: { file_path: "packages/less/src/x.ts" },
				filePath: "packages/less/src/x.ts",
				terminalColumns: 120,
				cwd: "/repo",
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		// Open envelope carries the resolved absolute file URI; label is the
		// (relative) display path; ` · N lines` stays outside the link.
		expect(frame).toContain(`${ESC}]8;;file:///repo/packages/less/src/x.ts${BEL}`);
		expect(frame).toContain("packages/less/src/x.ts");
		expect(frame).toContain("· 2 lines");
	});

	it("degrades to plain text when no cwd anchors a relative path", async () => {
		const { lastFrame } = render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-osc8-nocwd",
					role: "tool_result",
					content: "1:aaaa|x",
					tool_name: "tu1",
					exit_code: 0,
				}),
				toolName: "boundless_read",
				toolInput: { file_path: "rel/x.ts" },
				filePath: "rel/x.ts",
				terminalColumns: 120,
			}),
		);
		await tick();
		const frame = lastFrame() ?? "";
		expect(frame).not.toContain(`${ESC}]8;;`);
		expect(frame).toContain("rel/x.ts");
	});
});

describe("image content blocks", () => {
	it("renders a cached half-block preview for a pasted image", async () => {
		const { storeImagePreview, clearImagePreviews } = await import("../tui/util/image-preview");
		clearImagePreviews();
		// Two fake preview rows — real ones are SGR-colored ▀ runs, but the
		// renderer treats them as opaque text lines either way.
		storeImagePreview("deadbeef", ["▀▀▀", "▀▀▀"]);
		const message = messageFixture({
			id: "msg-img",
			role: "user",
			content: JSON.stringify([
				{ type: "text", text: "what do you see here?" },
				{
					type: "image",
					source: { type: "file_ref", file_id: "f1", media_type: "image/png" },
					description: "pasted image 640×480 · pv:deadbeef",
				},
			]),
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, { message, terminalColumns: 80 }),
		);
		const frame = lastFrame() ?? "";
		expect(frame).toContain("what do you see here?");
		expect(frame).toContain("▀▀▀");
		// Caption keeps the human-readable label, sheds the pv: key.
		expect(frame).toContain("[pasted image 640×480]");
		expect(frame).not.toContain("pv:deadbeef");
		clearImagePreviews();
	});

	it("renders a dim placeholder for a foreign image (no cached preview)", async () => {
		const { clearImagePreviews } = await import("../tui/util/image-preview");
		clearImagePreviews();
		const message = messageFixture({
			id: "msg-img",
			role: "user",
			content: JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "f2", media_type: "image/png" },
					description: "a discord attachment",
				},
			]),
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, { message, terminalColumns: 80 }),
		);
		const frame = lastFrame() ?? "";
		expect(frame).toContain("[a discord attachment]");
		expect(frame).not.toContain("▀");
	});

	it("renders an undescribed image block as a generic [image] marker", () => {
		const message = messageFixture({
			id: "msg-img",
			role: "user",
			content: JSON.stringify([{ type: "image", source: { type: "file_ref", file_id: "f3" } }]),
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, { message, terminalColumns: 80 }),
		);
		expect(lastFrame() ?? "").toContain("[image]");
	});

	it("renders half-blocks, never a graphics escape, without inline image markers", async () => {
		const { storeImagePreview, storeImageGraphics, clearImagePreviews } =
			await import("../tui/util/image-preview");
		clearImagePreviews();
		// Embedded renders (inspector panes) never place images out of band, so
		// a cached graphics payload must not leak into the rendered text.
		storeImagePreview("beef1234", ["HALFBLOCK-ROW"]);
		storeImageGraphics("beef1234", {
			protocol: "kitty",
			pngBase64: "<<PNG-SENTINEL>>",
			byteLength: 16,
			rows: 4,
			cols: 20,
		});
		const message = messageFixture({
			id: "msg-img",
			role: "user",
			content: JSON.stringify([
				{
					type: "image",
					source: { type: "file_ref", file_id: "f4", media_type: "image/png" },
					description: "pasted image 800×600 · pv:beef1234",
				},
			]),
		});
		const { lastFrame } = render(
			React.createElement(MessageBlock, { message, terminalColumns: 80 }),
		);
		const frame = lastFrame() ?? "";
		expect(frame).not.toContain("<<PNG-SENTINEL>>");
		expect(frame).toContain("HALFBLOCK-ROW");
		expect(frame).toContain("[pasted image 800×600]");
		clearImagePreviews();
	});
});

describe("remote tag on collapsed one-line results (#215)", () => {
	const renderResult = (
		toolName: string,
		content: string,
		toolInput: Record<string, unknown>,
		filePath?: string,
	) =>
		render(
			React.createElement(MessageBlock, {
				message: messageFixture({
					id: "msg-215",
					role: "tool_result",
					content,
					tool_name: "tu1",
					exit_code: 0,
				}),
				toolName,
				toolInput,
				filePath,
				terminalColumns: 120,
			}),
		);

	it("badges a compact bms_read result line with [bms]", async () => {
		// Compact tools suppress the ⏵ call row, so this one line is the
		// invocation's whole committed footprint — without the badge here, a
		// sandbox read is indistinguishable from a local one (Kara's report).
		const { lastFrame } = renderResult(
			"bms_read",
			"1:aaaa|line one\n2:bbbb|line two",
			{ path: "/home/user/notes.md" },
			"/home/user/notes.md",
		);
		await tick();
		expect(lastFrame()).toContain("[bms] read");
		// Server VFS paths stay verbatim: no tildify against this host's home.
		expect(lastFrame()).toContain("/home/user/notes.md");
	});

	it("badges a compact bms_search result line with [bms]", async () => {
		const { lastFrame } = renderResult(
			"bms_search",
			"src/x.ts:1:aaaa:match\n1 match in 1 file (10 files searched)",
			{ pattern: "dispatch" },
		);
		await tick();
		expect(lastFrame()).toContain("[bms] search");
	});

	it("leaves a daemon built-in query result unbadged", async () => {
		const { lastFrame } = renderResult("query", "id\trole\n1\tuser", { sql: "SELECT 1" });
		await tick();
		expect(lastFrame()).toContain("✓ query");
		expect(lastFrame()).not.toContain("[remote]");
	});

	it("does not tag a compact boundless_read result line", async () => {
		const { lastFrame } = renderResult(
			"boundless_read",
			"1:aaaa|x",
			{ file_path: "/x/y.ts" },
			"/x/y.ts",
		);
		await tick();
		expect(lastFrame()).not.toContain("[remote]");
	});

	it("badges a collapsed bms_edit result line with [bms]", async () => {
		const { lastFrame } = renderResult(
			"bms_edit",
			"Edited /x/y.ts: applied 1 edit",
			{
				file_path: "/x/y.ts",
				edits: [{ start: "1:aaaa", end: "1:aaaa", content: "z" }],
			},
			"/x/y.ts",
		);
		await tick();
		expect(lastFrame()).toContain("[bms] edit");
	});

	it("does not tag a collapsed boundless_write result line", async () => {
		const { lastFrame } = renderResult(
			"boundless_write",
			"Wrote 1 line",
			{ file_path: "/x/y.ts", content: "z" },
			"/x/y.ts",
		);
		await tick();
		expect(lastFrame()).not.toContain("[remote]");
	});
});

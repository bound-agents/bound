import { describe, expect, it } from "bun:test";
import { parseToolResultContent } from "../tool-result-content";

const PROVENANCE = "[boundless] host=h1 cwd=/repo tool=boundless_read";

function serialized(blocks: unknown[]): string {
	return JSON.stringify(blocks);
}

describe("parseToolResultContent", () => {
	it("passes plain text through unchanged", () => {
		expect(parseToolResultContent("hello\nworld")).toEqual({
			parts: [{ kind: "text", text: "hello\nworld" }],
			duration: null,
		});
	});

	it("splits a plain-string duration footer into the duration hint (#534)", () => {
		expect(parseToolResultContent("ok\n\n[duration: 0.120s]")).toEqual({
			parts: [{ kind: "text", text: "ok" }],
			duration: "0.120s",
		});
	});

	it("projects boundless shell results without empty stream labels (#534)", () => {
		const content = serialized([
			{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_bash" },
			{ type: "text", text: "Exit code: 0\nstdout:\nhello\n\nstderr:\n" },
			{ type: "text", text: "[duration: 0.380s]" },
		]);
		const display = parseToolResultContent(content, "boundless_bash");
		expect(display.duration).toBe("0.380s");
		expect(display.shell).toEqual({
			notes: "",
			guards: [],
			stdout: "hello",
			stderr: "",
			exitCode: 0,
		});
	});

	it("projects bms_bash plain-string results and drops the silent placeholder", () => {
		const display = parseToolResultContent(
			"Command completed successfully\n\n[duration: 0.010s]",
			"bms_bash",
		);
		expect(display.duration).toBe("0.010s");
		expect(display.shell).toEqual({ notes: "", guards: [], stdout: "", stderr: "", exitCode: 0 });
	});

	it("keeps stderr as its own stream for pwsh results", () => {
		const content = serialized([
			{ type: "text", text: "Exit code: 1\nstdout:\n\nstderr:\nboom\n" },
		]);
		expect(parseToolResultContent(content, "boundless_pwsh").shell).toEqual({
			notes: "",
			guards: [],
			stdout: "",
			stderr: "boom",
			exitCode: 1,
		});
	});

	it("does not project non-shell tools", () => {
		expect(parseToolResultContent("Exit code: 0", "boundless_read").shell).toBeUndefined();
	});

	it("projects a blocked tool-guard verdict instead of a shell body (#581)", () => {
		const content = serialized([
			{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_bash" },
			{
				type: "text",
				text: "[guard:db-guard] blocked: boundless_bash refused to run this command: it invokes the SQLite CLI (`sqlite3`).\nDirect SQLite access bypasses the outbox.",
			},
			{ type: "text", text: "[duration: 0.010s]" },
		]);
		const display = parseToolResultContent(content, "boundless_bash");
		expect(display.shell).toBeUndefined();
		expect(display.guard).toEqual({
			guard: "db-guard",
			action: "blocked",
			summary: "boundless_bash refused to run this command: it invokes the SQLite CLI (`sqlite3`).",
			detail: ["Direct SQLite access bypasses the outbox."],
		});
	});

	it("projects guard verdicts from non-shell tools too (#581)", () => {
		const display = parseToolResultContent(
			"[guard:db-guard] blocked: boundless_write refused to write to data/bound.db: it looks like the bound system database.",
			"boundless_write",
		);
		expect(display.guard?.guard).toBe("db-guard");
		expect(display.guard?.action).toBe("blocked");
	});

	it.each([
		["a number array", "[1, 2, 3]"],
		["objects without a type", '[{"id": 1}, {"id": 2}]'],
		["objects with an unknown type", '[{"type": "issue", "id": 7}]'],
		["a text block without text", '[{"type": "text"}]'],
		["an empty array", "[]"],
		["a truncated block array", '[{"type":"text","text":"cut'],
		["a bracketed log line", "[info] started"],
	])("renders %s as the original JSON text", (_label, content) => {
		expect(parseToolResultContent(content)).toEqual({
			parts: [{ kind: "text", text: content }],
			duration: null,
		});
	});

	it("treats a mixed array (one non-block element) as plain text", () => {
		const content = serialized([{ type: "text", text: "a" }, 5]);
		expect(parseToolResultContent(content).parts).toEqual([{ kind: "text", text: content }]);
	});

	it("strips provenance and subtree context from a boundless_read result", () => {
		const content = serialized([
			{ type: "text", text: PROVENANCE },
			{ type: "text", text: "1:abcd|const x = 1;" },
			{ type: "text", text: '<subtree-context dir="pkg">\nguidance\n</subtree-context>' },
			{ type: "text", text: "[duration: 0.003s]" },
		]);
		const display = parseToolResultContent(content);
		expect(display).toEqual({
			parts: [{ kind: "text", text: "1:abcd|const x = 1;" }],
			duration: "0.003s",
		});
		const flat = JSON.stringify(display.parts);
		expect(flat).not.toContain("[boundless]");
		expect(flat).not.toContain("subtree-context");
		expect(flat).not.toContain('[{\\"type\\"');
	});

	it("renders a boundless_bash result as its body text with a duration hint", () => {
		const body = "Exit code: 0\nstdout:\nhi\n";
		const content = serialized([
			{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_bash" },
			{ type: "text", text: body },
			{ type: "text", text: "[duration: 1.250s]" },
		]);
		expect(parseToolResultContent(content)).toEqual({
			parts: [{ kind: "text", text: body }],
			duration: "1.250s",
		});
	});

	it("strips MCP provenance tags", () => {
		const content = serialized([
			{ type: "text", text: "[boundless:mcp] host=h1 server=github tool=get_me" },
			{ type: "text", text: '{"login":"octocat"}' },
		]);
		expect(parseToolResultContent(content).parts).toEqual([
			{ kind: "text", text: '{"login":"octocat"}' },
		]);
	});

	it("keeps metadata when it is the only content, so the result is never blank", () => {
		const content = serialized([{ type: "text", text: PROVENANCE }]);
		expect(parseToolResultContent(content).parts).toEqual([{ kind: "text", text: PROVENANCE }]);
	});

	it("joins consecutive text blocks with a newline", () => {
		const content = serialized([
			{ type: "text", text: "first" },
			{ type: "text", text: "second" },
		]);
		expect(parseToolResultContent(content).parts).toEqual([
			{ kind: "text", text: "first\nsecond" },
		]);
	});

	it("renders base64 and file_ref image blocks as image sources", () => {
		const content = serialized([
			{ type: "text", text: PROVENANCE },
			{ type: "text", text: "Screenshot:" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
			{ type: "image", source: { type: "file_ref", file_id: "f 1" }, description: "chart" },
			{ type: "text", text: "after" },
		]);
		expect(parseToolResultContent(content).parts).toEqual([
			{ kind: "text", text: "Screenshot:" },
			{ kind: "image", src: "data:image/png;base64,AAAA", alt: "image" },
			{ kind: "image", src: "/api/files/download?id=f%201", alt: "chart" },
			{ kind: "text", text: "after" },
		]);
	});

	it("labels an image block with an unrecognized source instead of dumping it", () => {
		const content = serialized([{ type: "image", source: { type: "url", url: "x" } }]);
		expect(parseToolResultContent(content).parts).toEqual([
			{ kind: "attachment", label: "[image]" },
		]);
	});

	it("labels document blocks without leaking base64", () => {
		const content = serialized([
			{
				type: "document",
				source: { type: "base64", media_type: "application/pdf", data: "SECRETBASE64" },
				title: "report.pdf",
			},
			{ type: "document", source: { type: "file_ref", file_id: "d1" } },
		]);
		const display = parseToolResultContent(content);
		expect(display.parts).toEqual([
			{ kind: "attachment", label: "[document: report.pdf · application/pdf]" },
			{ kind: "attachment", label: "[document]" },
		]);
		expect(JSON.stringify(display)).not.toContain("SECRETBASE64");
	});
});

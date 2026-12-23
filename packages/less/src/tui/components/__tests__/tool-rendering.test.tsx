import { describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { formatQueryTsv, QUERY_RESULT_METADATA_KEY } from "@bound/shared/query-result";
import { prewarmHighlighter } from "@bound/shared/syntax";
import { render } from "ink-testing-library";
import React from "react";
import { isFullscreenReservedInput, isResultInspectKey } from "../../util/fullscreen";
import {
	clearInlineMediaLoads,
	inlineMediaSignature,
	loadInlineMediaImage,
	pendingInlineMediaImageIds,
} from "../../util/inline-media";
import {
	clipCells,
	formatQueryTable,
	formatToolParams,
	isStructuredResultTool,
	parseQueryTable,
	parseStructuredToolResult,
} from "../../util/tool-result-format";
import {
	loadOffloadedResult,
	type OffloadLoad,
	toolResultInspectTarget,
	toolResultText,
} from "../../util/tool-result-inspect";
import { imageCaption, layoutImageRows, toolResultImages } from "../../util/tool-result-media";
import { readToolTargetHost, toolTargetBadge } from "../../util/tool-target";
import { MessageBlock } from "../MessageBlock";
import { formatStreamingToolInputHeader } from "../StreamingToolInputCard";
import { formatToolCardHeader, liveArgsAnsi } from "../ToolCallCard";
import {
	renderInspectedResultLines,
	ToolResultInspectorOverlay,
} from "../ToolResultInspectorOverlay";

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR/OSC for plain-text assertions
const ANSI_RE = /\u001B\[[0-9;]*m|\u001B\][^\u0007]*\u0007/g;
const plain = (text: string | undefined) => (text ?? "").replace(ANSI_RE, "");
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function expectFrame(lastFrame: () => string | undefined, text: string) {
	const deadline = performance.now() + 2000;
	while (!plain(lastFrame()).includes(text) && performance.now() < deadline) await tick(5);
	expect(plain(lastFrame())).toContain(text);
}

function msg(overrides: Partial<Message> & Pick<Message, "id" | "role" | "content">): Message {
	return {
		thread_id: "t1",
		model_id: null,
		tool_name: "tu-1",
		created_at: "2026-12-12T00:00:00Z",
		modified_at: null,
		host_origin: "test",
		deleted: 0,
		exit_code: 0,
		metadata: null,
		...overrides,
	};
}

function toolCall(name: string, input: Record<string, unknown>): Message {
	return msg({
		id: "call",
		role: "tool_call",
		tool_name: null,
		content: JSON.stringify([{ type: "tool_use", id: "tu-1", name, input }]),
	});
}

function renderBlock(message: Message, props: Record<string, unknown> = {}) {
	return render(
		React.createElement(MessageBlock, { message, terminalColumns: 100, ...props } as never),
	);
}

describe("target badges (#627)", () => {
	it("names the sandbox, a satellite host, or nothing for the attached host", () => {
		expect(toolTargetBadge("bms_read")).toBe("bms");
		expect(toolTargetBadge("boundless_read")).toBeNull();
		expect(toolTargetBadge("memory")).toBeNull();
		expect(toolTargetBadge(undefined)).toBeNull();
		expect(toolTargetBadge("boundless_bash", { targetHost: "mac-mini", localHost: "laptop" })).toBe(
			"mac-mini",
		);
		expect(
			toolTargetBadge("boundless_bash", { targetHost: "laptop", localHost: "laptop" }),
		).toBeNull();
		expect(toolTargetBadge("bms_bash", { targetHost: "mac-mini" })).toBe("bms");
	});

	it("reads target_host from row metadata and tolerates junk", () => {
		expect(readToolTargetHost(JSON.stringify({ target_host: " sat-1 " }))).toBe("sat-1");
		expect(readToolTargetHost(JSON.stringify({ target_host: 3 }))).toBeNull();
		expect(readToolTargetHost("{not json")).toBeNull();
		expect(readToolTargetHost(null)).toBeNull();
	});

	it("badges a satellite-targeted result with its host name instead of [remote]", async () => {
		const { lastFrame } = renderBlock(
			msg({
				id: "r",
				role: "tool_result",
				content: "Exit code: 0\nstdout:\nhi\nstderr:\n",
				metadata: JSON.stringify({ target_host: "sat-west" }),
			}),
			{ toolName: "boundless_bash", toolInput: { command: "echo hi" }, localHostName: "laptop" },
		);
		await expectFrame(lastFrame, "[sat-west] bash");
		const out = plain(lastFrame());
		expect(out).toContain("[sat-west] bash");
		expect(out).not.toContain("[remote]");
	});
});

describe("bms_edit / bms_write parity (#624)", () => {
	it("renders a bms_edit call with the hashline edit body and the bms badge", async () => {
		await prewarmHighlighter();
		const { lastFrame } = renderBlock(
			toolCall("bms_edit", {
				path: "/home/user/app.ts",
				edits: [{ start: "3:abcd", end: "4:ef01", content: "const a = 1;\nconst b = 2;" }],
			}),
		);
		await expectFrame(lastFrame, "+ const b = 2;");
		const out = plain(lastFrame());
		expect(out).toContain("[bms] edit");
		expect(out).toContain("/home/user/app.ts");
		expect(out).toContain("3:abcd → 4:ef01");
		expect(out).toContain("+ const a = 1;");
		expect(out).toContain("+ const b = 2;");
		// The server path is not this host's file: no file:// hyperlink.
		expect(lastFrame()).not.toContain("file://");
	});

	it("renders a bms_write call with the content preview and line count", async () => {
		const { lastFrame } = renderBlock(
			toolCall("bms_write", { path: "/home/user/notes.md", content: "# Title\nbody\nend" }),
		);
		await expectFrame(lastFrame, "+ end");
		const out = plain(lastFrame());
		expect(out).toContain("[bms] write");
		expect(out).toContain("· 3 lines");
		expect(out).toContain("+ # Title");
		expect(out).toContain("+ end");
	});

	it("estimates (never measures) a bms_edit result diff stat against the local disk", async () => {
		const { lastFrame } = renderBlock(msg({ id: "r", role: "tool_result", content: "ok" }), {
			toolName: "bms_edit",
			toolInput: {
				path: "/etc/hosts",
				edits: [{ start: "1:aaaa", end: "2:bbbb", content: "x" }],
			},
		});
		await expectFrame(lastFrame, "+1 −~2");
		const out = plain(lastFrame());
		expect(out).toContain("[bms] edit");
		expect(out).toContain("+1 −~2");
	});
});

describe("formatted tool parameters (#624, #464 parity)", () => {
	it("keeps a single short argument compact", () => {
		expect(formatToolParams({ key: "x" }, 80)).toBeNull();
		expect(formatToolParams({}, 80)).toBeNull();
	});

	it("aligns multi-argument keys and flattens multi-line values to one row", () => {
		const out = formatToolParams({ action: "store", key: "k", value: "line 1\nline 2" }, 60);
		expect(out).not.toBeNull();
		expect(out?.rows.map((r) => r.key)).toEqual(["action", "key   ", "value "]);
		expect(out?.rows[2].value).toBe("line 1 ⏎ line 2");
	});

	it("clips values at narrow widths and counts hidden parameters", () => {
		const input = Object.fromEntries(
			Array.from({ length: 10 }, (_, i) => [`k${i}`, "v".repeat(80)]),
		);
		const out = formatToolParams(input, 30);
		expect(out?.rows).toHaveLength(8);
		expect(out?.hidden).toBe(2);
		for (const row of out?.rows ?? []) {
			expect(Bun.stringWidth(`${row.key} ${row.value}`)).toBeLessThanOrEqual(30);
			expect(row.value.endsWith("…")).toBe(true);
		}
	});

	it("renders multi-argument calls as key/value rows under the call header", async () => {
		const { lastFrame } = renderBlock(toolCall("memory", { action: "search", key: "bound:issue" }));
		await expectFrame(lastFrame, "bound:issue");
		const out = plain(lastFrame());
		expect(out).toContain("⏵ memory");
		expect(out).toMatch(/action\s+search/);
		expect(out).toMatch(/key\s+bound:issue/);
	});
});

describe("query TSV tables (#624)", () => {
	it("parses tab-separated output and rejects non-tables", () => {
		expect(parseQueryTable(["a\tb", "1\t2"])).toEqual({ columns: ["a", "b"], rows: [["1", "2"]] });
		expect(parseQueryTable(["count", "4"])).toEqual({ columns: ["count"], rows: [["4"]] });
		expect(parseQueryTable([""])).toBeNull();
		expect(parseQueryTable(["no tabs here"])).toBeNull();
	});

	it("aligns columns, caps rows, and drops columns that cannot fit narrow widths", () => {
		const table = {
			columns: ["id", "title", "status"],
			rows: Array.from({ length: 12 }, (_, i) => [String(i), `row title ${i}`, "open"]),
		};
		const wide = formatQueryTable(table, 80, 8);
		expect(wide.rows).toHaveLength(8);
		expect(wide.hidden).toBe(4);
		expect(wide.header).toMatch(/^id\s+title\s+status$/);
		expect(wide.rows[0].indexOf("row")).toBe(wide.header.indexOf("title"));
		const narrow = formatQueryTable(table, 16, 8);
		expect(narrow.hiddenColumns).toBeGreaterThan(0);
		for (const row of [narrow.header, ...narrow.rows]) {
			expect(Bun.stringWidth(row)).toBeLessThanOrEqual(16);
		}
	});

	it("renders a capped table with an inspect hint under the compact query line", async () => {
		const rows = Array.from({ length: 11 }, (_, i) => `${i}\tname-${i}`).join("\n");
		const { lastFrame } = renderBlock(
			msg({ id: "r", role: "tool_result", content: `id\tname\n${rows}` }),
			{ toolName: "query", toolInput: { sql: "SELECT id, name FROM t" } },
		);
		await expectFrame(lastFrame, "… 3 more rows");
		const out = plain(lastFrame());
		expect(out).toContain("11 rows · 2 columns · inspect");
		expect(out).toMatch(/0\s+name-0/);
		expect(out).not.toContain("name-9");
		expect(out).toContain("… 3 more rows");
	});

	it("shows every row untruncated for the inspector", async () => {
		const rows = Array.from({ length: 11 }, (_, i) => `${i}\tname-${i}`).join("\n");
		const { lastFrame } = renderBlock(
			msg({ id: "r", role: "tool_result", content: `id\tname\n${rows}` }),
			{ toolName: "query", toolInput: { sql: "SELECT 1" }, untruncated: true },
		);
		await expectFrame(lastFrame, "name-10");
		const out = plain(lastFrame());
		expect(out).toContain("name-10");
		expect(out).not.toContain("inspect");
	});
});

describe("query results in the inspector pane (#666)", () => {
	const typed = (columns: string[], rows: unknown[][], rowCap?: number) => {
		const { text, metadata } = formatQueryTsv(columns, rows, rowCap ? { rowCap } : {});
		return msg({
			id: "q",
			role: "tool_result",
			content: `${text}\n\n[duration: 0.010s]`,
			metadata: JSON.stringify({ [QUERY_RESULT_METADATA_KEY]: metadata }),
		});
	};
	const paneLines = (message: Message, columns = 80) =>
		renderInspectedResultLines(message, { toolName: "query", columns }).map(plain);

	it("opens every query result with rows, even a short one", () => {
		const short = typed(["a"], [[1]]);
		expect(toolResultInspectTarget(short, 100, "query")?.kind).toBe("truncated");
		const empty = msg({ id: "e", role: "tool_result", content: "" });
		expect(toolResultInspectTarget(empty, 100, "query")).toBeNull();
	});

	it("shows a long multiline value whole, not the flattened inline preview", () => {
		const body = Array.from({ length: 40 }, (_, i) => `para ${i} ${"w".repeat(60)}`).join("\n");
		const message = typed(["id", "body"], [[1, body]]);
		const inline = renderBlock(message, { toolName: "query", toolInput: { sql: "SELECT 1" } });
		expect(plain(inline.lastFrame())).not.toContain("para 39");
		const out = paneLines(message).join("\n");
		for (let i = 0; i < 40; i++) expect(out).toContain(`para ${i} `);
		expect(out).not.toContain("…");
	});

	it("labels text, numbers, numeric-looking text, and NULL by type", () => {
		const out = paneLines(typed(["n", "s", "z", "e"], [[7, "7", null, ""]])).join("\n");
		expect(out).toContain("n · number");
		expect(out).toContain("s · text");
		expect(out).toContain("z · NULL");
		expect(out).toContain('e · text\n  ""');
		// A monochrome render still tells the number 7 from the text "7".
		const mono = paneLines(typed(["n", "s"], [[7, "7"]])).join("\n");
		expect(mono).toContain("n · number\n  7\ns · text\n  7");
	});

	it("renders complete stored BLOBs in hex with a byte count", () => {
		const bytes = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
		const lines = paneLines(
			typed(["empty", "text", "nil", "binary"], [[new Uint8Array(), "", null, bytes]]),
		);
		const out = lines.join("\n");
		expect(out).toContain("empty · blob\n  0 bytes");
		expect(out).toContain('text · text\n  ""');
		expect(out).toContain("nil · NULL\n  NULL");
		expect(out).toContain("512 bytes");
		expect(lines.map((line) => line.trim()).join("")).toContain(Buffer.from(bytes).toString("hex"));
	});

	it("types mixed columns per row", () => {
		const out = paneLines(typed(["v"], [[1], ["one"], [null]])).join("\n");
		expect(out).toMatch(/row 1 of 3\nv · number\n {2}1/);
		expect(out).toMatch(/row 2 of 3\nv · text\n {2}one/);
		expect(out).toMatch(/row 3 of 3\nv · NULL\n {2}NULL/);
	});

	it("wraps values inside a narrow pane without dropping characters", () => {
		const value = "abcdefghij".repeat(10);
		const lines = paneLines(typed(["col"], [[value]]), 24);
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
		expect(lines.map((l) => l.trim()).join("")).toContain(value);
	});

	it("keeps every wide grapheme and blank line when a value crosses the pane width", () => {
		const value = "東🧑🏽‍💻".repeat(20);
		const lines = paneLines(typed(["v"], [[`${value}\n\nend`]]), 24);
		expect(
			lines
				.slice(2, -2)
				.map((line) => line.slice(2))
				.join(""),
		).toBe(value);
		expect(lines.at(-2)?.trim()).toBe("");
		expect(lines.at(-1)).toBe("  end");
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(24);
	});

	it("keeps the type label visible when a long column name is clipped", () => {
		const lines = paneLines(typed(["long column name".repeat(10)], [[42]]), 24);
		expect(lines[1]).toEndWith(" · number");
		expect(lines[2]).toBe("  42");
	});

	it("scrolls to the complete typed value at the 1,000-row cap", async () => {
		const message = typed(
			["n", "v"],
			Array.from({ length: 1000 }, (_, i) => [i, `first-${i}\nlast-${i}`]),
			1000,
		);
		const { lastFrame, stdin, unmount } = render(
			<ToolResultInspectorOverlay
				message={message}
				target={{ kind: "truncated", text: message.content }}
				toolName="query"
				width={80}
				height={20}
				onClose={() => {}}
				loadOffload={async () => ({ status: "missing", reason: "unused" })}
			/>,
		);
		try {
			await expectFrame(lastFrame, "1,000-row limit");
			stdin.write("G");
			await expectFrame(lastFrame, "last-999");
			const end = plain(lastFrame());
			for (const text of ["row 1000 of 1000", "n · number", "v · text", "first-999"]) {
				expect(end).toContain(text);
			}
			stdin.write("g");
			await expectFrame(lastFrame, "1,000-row limit");
		} finally {
			unmount();
		}
	});

	it("keeps the tool's own limits visible", () => {
		const capped = paneLines(typed(["x"], [[1]], 1000)).join("\n");
		expect(capped).toContain("stopped at its 1,000-row limit");
		const oneMb = msg({
			id: "m",
			role: "tool_result",
			content: "a\tb\n1\t2\n\n[output truncated at 1MB]\n",
		});
		const out = paneLines(oneMb).join("\n");
		expect(out).toContain("cut its output at 1 MB");
		expect(out).toContain("stored without type information");
		expect(out).not.toContain("· number");
	});

	it("reports a sidecar that no longer frames the stored text", () => {
		const message = typed(["a"], [["x\ny"]]);
		const cut = { ...message, content: "a\nx\n" };
		expect(paneLines(cut).join("\n")).toContain("no longer matches its type information");
	});
});

describe("structured built-in results (#624)", () => {
	it("parses memory search, traverse, and single-line results", () => {
		const search = parseStructuredToolResult(
			"memory",
			"Found 2 memories:\n- a:key: value one [agent, mod 2026-12-01]\n- b: value two [unknown, mod 2026-12-02]",
		);
		expect(search?.summary).toBe("2 memories");
		expect(search?.items[0]).toEqual({
			primary: "a:key",
			detail: "value one",
			meta: "agent · mod 2026-12-01",
		});
		const traverse = parseStructuredToolResult(
			"memory",
			"Graph traversal from root (depth=2, 1 entries):\n  child: text [depth 1, related_to, mod 2026-12-01]",
		);
		expect(traverse?.items[0].depth).toBe(1);
		expect(parseStructuredToolResult("memory", "Memory saved: k1")?.summary).toBe("memory saved");
		expect(parseStructuredToolResult("memory", "Error: nope")).toBeNull();
	});

	it("parses advisory lists and transitions", () => {
		const list = parseStructuredToolResult(
			"advisory",
			"[proposed] Fix the thing (abcdef12)\n  detail text\n\n[approved] Other (12345678)\n  more",
		);
		expect(list?.summary).toBe("2 advisories");
		expect(list?.items[0]).toEqual({
			primary: "Fix the thing",
			meta: "proposed · abcdef12",
			detail: "detail text",
		});
		expect(parseStructuredToolResult("advisory", "Advisory abc approved.")?.summary).toBe(
			"approved",
		);
		expect(parseStructuredToolResult("advisory", "No advisories found.")?.items).toEqual([]);
	});

	it("parses task updates and JSON task rows", () => {
		expect(
			parseStructuredToolResult("task", "Updated task t-1 (model_hint=fast)")?.items[0],
		).toEqual({ primary: "t-1", meta: "model_hint=fast" });
		const listed = parseStructuredToolResult(
			"task",
			JSON.stringify([{ id: "t-1", status: "pending", next_run_at: "2026-12-12T11:00:00Z" }]),
		);
		expect(listed?.summary).toBe("1 task");
		expect(listed?.items[0].meta).toBe("pending · next 2026-12-12T11:00:00Z");
		expect(parseStructuredToolResult("task", "free text")).toBeNull();
		expect(isStructuredResultTool("memory")).toBe(true);
		expect(isStructuredResultTool("bms_read")).toBe(false);
	});

	it("renders memory results with a summary header and muted per-entry rows", async () => {
		const { lastFrame } = renderBlock(
			msg({
				id: "r",
				role: "tool_result",
				content: "Found 1 memories:\n- bound:key: the value [agent, mod 2026-12-01]",
			}),
			{ toolName: "memory", toolInput: { action: "search", key: "bound" } },
		);
		await expectFrame(lastFrame, "the value");
		const out = plain(lastFrame());
		expect(out).toContain("✓ memory · 1 memory");
		expect(out).toContain("bound:key · agent · mod 2026-12-01");
		expect(out).toContain("the value");
		expect(out).not.toContain("Found 1 memories");
	});

	it("clips cells by terminal width, wide characters included", () => {
		expect(clipCells("short", 10)).toBe("short");
		expect(clipCells("abcdefghij", 5)).toBe("abcd…");
		expect(Bun.stringWidth(clipCells("日本語テキスト", 6))).toBeLessThanOrEqual(6);
	});
});

describe("inspectable results (#625)", () => {
	const longBody = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
	const offloadStub =
		'[Tool result offloaded: 2048 characters from "boundless_bash"]\n' +
		"The full output has been saved to: /tmp/bound-tool-results/x.txt\nUse bash to read it.";

	it("classifies truncated, offloaded, and fully shown results", () => {
		expect(
			toolResultInspectTarget(msg({ id: "a", role: "tool_result", content: longBody }), 100),
		).toEqual({ kind: "truncated", text: longBody });
		expect(
			toolResultInspectTarget(msg({ id: "b", role: "tool_result", content: offloadStub }), 100),
		).toEqual({ kind: "offloaded", path: "/tmp/bound-tool-results/x.txt", chars: "2,048" });
		expect(
			toolResultInspectTarget(msg({ id: "c", role: "tool_result", content: "ok" }), 100),
		).toBeNull();
		expect(
			toolResultInspectTarget(msg({ id: "d", role: "user", content: longBody }), 100),
		).toBeNull();
		// A few very long lines clip by visual rows at narrow widths.
		const wide = Array.from({ length: 5 }, () => "x".repeat(400)).join("\n");
		expect(
			toolResultInspectTarget(msg({ id: "e", role: "tool_result", content: wide }), 60)?.kind,
		).toBe("truncated");
		expect(
			toolResultText(msg({ id: "f", role: "tool_result", content: "a\n\n[duration: 1.000s]" })),
		).toBe("a");
	});

	it("adds a muted inspect hint to clipped and offloaded cards", async () => {
		const clipped = renderBlock(msg({ id: "a", role: "tool_result", content: longBody }), {
			toolName: "github",
		});
		const offloaded = renderBlock(msg({ id: "b", role: "tool_result", content: offloadStub }), {
			toolName: "boundless_bash",
			toolInput: { command: "make" },
		});
		await expectFrame(clipped.lastFrame, "more lines · inspect");
		await expectFrame(offloaded.lastFrame, "output offloaded · 2,048 chars · inspect");
		expect(plain(clipped.lastFrame())).toMatch(/… \d+ more lines · inspect/);
		expect(plain(offloaded.lastFrame())).toContain("output offloaded · 2,048 chars · inspect");
	});

	it("loads offloads locally first, then from the daemon, and reports missing files", async () => {
		const local = await loadOffloadedResult("/p", { readLocal: () => "LOCAL" });
		expect(local).toEqual({ status: "ready", text: "LOCAL", source: "local" });
		const daemon = await loadOffloadedResult("/p", {
			readLocal: () => {
				throw new Error("ENOENT");
			},
			readDaemon: async () => "REMOTE",
		});
		expect(daemon).toEqual({ status: "ready", text: "REMOTE", source: "daemon" });
		const missing = await loadOffloadedResult("/p", {
			readLocal: () => {
				throw new Error("ENOENT");
			},
			readDaemon: async () => {
				throw new Error("404");
			},
		});
		expect(missing.status).toBe("missing");
	});

	it("binds Alt+i as a fullscreen-reserved inspect key", () => {
		expect(isResultInspectKey("i", { meta: true })).toBe(true);
		expect(isResultInspectKey("i", { ctrl: true })).toBe(false);
		expect(isFullscreenReservedInput("i", { meta: true })).toBe(true);
	});

	it("renders an untruncated body through MessageBlock's pipeline", () => {
		const lines = renderInspectedResultLines(
			msg({ id: "a", role: "tool_result", content: longBody }),
			{ toolName: "github", columns: 80 },
		).map(plain);
		expect(lines.some((l) => l.includes("line 25"))).toBe(true);
		expect(lines.join("\n")).not.toContain("more lines");
	});

	it("opens a truncated result, scrolls it, and dismisses on Esc", async () => {
		let closed = 0;
		const message = msg({ id: "a", role: "tool_result", content: longBody });
		const { lastFrame, stdin } = render(
			React.createElement(ToolResultInspectorOverlay, {
				message,
				target: { kind: "truncated", text: longBody },
				toolName: "github",
				width: 80,
				height: 20,
				onClose: () => {
					closed++;
				},
				loadOffload: async () => ({ status: "missing", reason: "unused" }),
			}),
		);
		await expectFrame(lastFrame, "line 0");
		const first = plain(lastFrame());
		expect(first).toContain("github · full output");
		expect(first).toContain("line 0");
		expect(first).not.toContain("line 49");
		stdin.write("G");
		await expectFrame(lastFrame, "line 49");
		stdin.write("g");
		await expectFrame(lastFrame, "line 0");
		stdin.write("\u001B");
		const deadline = performance.now() + 2000;
		while (closed === 0 && performance.now() < deadline) await tick(5);
		expect(closed).toBeGreaterThan(0);
	});

	it("lazily loads an offloaded result only once the pane opens", async () => {
		let reads = 0;
		let resolve: ((load: OffloadLoad) => void) | null = null;
		const loadOffload = (path: string) => {
			reads++;
			expect(path).toBe("/tmp/bound-tool-results/x.txt");
			return new Promise<OffloadLoad>((r) => {
				resolve = r;
			});
		};
		// Rendering the transcript card never touches the offload.
		renderBlock(msg({ id: "b", role: "tool_result", content: offloadStub }), {
			toolName: "boundless_bash",
		});
		expect(reads).toBe(0);
		const { lastFrame } = render(
			React.createElement(ToolResultInspectorOverlay, {
				message: msg({ id: "b", role: "tool_result", content: offloadStub }),
				target: { kind: "offloaded", path: "/tmp/bound-tool-results/x.txt", chars: "2,048" },
				toolName: "github",
				width: 80,
				height: 20,
				onClose: () => {},
				loadOffload,
			}),
		);
		await expectFrame(lastFrame, "Loading offloaded output");
		expect(reads).toBe(1);
		(resolve as unknown as (load: OffloadLoad) => void)({
			status: "ready",
			text: "FULL OFFLOADED BODY",
			source: "local",
		});
		await expectFrame(lastFrame, "FULL OFFLOADED BODY");
	});

	it("renders a loaded offloaded body once and then settles", async () => {
		let passes = 0;
		const renderLines: typeof renderInspectedResultLines = (message, options) => {
			passes++;
			return renderInspectedResultLines(message, options);
		};
		const { lastFrame, unmount } = render(
			React.createElement(ToolResultInspectorOverlay, {
				message: msg({ id: "b", role: "tool_result", content: offloadStub }),
				target: { kind: "offloaded", path: "/tmp/bound-tool-results/x.txt", chars: "2,048" },
				toolName: "github",
				width: 80,
				height: 20,
				onClose: () => {},
				loadOffload: async () => ({
					status: "ready",
					text: "FULL OFFLOADED BODY",
					source: "local",
				}),
				renderLines,
			}),
		);
		await expectFrame(lastFrame, "FULL OFFLOADED BODY");
		const settled = passes;
		expect(settled).toBe(1);
		// Many event-loop turns later, no further full-body render passes ran.
		for (let i = 0; i < 10; i++) await tick(5);
		expect(passes).toBe(settled);
		unmount();
	});

	it("shows an unavailable state when the offload was pruned", async () => {
		const { lastFrame } = render(
			React.createElement(ToolResultInspectorOverlay, {
				message: msg({ id: "b", role: "tool_result", content: offloadStub }),
				target: { kind: "offloaded", path: "/gone.txt", chars: "9" },
				width: 80,
				height: 20,
				onClose: () => {},
				loadOffload: async () => ({ status: "missing", reason: "offload file was pruned" }),
			}),
		);
		await expectFrame(lastFrame, "Offloaded output unavailable: offload file was pruned.");
		const out = plain(lastFrame());
		expect(out).toContain("Offloaded output unavailable: offload file was pruned.");
		expect(out).toContain("→ /gone.txt");
	});
});

describe("image-read previews and multi-image layout (#627)", () => {
	const imageResult = (count: number) =>
		msg({
			id: `img-${count}`,
			role: "tool_result",
			content: JSON.stringify([
				{ type: "text", text: "Read image" },
				...Array.from({ length: count }, (_, i) => ({
					type: "image",
					source: { type: "file_ref", file_id: `file-${count}-${i}` },
					description: `shot-${i}.png`,
				})),
			]),
		});

	it("extracts file_ref image blocks from tool results only", () => {
		expect(toolResultImages(imageResult(2))).toEqual([
			{ file_id: "file-2-0", label: "shot-0.png" },
			{ file_id: "file-2-1", label: "shot-1.png" },
		]);
		expect(toolResultImages({ role: "assistant", content: imageResult(1).content })).toEqual([]);
		expect(toolResultImages(msg({ id: "x", role: "tool_result", content: "plain" }))).toEqual([]);
	});

	it("queues tool-result images for loading and keys the render signature on load state", async () => {
		clearInlineMediaLoads();
		const message = imageResult(1);
		expect(pendingInlineMediaImageIds([message])).toEqual(["file-1-0"]);
		const before = inlineMediaSignature(message);
		await loadInlineMediaImage(
			"file-1-0",
			async () => {
				throw new Error("gone");
			},
			{ columns: 80, protocol: null },
		);
		expect(pendingInlineMediaImageIds([message])).toEqual([]);
		expect(inlineMediaSignature(message)).not.toBe(before);
		expect(inlineMediaSignature(message)).toContain("file-1-0:failed");
		clearInlineMediaLoads();
	});

	it("lays images side by side when they fit and stacks them on narrow widths", () => {
		expect(layoutImageRows([20, 20, 20], 80)).toEqual([[0, 1, 2]]);
		expect(layoutImageRows([20, 20, 20], 44)).toEqual([[0, 1], [2]]);
		expect(layoutImageRows([20, 20, 20], 20)).toEqual([[0], [1], [2]]);
		expect(layoutImageRows([100], 20)).toEqual([[0]]);
		expect(imageCaption("a.png", 0, 1)).toBe("[a.png]");
		expect(imageCaption("a.png", 1, 3)).toBe("[2/3] a.png");
	});

	it("captions every image of a multi-image read with its index and load state", async () => {
		clearInlineMediaLoads();
		const { lastFrame } = renderBlock(imageResult(2), {
			toolName: "boundless_read",
			toolInput: { file_path: "/x/shot.png" },
			filePath: "/x/shot.png",
		});
		await expectFrame(lastFrame, "[2/2] shot-1.png loading…");
		const out = plain(lastFrame());
		expect(out).toContain("[1/2] shot-0.png loading…");
		expect(out).toContain("[2/2] shot-1.png loading…");
		// Side by side at 100 columns: both captions share a row.
		const row = out.split("\n").find((l) => l.includes("[1/2]"));
		expect(row).toContain("[2/2]");
	});

	it("stacks the same images on a narrow terminal", async () => {
		clearInlineMediaLoads();
		const { lastFrame } = renderBlock(imageResult(2), {
			toolName: "boundless_read",
			toolInput: { file_path: "/x/shot.png" },
			filePath: "/x/shot.png",
			terminalColumns: 30,
		});
		await expectFrame(lastFrame, "[2/2]");
		const out = plain(lastFrame());
		const row = out.split("\n").find((l) => l.includes("[1/2]"));
		expect(row).toBeDefined();
		expect(row).not.toContain("[2/2]");
		expect(out).toContain("[2/2]");
	});
});

describe("live tool card chrome (#626)", () => {
	it("highlights shell commands and SQL, and mutes other args", async () => {
		await prewarmHighlighter();
		const shell = liveArgsAnsi("boundless_bash", "git status");
		expect(shell).toContain("\u001B[38;2;");
		expect(plain(shell)).toBe("git status");
		expect(liveArgsAnsi("query", "SELECT 1")).toContain("\u001B[38;2;");
		expect(liveArgsAnsi("github", "owner=x")).toBe("\u001B[2mowner=x\u001B[0m");
	});

	it("keeps the header one row within the width, sanitizing ANSI from args", () => {
		for (const columns of [8, 12, 30, 60, 120]) {
			const header = formatToolCardHeader({
				toolName: "boundless_bash",
				startTime: 0,
				argsSummary: `echo \u001B[2J${"y".repeat(300)}\nsecond line`,
				terminalColumns: columns,
				frame: 2,
				now: 5_000,
			});
			expect(header).not.toContain("\n");
			expect(header).not.toContain("\u001B[2J");
			expect(Bun.stringWidth(plain(header))).toBeLessThanOrEqual(columns);
		}
	});

	it("dims the elapsed counter and styles the tool name by host locality", () => {
		const header = formatToolCardHeader({
			toolName: "boundless_read",
			startTime: 0,
			terminalColumns: 80,
			frame: 0,
			now: 3_000,
		});
		expect(header).toContain("\u001B[2m3s\u001B[0m");
		expect(header).toContain("\u001B[1;36mread\u001B[0m");
	});

	it("formats the streaming input header as one bounded, sanitized row", () => {
		for (const columns of [6, 20, 80]) {
			const header = formatStreamingToolInputHeader({
				input: { id: "s", name: "evil\u001B[2Jtool", partialArgs: "{", done: false },
				frame: 1,
				startTime: 0,
				terminalColumns: columns,
				now: 2_000,
			});
			expect(header).not.toContain("\u001B[2J");
			expect(header).not.toContain("\n");
			expect(Bun.stringWidth(plain(header))).toBeLessThanOrEqual(columns);
		}
	});
});

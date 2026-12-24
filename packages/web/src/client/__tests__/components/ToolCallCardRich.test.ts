import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { formatQueryTsv, QUERY_RESULT_METADATA_KEY } from "@bound/shared/query-result";
import {
	applyLiveMcpProgress,
	applyLiveToolOutput,
	EMPTY_LIVE_TOOLS,
	settleLiveTools,
	startLiveTools,
} from "../../lib/live-tool-activity";
import { installDom } from "../harness/dom";

// ToolCallCard rich rendering: live running cards (#628), offloaded result
// summaries + preview modal (#629), edit diffs / highlighted reads / tables
// (#630), copy on results and search-driven expansion (#631).

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

async function mountCard(props: Record<string, unknown>) {
	const ToolCallCard = (await import("../../components/ToolCallCard.svelte")).default;
	const handle = await dom.mount(ToolCallCard, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

function call(blocks: unknown[]) {
	return { content: JSON.stringify(blocks) };
}

async function expandAll(target: HTMLElement) {
	await dom.fire(target.querySelector(".tg-header") as Element, "click");
	for (const header of target.querySelectorAll(".tool-row-header")) {
		await dom.fire(header, "click");
	}
}

describe("ToolCallCard live running calls (#628)", () => {
	const messages = [
		call([
			{ type: "tool_use", id: "sh", name: "boundless_bash", input: { command: "make test" } },
			{ type: "tool_use", id: "rd", name: "boundless_read", input: { file_path: "a.ts" } },
		]),
	];

	it("shows running cards with elapsed time, summary, and MCP progress while collapsed", async () => {
		let live = startLiveTools(
			EMPTY_LIVE_TOOLS,
			[
				{ id: "sh", name: "boundless_bash" },
				{ id: "rd", name: "boundless_read" },
			],
			Date.now() - 3000,
		);
		live = applyLiveMcpProgress(live, { tool: "boundless_read", progress: 2, total: 5 });
		const { target } = await mountCard({ messages, liveTools: live });
		expect(target.querySelector(".tg-running")?.textContent).toContain("2 running");
		const sh = target.querySelector('[data-live-tool-id="sh"]') as HTMLElement;
		expect(sh.textContent).toContain("boundless_bash");
		expect(sh.textContent).toContain("make test");
		expect(sh.querySelector(".live-elapsed")?.textContent).toMatch(/^\d+\.\ds$/);
		// No stdout producer exists yet: shell cards render no output tail.
		expect(sh.querySelector(".live-tail")).toBeNull();
		expect(sh.querySelector(".live-progress")).toBeNull();
		const rd = target.querySelector('[data-live-tool-id="rd"]') as HTMLElement;
		expect(rd.querySelector(".live-progress")?.textContent).toBe("2/5");
	});

	it("settles into the persisted row without a duplicate live card", async () => {
		const live = startLiveTools(
			EMPTY_LIVE_TOOLS,
			[{ id: "sh", name: "boundless_bash" }],
			Date.now(),
		);
		const handle = await mountCard({ messages: [messages[0]], liveTools: live });
		expect(handle.target.querySelectorAll("[data-live-tool-id]")).toHaveLength(1);
		handle.unmount();
		const settled = settleLiveTools(live, ["sh"]);
		const { target } = await mountCard({
			messages: [messages[0]],
			liveTools: settled,
			resultsByToolUseId: { sh: { content: "Exit code: 0\nstdout:\nok\n", exit_code: 0 } },
		});
		expect(target.querySelectorAll("[data-live-tool-id]")).toHaveLength(0);
		expect(target.querySelector(".tg-running")).toBeNull();
		await dom.fire(target.querySelector(".tg-header") as Element, "click");
		expect(target.querySelector('[data-tool-use-id="sh"] .tr-done')).not.toBeNull();
	});

	it("renders only the bounded live tail for the running shell", async () => {
		let live = startLiveTools(EMPTY_LIVE_TOOLS, [{ id: "sh", name: "boundless_bash" }], Date.now());
		live = applyLiveToolOutput(live, "sh", "x".repeat(5000));
		expect(live.get("sh")?.tail).toHaveLength(4000);
		live = applyLiveToolOutput(live, "sh", `\n${"row\n".repeat(11)}<img>`);
		const { target } = await mountCard({ messages, liveTools: live });
		expect(target.querySelector(".live-tail")?.textContent).toBe(`${"row\n".repeat(11)}<img>`);
		expect(target.querySelector(".live-tail img")).toBeNull();
		expect(applyLiveToolOutput(settleLiveTools(live, ["sh"]), "sh", "late").size).toBe(0);
	});

	it("renders the running row inside the expanded group", async () => {
		const live = startLiveTools(
			EMPTY_LIVE_TOOLS,
			[{ id: "sh", name: "boundless_bash" }],
			Date.now(),
		);
		const { target } = await mountCard({ messages, liveTools: live });
		await expandAll(target);
		const row = target.querySelector('[data-tool-use-id="sh"]') as HTMLElement;
		expect(row.classList.contains("tool-row-running")).toBe(true);
		expect(row.querySelector(".tr-running")?.textContent).toContain("Running");
		// A call without live state still awaits its result.
		expect(target.querySelector('[data-tool-use-id="rd"] .tr-pending')?.textContent).toContain(
			"Awaiting result",
		);
	});
});

describe("ToolCallCard offloaded results (#629)", () => {
	const pointer = `[Tool result offloaded: 73212 characters from "bms_bash"]
The full output was too large for the context window and has been saved to: /home/user/.tool-results/t1.txt
Use bash to read or filter it, e.g.:
  cat /home/user/.tool-results/t1.txt | head -100`;

	it("shows a compact summary without the agent coaching and opens the modal lazily", async () => {
		dom.route("GET", /\/api\/files\//, () => ({
			path: "/home/user/.tool-results/t1.txt",
			content: "FULL OUTPUT BODY",
			size_bytes: 16,
			is_binary: 0,
		}));
		const { target } = await mountCard({
			messages: [
				call([{ type: "tool_use", id: "t1", name: "bms_bash", input: { command: "big" } }]),
			],
			resultsByToolUseId: { t1: { content: pointer, exit_code: 0 } },
		});
		await expandAll(target);
		const summary = target.querySelector(".tr-offload") as HTMLElement;
		expect(summary.textContent).toContain("73.2k chars");
		expect(summary.textContent).toContain("/home/user/.tool-results/t1.txt");
		expect(target.textContent).not.toContain("Use bash to read");
		expect(target.querySelector('[data-tool-use-id="t1"] .tr-done')).not.toBeNull();
		expect(dom.requests.some((r) => r.path.startsWith("/api/files/"))).toBe(false);
		await dom.fire(summary.querySelector(".tr-offload-inspect") as Element, "click");
		await dom.settle(10);
		expect(dom.requests.some((r) => r.path.startsWith("/api/files/"))).toBe(true);
		expect(dom.document.body.textContent).toContain("FULL OUTPUT BODY");
		(dom.document.querySelector(".close-btn") as HTMLButtonElement).click();
		await dom.settle();
	});

	it("shows a clear unavailable state when the offload file is gone", async () => {
		dom.route("GET", /\/api\/files\//, () => new Response("{}", { status: 404 }));
		const { target } = await mountCard({
			messages: [call([{ type: "tool_use", id: "t2", name: "bms_bash", input: {} }])],
			resultsByToolUseId: { t2: { content: pointer.replace("t1", "t2"), exit_code: 0 } },
		});
		await expandAll(target);
		await dom.fire(target.querySelector(".tr-offload-inspect") as Element, "click");
		await dom.settle(10);
		expect(dom.document.body.textContent).toContain("no longer available");
		expect(dom.document.querySelector(".retry-btn")).toBeNull();
		(dom.document.querySelector(".close-btn") as HTMLButtonElement).click();
		await dom.settle();
	});

	it("marks pruned pointers without an inspect action", async () => {
		const { target } = await mountCard({
			messages: [call([{ type: "tool_use", id: "t3", name: "query", input: {} }])],
			resultsByToolUseId: {
				t3: { content: '[Tool result offload unavailable: 9000 characters from "query"]' },
			},
		});
		await expandAll(target);
		expect(target.querySelector(".tr-offload-gone")?.textContent).toBe("output pruned");
		expect(target.querySelector(".tr-offload-inspect")).toBeNull();
	});
});

describe("ToolCallCard structured renderers (#630)", () => {
	it("renders edit hunks as a diff with +N / -M stats", async () => {
		const { target } = await mountCard({
			messages: [
				call([
					{
						type: "tool_use",
						id: "e1",
						name: "boundless_edit",
						input: {
							file_path: "src/a.ts",
							edits: [{ start: "3:ab12", end: "4:cd34", content: "const z = 9;" }],
						},
					},
				]),
			],
			resultsByToolUseId: { e1: { content: "Edited src/a.ts: applied 1 edit" } },
		});
		await dom.fire(target.querySelector(".tg-header") as Element, "click");
		expect(target.querySelector(".tr-stat")?.textContent?.replace(/\s+/g, " ").trim()).toBe(
			"+1 -2",
		);
		await dom.fire(target.querySelector(".tool-row-header") as Element, "click");
		const diff = target.querySelector("[data-edit-diff]") as HTMLElement;
		expect(diff.textContent).toContain("src/a.ts");
		expect(diff.textContent).toContain("@@ -3,2 +3,1 @@");
		expect(diff.textContent).toContain("const z = 9;");
		// The raw edits JSON row is gone.
		expect(target.querySelector(".ti-key")?.textContent ?? "").not.toBe("edits");
	});

	it("renders read results as line-numbered code", async () => {
		const { target } = await mountCard({
			messages: [
				call([{ type: "tool_use", id: "r1", name: "bms_read", input: { path: "/x/a.py" } }]),
			],
			resultsByToolUseId: { r1: { content: "7:ab12|x = 1\n8:cd34|y = 2" } },
		});
		await expandAll(target);
		await dom.settle(10);
		const block = target.querySelector("[data-code-lines]") as HTMLElement;
		expect(block.getAttribute("data-start-line")).toBe("7");
		expect(block.getAttribute("style")).toContain("counter-reset: code-line 6");
		expect(block.textContent).toContain("x = 1");
		expect(block.textContent).not.toContain("ab12");
		expect(block.querySelectorAll(".line").length).toBeGreaterThanOrEqual(2);
	});

	it("renders query TSV results as a capped table with expand", async () => {
		const rows = Array.from({ length: 30 }, (_, i) => `${i}\tname${i}`).join("\n");
		const { target } = await mountCard({
			messages: [call([{ type: "tool_use", id: "q1", name: "query", input: { sql: "SELECT" } }])],
			resultsByToolUseId: { q1: { content: `id\tname\n${rows}\n` } },
		});
		await expandAll(target);
		const table = target.querySelector("[data-result-table]") as HTMLElement;
		expect(table.querySelectorAll("th")).toHaveLength(2);
		expect(table.querySelectorAll("tbody tr")).toHaveLength(25);
		await dom.fire(table.querySelector(".rt-more") as Element, "click");
		expect(table.querySelectorAll("tbody tr")).toHaveLength(30);
	});

	async function mountQuery(content: string, metadata?: unknown) {
		const { target } = await mountCard({
			messages: [call([{ type: "tool_use", id: "q", name: "query", input: {} }])],
			resultsByToolUseId: { q: { content, metadata } },
		});
		await expandAll(target);
		return target;
	}

	it("renders stored cell types in mixed columns without changing full cell values", async () => {
		const multiline = "  first\tline\n\n<second>\n";
		const { text, metadata } = formatQueryTsv(
			["mixed\theader", "value"],
			[
				["007", multiline],
				[7, ""],
				[null, new Uint8Array([1, 255])],
			],
			{ rowCap: 1000 },
		);
		const target = await mountQuery(
			`${text}\n\n[duration: 0.001s]`,
			JSON.stringify({ [QUERY_RESULT_METADATA_KEY]: metadata }),
		);
		const cells = Array.from(target.querySelectorAll("td"));
		expect(cells.map((cell) => cell.dataset.queryType)).toEqual([
			"text",
			"text",
			"number",
			"text",
			"null",
			"blob",
		]);
		expect(cells.map((cell) => cell.querySelector(".rt-value")?.textContent)).toEqual([
			"007",
			multiline,
			"7",
			'""',
			"NULL",
			"1,255",
		]);
		expect(cells[0].querySelector(".rt-type")?.textContent).toBe("text");
		expect(cells[2].querySelector(".rt-type")?.textContent).toBe("number");
		expect(cells[0].classList.contains("rt-num")).toBe(false);
		expect(cells[2].classList.contains("rt-num")).toBe(true);
		expect(target.querySelector("th")?.textContent).toBe("mixed\theader");
		expect(target.textContent).toContain("1,000-row limit");
	});

	it.each([undefined, "{malformed"])(
		"shows untyped values without usable metadata (%s)",
		async (metadata) => {
			const target = await mountQuery("value\n007\n", metadata);
			expect(target.textContent).toContain("stored without type information");
			expect(target.querySelector("td")?.textContent).toBe("007");
			expect(target.querySelector("td.rt-num, .rt-type")).toBeNull();
		},
	);

	it.each([
		["value\tname\n007\ta\n", "no longer matches"],
		["value\tname\n007\n[output truncated at 1MB]\n", "cut its output at 1 MB"],
		[
			"value\tname\n007\n... [truncated 500 bytes from middle; tool result exceeded 262144-byte cap] ...\na\tb",
			"262,144-byte tool-result cap removed 500 bytes",
		],
	])("keeps cap notices and degrades to untyped rows (%s)", async (body, notice) => {
		const { metadata } = formatQueryTsv(["value", "name"], [[7, "original"]], { rowCap: 1000 });
		const target = await mountQuery(body, { [QUERY_RESULT_METADATA_KEY]: metadata });
		expect(target.textContent).toContain(notice);
		expect(target.textContent).toContain("Values are untyped");
		expect(target.textContent).toContain("1,000-row limit");
		expect(target.querySelector("td")?.textContent).toBe("007");
		expect(target.querySelector(".rt-type")).toBeNull();
	});

	it("retains raw text and warnings when no table survives", async () => {
		const target = await mountQuery("partial header\n[output truncated at 1MB]\n");
		expect(target.querySelector("table")).toBeNull();
		expect(target.querySelector("pre")?.textContent).toBe("partial header\n");
		expect(target.textContent).toContain("Values are untyped");
		expect(target.textContent).toContain("cut its output at 1 MB");
	});

	it("applies the stored types in the lazy offloaded query preview", async () => {
		const path = "/.tool-results/query-test.txt";
		const { text, metadata } = formatQueryTsv(["value"], [["foo\tbar\nbaz"]]);
		dom.route("GET", /\/api\/files\//, () => ({
			path,
			content: text,
			size_bytes: text.length,
			is_binary: 0,
		}));
		const before = dom.requests.filter((req) => req.path.startsWith("/api/files/")).length;
		const target = await mountQuery(
			`[Tool result offloaded: ${text.length} characters from "query"]\nThe full output was saved to: ${path}`,
			{ [QUERY_RESULT_METADATA_KEY]: metadata },
		);
		expect(dom.requests.filter((req) => req.path.startsWith("/api/files/")).length).toBe(before);
		await dom.fire(target.querySelector(".tr-offload-inspect") as Element, "click");
		await dom.settle(10);
		const dialog = dom.document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector('td[data-query-type="text"] .rt-value')?.textContent).toBe(
			"foo\tbar\nbaz",
		);
		await dom.fire(dialog?.querySelector(".close-btn") as Element, "click");
	});

	it("renders boundless_processes lists as a table and falls back for kill results", async () => {
		const list = JSON.stringify({
			total: 1,
			processes: [{ pid: 9, elapsed: "00:01", command: "sleep", args: "sleep 5" }],
		});
		const { target } = await mountCard({
			messages: [
				call([
					{ type: "tool_use", id: "p1", name: "boundless_processes", input: { action: "list" } },
					{ type: "tool_use", id: "p2", name: "boundless_processes", input: { action: "kill" } },
				]),
			],
			resultsByToolUseId: {
				p1: { content: list },
				p2: { content: "Sent SIGTERM to pid 9 (sleep)." },
			},
		});
		await expandAll(target);
		const p1 = target.querySelector('[data-tool-use-id="p1"]') as HTMLElement;
		expect(p1.querySelector("[data-result-table] td")?.textContent).toBe("9");
		const p2 = target.querySelector('[data-tool-use-id="p2"]') as HTMLElement;
		expect(p2.querySelector("[data-result-table]")).toBeNull();
		expect(p2.querySelector(".tr-output")?.textContent).toContain("SIGTERM");
	});
});

describe("ToolCallCard copy and search expansion (#631)", () => {
	it("copies the expanded tool result", async () => {
		const { target } = await mountCard({
			messages: [
				call([{ type: "tool_use", id: "c1", name: "bms_bash", input: { command: "ls" } }]),
			],
			resultsByToolUseId: {
				c1: { content: "Exit code: 0\nstdout:\nfile-a\nfile-b\n", exit_code: 0 },
			},
		});
		await expandAll(target);
		const btn = target.querySelector('.tr-result-actions button[aria-label="Copy tool output"]');
		expect(btn).not.toBeNull();
		await dom.fire(btn as Element, "click");
		await dom.settle(2);
		const clip = dom.window.navigator.clipboard as unknown as { writes: string[] };
		expect(clip.writes.at(-1)).toContain("file-a");
		expect(target.querySelector(".tr-result-actions button")?.getAttribute("aria-label")).toBe(
			"Copied",
		);
	});

	it("auto-expands the group and row holding the active search hit", async () => {
		const { target } = await mountCard({
			messages: [
				call([
					{ type: "tool_use", id: "s1", name: "bms_bash", input: { command: "echo a" } },
					{ type: "tool_use", id: "s2", name: "bms_bash", input: { command: "echo needle" } },
				]),
			],
			forceOpenToolIds: new Set(["s2"]),
			activeToolUseId: "s2",
		});
		expect(target.querySelector(".tg-header")?.getAttribute("aria-expanded")).toBe("true");
		const row = target.querySelector('[data-tool-use-id="s2"]') as HTMLElement;
		expect(row.classList.contains("tool-row-expanded")).toBe(true);
		expect(row.classList.contains("search-active")).toBe(true);
		expect(
			target.querySelector('[data-tool-use-id="s1"]')?.classList.contains("tool-row-expanded"),
		).toBe(false);
	});
});

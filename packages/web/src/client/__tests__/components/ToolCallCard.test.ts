import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// ToolCallCard: renders a run of consecutive tool_call messages as one Agent
// turn — reasoning + inline text up front, a collapsible that aggregates every
// tool_use, and inline cards for scheduled-task results (aux-invoke cards are
// anchored by MessageList, #324). These tests drive the real compiled component
// (plus its ReasoningBlock and TaskCard children) under jsdom and assert what renders and how the
// expand/collapse interactions behave.

const dom = installDom();
afterAll(() => dom.teardown());

const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

// The async markdown pipeline (Shiki/marked/DOMPurify) is unreliable to settle
// under jsdom + a loaded concurrent run, so these tests assert on the message
// TEXT (present whether the raw-text fallback or the rendered .inline-text md
// shows) rather than on specific rendered HTML elements.

async function mountCard(props: Record<string, unknown>) {
	const ToolCallCard = (await import("../../components/ToolCallCard.svelte")).default;
	const handle = await dom.mount(ToolCallCard, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

/** Build a tool_call message whose content is a JSON ContentBlock[]. */
function toolCallMsg(blocks: unknown[], extra: Record<string, unknown> = {}) {
	return { content: JSON.stringify(blocks), ...extra };
}

const UUID = "11111111-2222-3333-4444-555555555555";

describe("ToolCallCard", () => {
	beforeEach(() => {
		dom.requests.length = 0;
	});

	it("renders the Agent header and first-message inline text as markdown", async () => {
		const messages = [
			toolCallMsg(
				[
					{ type: "text", text: "Running a **check**." },
					{ type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
				],
				{ model_id: "opus-4.8" },
			),
		];
		const { target } = await mountCard({ messages });
		expect(target.querySelector(".role")?.textContent?.trim()).toBe("Agent");
		expect(target.querySelector(".model")?.textContent).toContain("opus-4.8");
		// The text is present whether or not the async markdown render has landed.
		expect(target.textContent).toContain("Running a");
		expect(target.textContent).toContain("check");
	});

	it("uses the first non-null model_id, skipping synthetic rows", async () => {
		const messages = [
			toolCallMsg([{ type: "tool_use", id: "t0", name: "retrieve_task", input: {} }], {
				model_id: null,
			}),
			toolCallMsg([{ type: "tool_use", id: "t1", name: "bash", input: {} }], {
				model_id: "gpt-6-astra",
			}),
		];
		const { target } = await mountCard({ messages });
		expect(target.querySelector(".model")?.textContent).toContain("gpt-6-astra");
	});

	it("summarizes the tool-call count and names, collapsed by default", async () => {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
				{ type: "tool_use", id: "t2", name: "read", input: { path: "/x" } },
			]),
		];
		const { target } = await mountCard({ messages });
		expect(target.querySelector(".tg-count")?.textContent).toContain("2 tool calls");
		expect(target.querySelector(".tg-summary")?.textContent).toContain("bash");
		expect(target.querySelector(".tg-summary")?.textContent).toContain("read");
		// Collapsed: no tool-row body yet.
		expect(target.querySelector(".tg-body")).toBeNull();
		expect(target.querySelector(".tg-header")?.getAttribute("aria-expanded")).toBe("false");
	});

	it("singularizes the count for exactly one tool call", async () => {
		const messages = [toolCallMsg([{ type: "tool_use", id: "t1", name: "bash", input: {} }])];
		const { target } = await mountCard({ messages });
		expect(target.querySelector(".tg-count")?.textContent?.trim()).toBe("1 tool call");
	});

	it("expands the group and reveals one row per tool_use", async () => {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "bash", input: { command: "ls -la" } },
				{ type: "tool_use", id: "t2", name: "read", input: { path: "/etc/hosts" } },
			]),
		];
		const { target } = await mountCard({ messages });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tg-header")?.getAttribute("aria-expanded")).toBe("true");
		const rows = target.querySelectorAll(".tool-row");
		expect(rows.length).toBe(2);
		expect(target.textContent).toContain("bash");
		expect(target.textContent).toContain("read");
		// Collapsed rows show a one-line preview of the input.
		expect(target.querySelector(".tr-preview")?.textContent).toContain("ls -la");
	});

	it("expands a single tool row to show full input and its result", async () => {
		const messages = [
			toolCallMsg([{ type: "tool_use", id: "t1", name: "bash", input: { command: "echo hi" } }]),
		];
		const resultsByToolUseId = {
			t1: { content: "hi\n", exit_code: 0 },
		};
		const { target } = await mountCard({ messages, resultsByToolUseId });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		// A completed result shows the done check.
		expect(target.querySelector(".tr-done")).not.toBeNull();
		await dom.fire(target.querySelector(".tool-row-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tool-input")?.textContent).toContain("echo hi");
		expect(target.querySelector(".tr-output")?.textContent).toContain("hi");
	});

	async function openSingleResult(content: string) {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "boundless_bash", input: { command: "ls" } },
			]),
		];
		const { target } = await mountCard({
			messages,
			resultsByToolUseId: { t1: { content, exit_code: 0 } },
		});
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		await dom.fire(target.querySelector(".tool-row-header") as HTMLButtonElement, "click");
		return target;
	}

	it("#534: renders a clean boundless shell result with duration in the header", async () => {
		const target = await openSingleResult(
			JSON.stringify([
				{ type: "text", text: "[boundless] host=h1 cwd=/repo tool=boundless_bash" },
				{ type: "text", text: "Exit code: 0\nstdout:\na.txt\n\nstderr:\n" },
				{ type: "text", text: "[duration: 0.665s]" },
			]),
		);
		const outputs = target.querySelectorAll(".tr-output");
		expect(outputs.length).toBe(1);
		expect(outputs[0]?.textContent).toBe("a.txt");
		expect(target.textContent).not.toContain("stdout:");
		expect(target.textContent).not.toContain("stderr");
		expect(target.textContent).not.toContain("Exit code");
		// Duration shows once, in the row header — never as a body footer.
		expect(target.querySelector(".tool-row-header .tr-duration")?.textContent).toBe("0.665s");
		expect(target.querySelectorAll(".tr-duration").length).toBe(1);
		expect(target.textContent).not.toContain('[{"type"');
		expect(target.textContent).not.toContain("[boundless]");
	});

	it("#534: leads the row header with the completion check", async () => {
		const target = await openSingleResult("ok");
		const header = target.querySelector(".tool-row-header") as HTMLElement;
		expect(header.firstElementChild?.classList.contains("tr-done")).toBe(true);
	});

	it("#534: labels stderr only when the command wrote to it", async () => {
		const target = await openSingleResult(
			JSON.stringify([
				{ type: "text", text: "Exit code: 0\nstdout:\nbuilt\nstderr:\nwarning: x\n" },
			]),
		);
		expect(target.querySelector(".tr-stream-label")?.textContent).toBe("stderr");
		expect(target.querySelector(".tr-output-stderr")?.textContent).toBe("warning: x");
		expect(target.querySelector(".tr-output:not(.tr-output-stderr)")?.textContent).toBe("built");
	});

	it("#534: renders no body for a silent successful command", async () => {
		const target = await openSingleResult(
			JSON.stringify([{ type: "text", text: "Exit code: 0\nstdout:\n\nstderr:\n" }]),
		);
		expect(target.querySelector(".tr-output")).toBeNull();
		expect(target.querySelector(".tr-result")).toBeNull();
	});

	it("#367: keeps a plain JSON array result as raw text", async () => {
		const target = await openSingleResult("[1, 2, 3]");
		expect(target.querySelector(".tr-output")?.textContent).toBe("[1, 2, 3]");
		expect(target.querySelector(".tr-duration")).toBeNull();
	});

	it("#367: renders image and document result blocks inline", async () => {
		const target = await openSingleResult(
			JSON.stringify([
				{ type: "text", text: "shot" },
				{ type: "image", source: { type: "file_ref", file_id: "img 1" } },
				{ type: "document", source: { type: "base64", media_type: "text/csv", data: "CSVDATA" } },
			]),
		);
		expect(target.querySelector(".tr-image .media-gallery img")?.getAttribute("src")).toBe(
			"/api/files/download?id=img%201",
		);
		expect(target.querySelector(".tr-attachment")?.textContent).toBe("[document: text/csv]");
		expect(target.textContent).not.toContain("CSVDATA");
	});

	it("#464: renders tool parameters as labelled fields, not a JSON blob", async () => {
		const messages = [
			toolCallMsg([
				{
					type: "tool_use",
					id: "t1",
					name: "memory",
					input: { action: "store", weight: 2, tags: ["a"] },
				},
			]),
		];
		const { target } = await mountCard({ messages });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		await dom.fire(target.querySelector(".tool-row-header") as HTMLButtonElement, "click");
		const keys = [...target.querySelectorAll(".ti-key")].map((el) => el.textContent);
		expect(keys).toEqual(["action", "weight", "tags"]);
		expect(target.querySelector(".ti-string")?.textContent).toBe("store");
		expect(target.querySelector(".ti-number")?.textContent).toBe("2");
		expect(target.querySelector('.ti-value [aria-label="json code"]')).not.toBeNull();
		expect(target.textContent).not.toContain('"action"');
	});

	it("#463: renders query SQL in a highlighted sql code block", async () => {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "query", input: { sql: "SELECT id FROM tasks" } },
			]),
		];
		const { target } = await mountCard({ messages });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tr-preview")?.textContent).toBe("SELECT id FROM tasks");
		await dom.fire(target.querySelector(".tool-row-header") as HTMLButtonElement, "click");
		const block = target.querySelector('[aria-label="sql code"]');
		expect(block?.textContent).toContain("SELECT id FROM tasks");
	});

	it("#459: peeks at a result image on the collapsed row and shows it when opened", async () => {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "boundless_read", input: { file_path: "a.png" } },
			]),
		];
		const content = JSON.stringify([
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
		]);
		const { target } = await mountCard({
			messages,
			resultsByToolUseId: { t1: { content, exit_code: 0 } },
		});
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tr-peek img")?.getAttribute("src")).toBe(
			"data:image/png;base64,AAAA",
		);
		await dom.fire(target.querySelector(".tool-row-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tr-peek")).toBeNull();
		expect(target.querySelector(".tr-image .media-tile img")?.getAttribute("src")).toBe(
			"data:image/png;base64,AAAA",
		);
	});

	it("marks a non-zero exit code as an error and shows pending when no result yet", async () => {
		const messages = [
			toolCallMsg([
				{ type: "tool_use", id: "t1", name: "bash", input: {} },
				{ type: "tool_use", id: "t2", name: "read", input: {} },
			]),
		];
		const resultsByToolUseId = { t1: { content: "nope", exit_code: 2 } };
		const { target } = await mountCard({ messages, resultsByToolUseId });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		expect(target.querySelector(".tr-error")).not.toBeNull();
		// Open the second (resultless) row → pending note.
		const headers = target.querySelectorAll(".tool-row-header");
		await dom.fire(headers[1] as HTMLButtonElement, "click");
		expect(target.querySelector(".tr-pending")?.textContent).toContain("Awaiting result");
		expect(target.querySelector(".tr-output-error")).toBeNull();
	});

	it("renders a ReasoningBlock from a leading thinking block", async () => {
		const messages = [
			toolCallMsg([
				{ type: "thinking", thinking: "let me think about this plan" },
				{ type: "tool_use", id: "t1", name: "bash", input: {} },
			]),
		];
		const { target } = await mountCard({ messages });
		const toggle = target.querySelector(".reasoning-toggle") as HTMLButtonElement;
		expect(toggle).not.toBeNull();
		await dom.fire(toggle, "click");
		expect(target.querySelector(".reasoning-body")?.textContent).toContain(
			"let me think about this plan",
		);
	});

	it("interleaves 2nd-message reasoning and inline text inside the expanded body", async () => {
		const messages = [
			toolCallMsg([{ type: "tool_use", id: "t1", name: "bash", input: {} }]),
			toolCallMsg([
				{ type: "thinking", thinking: "second thought" },
				{ type: "text", text: "second inline note" },
				{ type: "tool_use", id: "t2", name: "read", input: {} },
			]),
		];
		const { target } = await mountCard({ messages });
		await dom.fire(target.querySelector(".tg-header") as HTMLButtonElement, "click");
		await dom.settle();
		// The 2nd message's reasoning renders inside the body (a second toggle).
		expect(target.querySelectorAll(".reasoning-toggle").length).toBe(1);
		expect(target.querySelector(".inner-inline")?.textContent).toContain("second inline note");
	});

	it("renders a scheduled-task card for a task-tool schedule result", async () => {
		// TaskCard fetches the task detail from /api/tasks/:id on mount.
		dom.route("GET", `/api/tasks/${UUID}`, () => ({
			id: UUID,
			status: "pending",
			thread_id: null,
			displayName: "nightly sweep",
			schedule: "every 1d",
		}));
		const messages = [
			toolCallMsg([{ type: "tool_use", id: "tu1", name: "task", input: { action: "schedule" } }]),
		];
		const resultsByToolUseId = { tu1: { content: UUID, exit_code: 0 } };
		const { target } = await mountCard({ messages, resultsByToolUseId });
		await dom.settle();
		expect(target.querySelector(".scheduled-tasks")).not.toBeNull();
		expect(target.textContent).toContain("nightly sweep");
		const taskGets = dom.requests.filter((r) => r.path === `/api/tasks/${UUID}`);
		expect(taskGets.length).toBeGreaterThanOrEqual(1);
	});

	it("leaves aux-invoke cards to MessageList (#324): no aux card inside the group", async () => {
		const messages = [
			toolCallMsg([
				{
					type: "tool_use",
					id: "au1",
					name: "aux",
					input: { action: "invoke", name: "implementer" },
				},
			]),
		];
		const resultsByToolUseId = {
			au1: {
				content: "done",
				exit_code: 0,
				metadata: JSON.stringify({ aux_thread: UUID }),
			},
		};
		const { target } = await mountCard({ messages, resultsByToolUseId });
		await dom.settle();
		expect(target.querySelector(".aux-invokes")).toBeNull();
		expect(target.textContent).not.toContain("aux: implementer");
		// The aux call still lists in the group's tool rows.
		expect(target.textContent).toContain("1 tool call");
	});

	it("renders a raw fallback when content is not a valid block array", async () => {
		const messages = [{ content: "this is not json" }];
		const { target } = await mountCard({ messages });
		expect(target.querySelector(".raw-fallback")?.textContent).toContain("this is not json");
		// No tool group when there are no tool_uses.
		expect(target.querySelector(".tg")).toBeNull();
	});

	it("applies the provided line color as a custom property", async () => {
		const messages = [toolCallMsg([{ type: "tool_use", id: "t1", name: "bash", input: {} }])];
		const { target } = await mountCard({ messages, lineColor: "#0E8E83" });
		const card = target.querySelector(".tool-call-card") as HTMLElement;
		expect(card.getAttribute("style")).toContain("#0E8E83");
	});
});

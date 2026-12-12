import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// MessageBubble: header copy (#631) and standalone offloaded tool results (#629).

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

async function mountBubble(props: Record<string, unknown>) {
	const MessageBubble = (await import("../../components/MessageBubble.svelte")).default;
	const handle = await dom.mount(MessageBubble, props);
	unmounts.push(handle.unmount);
	return handle;
}

function clipboardWrites(): string[] {
	return (dom.window.navigator.clipboard as unknown as { writes: string[] }).writes;
}

describe("MessageBubble copy (#631)", () => {
	it("copies an assistant message's raw markdown", async () => {
		const { target } = await mountBubble({
			role: "assistant",
			content: "Use **bold** and `code`.",
		});
		const btn = target.querySelector('button[aria-label="Copy message"]') as HTMLButtonElement;
		expect(btn).not.toBeNull();
		await dom.fire(btn, "click");
		await dom.settle(2);
		expect(clipboardWrites().at(-1)).toBe("Use **bold** and `code`.");
		expect(target.querySelector(".copy-btn")?.getAttribute("aria-label")).toBe("Copied");
	});

	it("copies only text blocks of a block-array user message", async () => {
		const content = JSON.stringify([
			{ type: "text", text: "first" },
			{ type: "thinking", thinking: "hidden" },
			{ type: "text", text: "second" },
		]);
		const { target } = await mountBubble({ role: "user", content });
		await dom.fire(target.querySelector('button[aria-label="Copy message"]') as Element, "click");
		await dom.settle(2);
		expect(clipboardWrites().at(-1)).toBe("first\n\nsecond");
	});

	it("has no copy control on system rows", async () => {
		const { target } = await mountBubble({ role: "system", content: "note" });
		expect(target.querySelector(".copy-btn")).toBeNull();
	});
});

describe("MessageBubble offloaded tool_result (#629)", () => {
	const pointer = `[Tool result offloaded: 51234 characters from "boundless_bash"]
The full output was too large for the context window and has been saved to: /home/user/.tool-results/x.txt
Use bash to read or filter it, e.g.:
  wc -l /home/user/.tool-results/x.txt`;

	it("renders a summary and inspects the full output on click", async () => {
		dom.route("GET", /\/api\/files\//, () => ({
			path: "/home/user/.tool-results/x.txt",
			content: "ENTIRE LOG",
			size_bytes: 10,
			is_binary: 0,
		}));
		const { target } = await mountBubble({ role: "tool_result", content: pointer, exitCode: 0 });
		const row = target.querySelector(".tool-offload") as HTMLElement;
		expect(row.textContent).toContain("boundless_bash output offloaded");
		expect(row.textContent).toContain("51.2k chars");
		expect(target.querySelector(".tool-output")).toBeNull();
		expect(target.textContent).not.toContain("wc -l");
		await dom.fire(row.querySelector(".tool-offload-inspect") as Element, "click");
		await dom.settle(10);
		expect(dom.document.body.textContent).toContain("ENTIRE LOG");
		(dom.document.querySelector(".close-btn") as HTMLButtonElement).click();
		await dom.settle();
	});
});

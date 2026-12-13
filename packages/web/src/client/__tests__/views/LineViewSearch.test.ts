import { afterEach, describe, expect, it } from "bun:test";
import { client, wsEvents } from "../../lib/bound";
import { installDom } from "../harness/dom";

// LineView transcript search (#631) and live tool lifecycle wiring (#628).

const THREAD = "thread-search-1234567890";

let dom: ReturnType<typeof installDom> | null = null;
const unmounters: Array<() => void> = [];

function requireDom(): ReturnType<typeof installDom> {
	if (!dom) throw new Error("harness not mounted");
	return dom;
}

afterEach(() => {
	for (const unmount of unmounters.splice(0)) {
		try {
			unmount();
		} catch {
			/* already gone */
		}
	}
	client.disconnect();
	wsEvents.set([]);
	dom?.teardown();
	dom = null;
});

async function openSockets(): Promise<void> {
	const ctor = requireDom().window.WebSocket as unknown as {
		instances: Array<{ readyState: number; open: () => void }>;
	};
	for (let round = 0; round < 5; round++) {
		for (const ws of ctor.instances) if (ws.readyState === 0) ws.open();
		await requireDom().settle(1);
	}
}

function receive(frame: unknown): void {
	const ctor = requireDom().window.WebSocket as unknown as {
		instances: Array<{ readyState: number; receive: (d: unknown) => void }>;
	};
	for (const ws of ctor.instances) if (ws.readyState === 1) ws.receive(frame);
}

const toolCall = {
	id: "tc1",
	role: "tool_call",
	created_at: "2026-12-12T01:00:01.000Z",
	content: JSON.stringify([
		{ type: "tool_use", id: "t1", name: "bms_bash", input: { command: "echo first" } },
		{ type: "tool_use", id: "t2", name: "bms_bash", input: { command: "grep needle log" } },
	]),
};

async function mountView(messages: unknown[], active = false) {
	dom = installDom();
	dom.route("GET", new RegExp(`/api/threads/${THREAD}$`), () => ({
		id: THREAD,
		title: "Search",
		color: 2,
		model_hint: null,
		attachedSessionHosts: [],
	}));
	dom.route("GET", new RegExp(`/api/threads/${THREAD}/messages`), () => messages);
	dom.route("GET", new RegExp(`/api/threads/${THREAD}/status`), () => ({
		thread_id: THREAD,
		active,
		state: active ? "tool_call" : null,
		tokens: 0,
		model: null,
	}));
	dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
	const Component = (await import("../../views/LineView.svelte")).default;
	const mounted = await dom.mount(Component, { threadId: THREAD });
	unmounters.push(mounted.unmount);
	await openSockets();
	await dom.settle();
	return mounted;
}

async function keydown(target: EventTarget, init: Record<string, unknown>) {
	const d = requireDom();
	target.dispatchEvent(
		new d.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
	);
	await d.settle();
}

describe("LineView transcript search", () => {
	const messages = [
		{
			id: "u1",
			role: "user",
			content: "look for the needle",
			created_at: "2026-12-12T01:00:00.000Z",
		},
		toolCall,
		{
			id: "a1",
			role: "assistant",
			content: "No needle in the first file.",
			created_at: "2026-12-12T01:00:03.000Z",
		},
	];

	it("opens with Ctrl+F, counts hits, steps through them, and auto-expands tool rows", async () => {
		const { target } = await mountView(messages);
		const d = requireDom();
		await keydown(d.window, { key: "f", ctrlKey: true });
		const input = target.querySelector(".thread-search-input") as HTMLInputElement;
		expect(input).not.toBeNull();
		await d.type(input, "needle");
		await d.settle(5);
		// user msg, t2 input, assistant msg.
		expect(target.querySelector(".thread-search-count")?.textContent?.trim()).toBe("1 of 3");
		expect(
			target.querySelector('.turn-row.search-active[data-message-role="user"]'),
		).not.toBeNull();

		await keydown(input, { key: "Enter" });
		expect(target.querySelector(".thread-search-count")?.textContent?.trim()).toBe("2 of 3");
		const row = target.querySelector('[data-tool-use-id="t2"]') as HTMLElement;
		expect(row).not.toBeNull();
		expect(row.classList.contains("tool-row-expanded")).toBe(true);
		expect(row.classList.contains("search-active")).toBe(true);

		await keydown(input, { key: "Enter", shiftKey: true });
		expect(target.querySelector(".thread-search-count")?.textContent?.trim()).toBe("1 of 3");
		await d.fire(target.querySelector('button[aria-label="Previous match"]') as Element, "click");
		expect(target.querySelector(".thread-search-count")?.textContent?.trim()).toBe("3 of 3");

		await keydown(input, { key: "Escape" });
		expect(target.querySelector(".thread-search")).toBeNull();
		expect(target.querySelector(".search-hit")).toBeNull();
	});

	it("opens with / outside the composer but not while typing in it", async () => {
		const { target } = await mountView(messages);
		const d = requireDom();
		const composer = target.querySelector("textarea") as HTMLTextAreaElement;
		await keydown(composer, { key: "/" });
		expect(target.querySelector(".thread-search")).toBeNull();
		await keydown(d.document.body, { key: "/" });
		expect(target.querySelector(".thread-search")).not.toBeNull();
		await d.type(target.querySelector(".thread-search-input") as Element, "zebra");
		expect(target.querySelector(".thread-search-count")?.textContent?.trim()).toBe("No matches");
	});

	it("toggles from the header button", async () => {
		const { target } = await mountView(messages);
		const d = requireDom();
		await d.fire(target.querySelector(".search-toggle") as Element, "click");
		expect(target.querySelector(".thread-search")).not.toBeNull();
		await d.fire(target.querySelector(".search-toggle") as Element, "click");
		expect(target.querySelector(".thread-search")).toBeNull();
	});

	it("closes the search bar and prevents native find on a second Cmd/Ctrl+F", async () => {
		const { target } = await mountView(messages);
		const d = requireDom();

		await keydown(d.window, { key: "f", metaKey: true });
		const input = target.querySelector(".thread-search-input") as HTMLInputElement;
		expect(input).not.toBeNull();

		// Typing / inside the search input must not close it.
		const slashEvent = new d.window.KeyboardEvent("keydown", {
			key: "/",
			bubbles: true,
			cancelable: true,
		});
		input.dispatchEvent(slashEvent);
		await d.settle();
		expect(slashEvent.defaultPrevented).toBe(false);
		expect(target.querySelector(".thread-search")).not.toBeNull();

		// Pressing Cmd+F while the search input is focused closes the bar and suppresses native find.
		const secondCmdF = new d.window.KeyboardEvent("keydown", {
			key: "f",
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		input.dispatchEvent(secondCmdF);
		await d.settle();
		expect(secondCmdF.defaultPrevented).toBe(true);
		expect(target.querySelector(".thread-search")).toBeNull();

		// Same toggle when focus moved outside the search input.
		await keydown(d.window, { key: "f", ctrlKey: true });
		expect(target.querySelector(".thread-search")).not.toBeNull();
		const secondCtrlF = new d.window.KeyboardEvent("keydown", {
			key: "f",
			ctrlKey: true,
			bubbles: true,
			cancelable: true,
		});
		d.document.body.dispatchEvent(secondCtrlF);
		await d.settle();
		expect(secondCtrlF.defaultPrevented).toBe(true);
		expect(target.querySelector(".thread-search")).toBeNull();
	});
});

describe("LineView live tool lifecycle", () => {
	it("tracks a live tool_call, shows MCP progress, and settles on the result", async () => {
		const { target } = await mountView([], true);
		const d = requireDom();
		receive({ type: "message:created", data: { ...toolCall, thread_id: THREAD } });
		await d.settle(5);
		expect(target.querySelector('[data-live-tool-id="t1"]')).not.toBeNull();
		expect(target.querySelector(".tg-running")?.textContent).toContain("2 running");

		receive({
			type: "mcp:progress",
			thread_id: THREAD,
			tool: "bms_bash",
			progress: 1,
			total: 4,
			message: "step 1",
		});
		// Progress for another thread is ignored.
		receive({
			type: "mcp:progress",
			thread_id: "other",
			tool: "bms_bash",
			progress: 3,
			total: 4,
		});
		await d.settle(5);
		// Both calls run bms_bash; progress lands on the newest one (t2).
		expect(target.querySelector('[data-live-tool-id="t2"] .live-progress')?.textContent).toBe(
			"1/4 · step 1",
		);
		expect(target.querySelectorAll(".live-progress")).toHaveLength(1);
		expect(target.querySelector(".live-tail")).toBeNull();

		receive({
			type: "message:created",
			data: { id: "r1", role: "tool_result", tool_name: "t1", content: "ok", thread_id: THREAD },
		});
		await d.settle(5);
		expect(target.querySelector('[data-live-tool-id="t1"]')).toBeNull();
		expect(target.querySelector('[data-live-tool-id="t2"]')).not.toBeNull();

		// Going idle (cancel/error) tears the remaining live card down.
		receive({
			type: "thread:status",
			data: { thread_id: THREAD, active: false, state: null, tokens: 0, model: null },
		});
		await d.settle(5);
		expect(target.querySelector("[data-live-tool-id]")).toBeNull();
	});
});

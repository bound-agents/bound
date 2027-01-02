import { afterEach, describe, expect, it } from "bun:test";
import { client, wsEvents } from "../../lib/bound";
import { installDom } from "../harness/dom";

type Msg = {
	id: string;
	role: string;
	content: string;
	tool_name?: string | null;
	model_id?: string | null;
	created_at?: string;
	metadata?: string | null;
};

const thread = (over: Record<string, unknown> = {}) => ({
	id: "thread-abc-1234567890",
	title: "Planning",
	color: 3,
	model_hint: null,
	attachedSessionHosts: [],
	...over,
});

const status = (over: Record<string, unknown> = {}) => ({
	thread_id: "thread-abc-1234567890",
	active: false,
	state: null,
	detail: null,
	tokens: 0,
	model: null,
	...over,
});

/**
 * Drive every FakeWebSocket the client has opened into the OPEN state so that
 * `client.sendWsMessage` (used by subscribe/sendMessage/cancel wiring) actually
 * writes frames. The BoundClient is a module singleton that opens its socket in
 * `connectWebSocket()` during onMount; the fake never connects on its own.
 */
async function openSockets(dom: ReturnType<typeof installDom>): Promise<void> {
	const ctor = dom.window.WebSocket as unknown as {
		instances: Array<{ readyState: number; open: () => void }>;
	};
	// onMount connects the socket inside an async body (after awaiting getThread),
	// so the FakeWebSocket may appear a tick after mount resolves. Open across a
	// few settle rounds so a late-created socket still gets driven to OPEN.
	for (let round = 0; round < 5; round++) {
		for (const ws of ctor.instances) {
			if (ws.readyState === 0) ws.open();
		}
		await dom.settle(1);
	}
}

let dom: ReturnType<typeof installDom> | null = null;
// Components mounted this test; unmounted synchronously in afterEach while
// `document` still exists. The harness's own teardown unmounts asynchronously
// (`void svelte().then(unmount)`), which races global restoration and throws
// `document is not defined` out of svelte's event-handle cleanup — bun then
// attributes that stray rejection to whichever test runs next.
const unmounters: Array<() => void> = [];

/** Non-null accessor for the active harness (biome forbids `dom!`). */
function requireDom(): ReturnType<typeof installDom> {
	if (!dom) throw new Error("harness not mounted");
	return dom;
}

afterEach(() => {
	// Unmount this test's components before globals are restored.
	for (const unmount of unmounters.splice(0)) {
		try {
			unmount();
		} catch {
			/* already gone */
		}
	}
	// The BoundClient is a module singleton that retains its socket reference
	// across tests; disconnect so the next test's connectWebSocket() opens a
	// fresh FakeWebSocket (connect() early-returns while this.ws is non-null).
	client.disconnect();
	wsEvents.set([]);
	dom?.teardown();
	dom = null;
});

async function mountView(
	opts: {
		threadId?: string;
		from?: string;
		thread?: Record<string, unknown>;
		messages?: Msg[];
		status?: Record<string, unknown>;
		threadRoute?: () => unknown;
		/** Extra fake routes registered before mount. */
		routes?: (dom: ReturnType<typeof installDom>) => void;
	} = {},
) {
	const threadId = opts.threadId ?? "thread-abc-1234567890";
	dom = installDom();
	dom.route(
		"GET",
		new RegExp(`/api/threads/${threadId}$`),
		opts.threadRoute ?? (() => opts.thread ?? thread()),
	);
	dom.route("GET", new RegExp(`/api/threads/${threadId}/messages`), () => opts.messages ?? []);
	dom.route("GET", new RegExp(`/api/threads/${threadId}/status`), () => opts.status ?? status());
	// LineView mounts ModelSelector, which fetches /api/status/models on mount and
	// throws on a 404 (sortClusterModelsById spreads data.models). Give it the
	// real ModelsResponse shape so a child fetch never surfaces an unhandled
	// rejection during an unrelated assertion.
	dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
	opts.routes?.(dom);
	// MCP app host / instances aren't exercised here but the component touches
	// these stores; no route needed since it only reads module stores.
	const Component = (await import("../../views/LineView.svelte")).default;
	const mounted = await dom.mount(Component, { threadId, from: opts.from });
	await openSockets(dom);
	await dom.settle();
	return mounted;
}

describe("LineView", () => {
	it("loads the thread and renders header, title, and context fields", async () => {
		const { target } = await mountView({
			thread: thread({ title: "Planning session" }),
			messages: [
				{ id: "m1", role: "user", content: "Hello there", created_at: "2026-11-19T01:00:00.000Z" },
				{
					id: "m2",
					role: "assistant",
					content: "Hi!",
					model_id: "opus",
					created_at: "2026-11-19T01:00:05.000Z",
				},
				{
					id: "m3",
					role: "tool_call",
					content: "{}",
					tool_name: "read",
					created_at: "2026-11-19T01:00:06.000Z",
				},
			],
		});
		expect(target.textContent).toContain("Planning session");
		// Reference = thread.id.slice(0,10)
		expect(target.textContent).toContain("thread-abc");
		// Active model derived from most recent message with a model_id.
		expect(target.textContent).toContain("opus");
		// Messages count = 3, tool calls = 1.
		expect(target.querySelector(".fields")?.textContent).toContain("3");
		// A user turn exists.
		expect(target.textContent).toContain("Turns · 1");
		expect(target.textContent).toContain("Hello there");
	});

	it("shows the effort selector for the active reasoning model and follows a ModelSelector pick", async () => {
		const entry = (id: string, reasoning?: unknown) => ({
			logical_model: id,
			display_name: id.toUpperCase(),
			routes: [
				{ route_id: `s:p:${id}`, host_name: "h", provider: "p", health: "healthy", drained: false },
			],
			...(reasoning ? { reasoning } : {}),
		});
		const { target } = await mountView({
			thread: thread({ model_hint: "opus" }),
			routes: (d) => {
				d.route("GET", "/api/routing/models", () => ({
					models: [
						entry("opus", { supported: true, effort_values: ["low", "high"] }),
						entry("plain", { supported: false }),
					],
				}));
				d.route("GET", "/api/routing/cluster-defaults", () => ({
					roles: {},
					model_efforts: { opus: "high" },
				}));
			},
		});
		const d = requireDom();
		await d.settle();
		const effort = () =>
			target.querySelector(".input-meta .effort-selector select") as HTMLSelectElement | null;
		expect(effort()?.value).toBe("high");
		(target.querySelector("#model") as HTMLButtonElement).click();
		await d.settle();
		(target.querySelector('[role="option"][data-value="plain"]') as HTMLElement).click();
		await d.settle();
		expect(effort()).toBeNull();
	});

	it("shows the thread's model_hint in the header over an older message model", async () => {
		const { target } = await mountView({
			thread: thread({ model_hint: "gpt-6-astra" }),
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: "hi",
					model_id: "opus",
					created_at: "2026-11-19T01:00:05.000Z",
				},
			],
		});
		expect(target.querySelector(".fields")?.textContent).toContain("gpt-6-astra");
	});

	it("shows a running turn's live model in the header", async () => {
		const { target } = await mountView({
			status: status({ active: true, state: "thinking", model: "glm-5-3-flash" }),
			messages: [
				{
					id: "m1",
					role: "assistant",
					content: "hi",
					model_id: "opus",
					created_at: "2026-11-19T01:00:05.000Z",
				},
			],
		});
		expect(target.querySelector(".fields")?.textContent).toContain("glm-5-3-flash");
	});

	it("shows the loading placeholder until the thread resolves", async () => {
		dom = installDom();
		let release: (() => void) | null = null;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		dom.route("GET", /\/api\/threads\/[^/]+$/, async () => {
			await gate;
			return thread();
		});
		dom.route("GET", /\/messages/, () => []);
		dom.route("GET", /\/status/, () => status());
		const Component = (await import("../../views/LineView.svelte")).default;
		const { target } = await dom.mount(Component, { threadId: "thread-abc-1234567890" });
		expect(target.textContent).toContain("Loading thread…");
		// New Conversation title when no thread + no messages yet.
		expect(target.textContent).toContain("New Conversation");
		release?.();
		await dom.settle();
		expect(target.textContent).not.toContain("Loading thread…");
	});

	it("falls back to the default title when the thread has no title", async () => {
		const { target } = await mountView({
			thread: thread({ title: "" }),
			messages: [{ id: "m1", role: "user", content: "x" }],
		});
		expect(target.querySelector("h1.title")?.textContent).toBe("Conversation");
	});

	it("handles a failed thread load without crashing", async () => {
		dom = installDom();
		dom.route("GET", /\/api\/threads\/[^/]+$/, () => new Response("boom", { status: 500 }));
		dom.route("GET", /\/messages/, () => new Response("boom", { status: 500 }));
		dom.route("GET", /\/status/, () => new Response("boom", { status: 500 }));
		const Component = (await import("../../views/LineView.svelte")).default;
		const { target } = await dom.mount(Component, { threadId: "thread-abc-1234567890" });
		await dom.settle();
		// Thread never loaded → still loading placeholder, no throw.
		expect(target.textContent).toContain("Loading thread…");
	});

	it("renders the attached-session badge when hosts are present", async () => {
		const { target } = await mountView({
			thread: thread({ attachedSessionHosts: ["alpha", "beta", "gamma"] }),
		});
		const badge = target.querySelector(".session-badge");
		expect(badge).toBeTruthy();
		expect(badge?.getAttribute("title")).toBe("Attached sessions on alpha, beta, gamma");
		expect(target.querySelector(".session-host")?.textContent).toBe("alpha +2");
	});

	it("shows a single attached-session host without the +N suffix", async () => {
		const { target } = await mountView({ thread: thread({ attachedSessionHosts: ["solo"] }) });
		expect(target.querySelector(".session-host")?.textContent).toBe("solo");
		expect(target.querySelector(".session-badge")?.getAttribute("title")).toBe(
			"Attached session on solo",
		);
	});

	it("sends a message: records the send, clears input, and enters waiting", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const ws = dom?.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "do the thing");
		const dispatch = target.querySelector("button.dispatch") as HTMLButtonElement;
		expect(dispatch.disabled).toBe(false);
		await dom?.fire(dispatch, "click");
		// sendMessage writes to the WS socket.
		const sent = ws.instances.flatMap((i) => i.sent);
		const sendFrame = sent.map((s) => JSON.parse(s)).find((m) => m.type === "message:send");
		expect(sendFrame).toBeTruthy();
		expect(sendFrame.content).toBe("do the thing");
		// Input cleared.
		expect((target.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
	});

	it("does not send when the input is empty and there are no attachments", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const dispatch = target.querySelector("button.dispatch") as HTMLButtonElement;
		expect(dispatch.disabled).toBe(true);
		await dom?.fire(dispatch, "click");
		const ws = dom?.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		const sent = ws.instances.flatMap((i) => i.sent).map((s) => JSON.parse(s));
		expect(sent.find((m) => m.type === "message:send")).toBeFalsy();
	});

	it("sends on Enter but not on Shift+Enter", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "line one");
		// Shift+Enter: newline, no send.
		await dom?.fire(textarea, "keydown", { key: "Enter", shiftKey: true });
		const ws = dom?.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		let sent = ws.instances.flatMap((i) => i.sent).map((s) => JSON.parse(s));
		expect(sent.find((m) => m.type === "message:send")).toBeFalsy();
		// Plain Enter: send.
		await dom?.fire(textarea, "keydown", { key: "Enter" });
		sent = ws.instances.flatMap((i) => i.sent).map((s) => JSON.parse(s));
		expect(sent.find((m) => m.type === "message:send")).toBeTruthy();
	});

	it("stages files via the attach input and stages pasted images", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const fileInput = target.querySelector(
			"input.file-input, input[type=file]",
		) as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await dom?.fire(fileInput, "change");
		expect(target.textContent).toContain("1 attachment staged");

		// Paste an image → staged as attachment 2.
		const img = new File(["img"], "p.png", { type: "image/png" });
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(pasteEvent, "clipboardData", {
			value: { files: [img] },
			configurable: true,
		});
		textarea.dispatchEvent(pasteEvent);
		await dom?.settle();
		expect(target.textContent).toContain("2 attachments staged");
	});

	it("uploads staged files on send and clears status", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		dom?.route("POST", "/api/files/upload", () => ({ id: "file-1" }));
		const fileInput = target.querySelector("input[type=file]") as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await dom?.fire(fileInput, "change");
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "with attachment");
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		await dom?.settle();
		const upload = dom?.requests.find(
			(r) => r.method === "POST" && r.path.startsWith("/api/files/upload"),
		);
		expect(upload).toBeTruthy();
		const ws = dom?.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		const sendFrame = ws.instances
			.flatMap((i) => i.sent)
			.map((s) => JSON.parse(s))
			.find((m) => m.type === "message:send");
		expect(sendFrame.file_ids).toEqual(["file-1"]);
		expect(target.textContent).not.toContain("staged");
	});

	it("keeps the draft and attachment when Enter is pressed before the socket opens", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const harness = requireDom();
		client.disconnect();
		client.connect(); // FakeWebSocket remains CONNECTING until openSockets drives it.
		harness.route("POST", "/api/files/upload", () => ({ id: "file-1" }));
		const fileInput = target.querySelector("input[type=file]") as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await harness.fire(fileInput, "change");
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await harness.type(textarea, "keep me");
		const ws = harness.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		const sendFrames = () =>
			ws.instances
				.flatMap((i) => i.sent.map((s) => JSON.parse(s)))
				.filter((m) => m.type === "message:send");

		await harness.fire(textarea, "keydown", { key: "Enter" });
		await harness.settle();
		expect(textarea.value).toBe("keep me");
		expect(target.textContent).toContain("1 attachment staged");
		expect(target.querySelector(".send-error")?.textContent).toContain("Try again");
		expect(target.querySelector(".thinking-row")).toBeNull();
		expect(sendFrames()).toEqual([]);

		await openSockets(harness);
		expect(sendFrames()).toEqual([]);
		await harness.fire(textarea, "keydown", { key: "Enter" });
		await harness.settle();
		expect(sendFrames()).toEqual([
			expect.objectContaining({ content: "keep me", file_ids: ["file-1"] }),
		]);
		expect(textarea.value).toBe("");
		expect(target.textContent).not.toContain("attachment staged");
		expect(target.querySelector(".send-error")).toBeNull();
		expect(target.querySelector(".thinking-row")).not.toBeNull();
	});

	it("aborts the send when the upload fails, keeping text and showing an error", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		dom?.route("POST", "/api/files/upload", () => new Response("no", { status: 500 }));
		const fileInput = target.querySelector("input[type=file]") as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await dom?.fire(fileInput, "change");
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "keep me");
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		await dom?.settle();
		expect(target.textContent).toContain("Upload failed — message not sent");
		const ws = dom?.window.WebSocket as unknown as { instances: Array<{ sent: string[] }> };
		const sendFrame = ws.instances
			.flatMap((i) => i.sent)
			.map((s) => JSON.parse(s))
			.find((m) => m.type === "message:send");
		expect(sendFrame).toBeFalsy();
		expect((target.querySelector("textarea") as HTMLTextAreaElement).value).toBe("keep me");
	});

	it("navigates back using the `from` prop", async () => {
		const { target } = await mountView({ thread: thread(), from: "/depot/files" });
		const back = target.querySelector("button.back-btn") as HTMLButtonElement;
		await dom?.fire(back, "click");
		expect(dom?.window.location.hash).toBe("#/depot/files");
	});

	it("navigates back to root when `from` is absent", async () => {
		const { target } = await mountView({ thread: thread() });
		await dom?.fire(target.querySelector("button.back-btn") as Element, "click");
		expect(dom?.window.location.hash).toBe("#/");
	});

	it("toggles the right panel between Context and Debugger", async () => {
		const { target } = await mountView({ thread: thread() });
		const buttons = Array.from(
			target.querySelectorAll(".panel-toggle button"),
		) as HTMLButtonElement[];
		const [ctxBtn, dbgBtn] = buttons;
		expect(ctxBtn.classList.contains("active")).toBe(true);
		await dom?.fire(dbgBtn, "click");
		expect(dbgBtn.classList.contains("active")).toBe(true);
		expect(ctxBtn.classList.contains("active")).toBe(false);
		// Context pane fields gone.
		expect(target.querySelector(".context-pane")).toBeFalsy();
		await dom?.fire(ctxBtn, "click");
		expect(target.querySelector(".context-pane")).toBeTruthy();
	});

	it("reflects an active agent status from the WS thread:status event", async () => {
		const { target } = await mountView({
			thread: thread(),
			status: status({ active: true, state: "tool_call" }),
		});
		// onMount reads /status once → active true, state tool_call.
		expect(target.textContent).toContain("Using tool…");
		expect(target.querySelector(".fields")?.textContent).toContain("Live");
		// A Cancel button appears while active.
		const cancel = Array.from(target.querySelectorAll("button")).find(
			(b) => b.textContent?.trim() === "Cancel",
		);
		expect(cancel).toBeTruthy();
	});

	it("cancels the agent when Cancel is clicked", async () => {
		const { target } = await mountView({
			thread: thread(),
			status: status({ active: true, state: "thinking" }),
		});
		let cancelHit = false;
		dom?.route("POST", /\/api\/status\/cancel\//, () => {
			cancelHit = true;
			return { cancelled: true };
		});
		expect(target.textContent).toContain("Thinking…");
		const cancel = Array.from(target.querySelectorAll("button")).find(
			(b) => b.textContent?.trim() === "Cancel",
		) as HTMLButtonElement;
		await dom?.fire(cancel, "click");
		await dom?.settle();
		expect(cancelHit).toBe(true);
	});

	it("says so when a cancel stopped no run, and keeps the staged attachment status (#987)", async () => {
		const { target } = await mountView({
			thread: thread(),
			status: status({ active: true, state: "thinking" }),
		});
		dom?.route("POST", /\/api\/status\/cancel\//, () => ({ cancelled: true, run_stopped: false }));
		const cancel = Array.from(target.querySelectorAll("button")).find(
			(b) => b.textContent?.trim() === "Cancel",
		) as HTMLButtonElement;
		const fileInput = target.querySelector("input[type=file]") as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await dom?.fire(fileInput, "change");
		await dom?.fire(cancel, "click");
		await dom?.settle();
		expect(target.textContent).toContain("No run was stopped on this host");
		expect(target.textContent).toContain("1 attachment staged");

		dom?.route("POST", /\/api\/status\/cancel\//, () => ({ cancelled: true, run_stopped: true }));
		await dom?.fire(cancel, "click");
		await dom?.settle();
		expect(target.textContent).not.toContain("No run was stopped");
	});

	it("shows at once that the stop was sent, and takes no second press until it is answered (#1077)", async () => {
		const { target } = await mountView({
			thread: thread(),
			status: status({ active: true, state: "thinking" }),
		});
		let hits = 0;
		let answer: (value: unknown) => void = () => {};
		dom?.route("POST", /\/api\/status\/cancel\//, () => {
			hits++;
			return new Promise((resolve) => {
				answer = resolve;
			});
		});
		const cancel = Array.from(target.querySelectorAll("button")).find(
			(b) => b.textContent?.trim() === "Cancel",
		) as HTMLButtonElement;
		await dom?.fire(cancel, "click");
		await dom?.settle();
		expect(target.textContent).toContain("Stop sent. Waiting for the hosts to answer…");
		expect(cancel.disabled).toBe(true);
		await dom?.fire(cancel, "click");
		expect(hits).toBe(1);
		answer({ cancelled: true, run_stopped: true, stopped: ["run"] });
		await dom?.settle();
		expect(target.textContent).not.toContain("Stop sent");
		expect(cancel.disabled).toBe(false);
	});

	it("jumps to a turn when a turn-stop is clicked", async () => {
		const { target } = await mountView({
			thread: thread(),
			messages: [
				{
					id: "u1",
					role: "user",
					content: "first question",
					created_at: "2026-11-19T01:00:00.000Z",
				},
				{ id: "a1", role: "assistant", content: "answer" },
				{
					id: "u2",
					role: "user",
					content: "second question",
					created_at: "2026-11-19T02:00:00.000Z",
				},
			],
		});
		expect(target.textContent).toContain("Turns · 2");
		const stops = target.querySelectorAll("button.turn-stop");
		expect(stops.length).toBe(2);
		// Current (last) turn has the current modifier.
		expect(stops[1].querySelector(".turn-dot-current")).toBeTruthy();
		// Clicking doesn't throw (scrollToTurn sets scrollRequest).
		await dom?.fire(stops[0] as Element, "click");
		expect(target.textContent).toContain("first question");
	});

	it("truncates a long turn preview with an ellipsis", async () => {
		const long = "x".repeat(120);
		const { target } = await mountView({
			thread: thread(),
			messages: [{ id: "u1", role: "user", content: long, created_at: "2026-11-19T01:00:00.000Z" }],
		});
		const preview = target.querySelector(".turn-preview")?.textContent ?? "";
		expect(preview.endsWith("…")).toBe(true);
		expect(preview.length).toBeLessThan(long.length);
	});
});

describe("LineView — agent names (#339)", () => {
	const auxMessages: Msg[] = [
		{
			id: "u1",
			role: "user",
			content: "review this",
			created_at: "2026-11-19T01:00:00.000Z",
			metadata: JSON.stringify({ sender_role: "main" }),
		},
		{ id: "a1", role: "assistant", content: "looks fine", created_at: "2026-11-19T01:00:05.000Z" },
	];
	const roleOf = (target: HTMLElement, id: string) =>
		target.querySelector(`[data-message-id="${id}"] .role`)?.textContent?.trim();

	it("labels main-agent rows and aux assistant rows from the thread detail", async () => {
		const { target } = await mountView({
			thread: thread({ agentName: "Polaris", auxAgentName: "reviewer", userDisplayName: "Kara" }),
			messages: auxMessages,
		});
		expect(roleOf(target, "u1")).toBe("Polaris");
		expect(roleOf(target, "a1")).toBe("reviewer");
	});

	it("labels assistant rows with the main-agent name in a main thread", async () => {
		const { target } = await mountView({
			thread: thread({ agentName: "Polaris", auxAgentName: null }),
			messages: auxMessages.slice(1),
		});
		expect(roleOf(target, "a1")).toBe("Polaris");
	});

	it("falls back to the default labels when no names are set", async () => {
		const { target } = await mountView({ thread: thread(), messages: auxMessages });
		expect(roleOf(target, "u1")).toBe("agent");
		expect(roleOf(target, "a1")).toBe("Agent");
	});
});

describe("LineView — live WS events and polling", () => {
	/** Deliver a server frame through the client's open FakeWebSocket. */
	function receive(d: ReturnType<typeof installDom>, frame: unknown): void {
		const ctor = d.window.WebSocket as unknown as {
			instances: Array<{ readyState: number; receive: (f: unknown) => void }>;
		};
		for (const ws of ctor.instances) {
			if (ws.readyState === 1) ws.receive(frame);
		}
	}

	it("appends a live message:created frame for this thread", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "live-1",
				role: "assistant",
				content: "Live answer",
				created_at: "2026-11-19T03:00:00.000Z",
			},
		});
		await dom?.settle();
		expect(target.querySelector(".fields")?.textContent).toContain("1");
	});

	it("ignores a message:created frame for a different thread", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		receive(requireDom(), {
			type: "message:created",
			data: { thread_id: "some-other-thread", id: "x", role: "assistant", content: "nope" },
		});
		await dom?.settle();
		expect(target.querySelector(".fields")?.textContent).toContain("0");
	});

	it("renders a live aux card with an open-line link on aux:started, no ribbon (#324)", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		receive(requireDom(), {
			type: "aux:started",
			data: {
				thread_id: "aux-thread-1",
				parent_thread_id: "thread-abc-1234567890",
				agent_name: "implementer",
				call_id: "call-aux-1",
			},
		});
		await dom?.settle();
		const card = target.querySelector('[data-aux-call-id="call-aux-1"]');
		expect(card).not.toBeNull();
		expect(card?.textContent).toContain("aux: implementer");
		expect(card?.querySelector(".tl-open")).not.toBeNull();
		expect(target.querySelector(".aux-running")).toBeNull();
		expect(target.textContent).not.toContain("aux: implementer running");
		receive(requireDom(), {
			type: "aux:completed",
			data: {
				thread_id: "aux-thread-1",
				parent_thread_id: "thread-abc-1234567890",
				call_id: "call-aux-1",
			},
		});
		await dom?.settle();
		const completedCard = target.querySelector('[data-aux-call-id="call-aux-1"]');
		expect(completedCard).not.toBeNull();
		expect(completedCard?.textContent).toContain("Completed");
		// Once the parent loop persists the invoking tool_call row, the pending card yields to it (#352).
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "persisted-aux-1",
				role: "tool_call",
				content: JSON.stringify([
					{
						type: "tool_use",
						id: "call-aux-1",
						name: "aux",
						input: { action: "invoke", name: "implementer", instructions: "work" },
					},
				]),
				created_at: "2026-11-19T03:00:01.000Z",
			},
		});
		await dom?.settle();
		expect(target.querySelector('[data-aux-call-id="call-aux-1"]')).not.toBeNull();
		expect(target.querySelectorAll('[data-aux-call-id="call-aux-1"]')).toHaveLength(1);
	});

	it("renders nothing for an aux:started without call_id (older server)", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		receive(requireDom(), {
			type: "aux:started",
			data: {
				thread_id: "aux-thread-1",
				parent_thread_id: "thread-abc-1234567890",
				agent_name: "implementer",
			},
		});
		await dom?.settle();
		expect(target.querySelector("[data-aux-call-id]")).toBeNull();
		expect(target.textContent).not.toContain("aux: implementer");
	});

	it("ignores aux events for a different parent thread", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		receive(requireDom(), {
			type: "aux:started",
			data: {
				thread_id: "aux-x",
				parent_thread_id: "other-parent",
				agent_name: "x",
				call_id: "call-x",
			},
		});
		await dom?.settle();
		expect(target.querySelector("[data-aux-call-id]")).toBeNull();
	});

	describe("aux:active subscribe snapshot (#1063)", () => {
		const PARENT = "thread-abc-1234567890";
		const run = {
			thread_id: "aux-thread-1",
			parent_thread_id: PARENT,
			agent_name: "implementer",
			call_id: "call-aux-1",
		};

		async function startRunningCard(): Promise<HTMLElement> {
			const { target } = await mountView({ thread: thread(), messages: [] });
			receive(requireDom(), { type: "aux:started", data: run });
			await dom?.settle();
			expect(target.querySelectorAll('[data-aux-call-id="call-aux-1"]')).toHaveLength(1);
			return target;
		}

		it("clears a running card on reconnect to a restarted server", async () => {
			const target = await startRunningCard();
			// A restarted daemon has no runs in memory: it replays nothing but the empty set.
			receive(requireDom(), {
				type: "thread:status",
				...status({ active: false }),
			});
			receive(requireDom(), { type: "aux:active", thread_id: PARENT, runs: [] });
			await dom?.settle();
			expect(target.querySelector('[data-aux-call-id="call-aux-1"]')).toBeNull();
		});

		it("clears a running card whose aux:completed was missed across a reconnect", async () => {
			const target = await startRunningCard();
			// The run finished while the socket was down; the snapshot names only a newer run.
			const other = {
				...run,
				thread_id: "aux-thread-2",
				call_id: "call-aux-2",
				agent_name: "scout",
			};
			receive(requireDom(), { type: "aux:started", data: other });
			receive(requireDom(), { type: "aux:active", thread_id: PARENT, runs: [other] });
			await dom?.settle();
			expect(target.querySelector('[data-aux-call-id="call-aux-1"]')).toBeNull();
			expect(target.querySelectorAll('[data-aux-call-id="call-aux-2"]')).toHaveLength(1);
		});

		it("keeps a still-active card without a duplicate on reconnect", async () => {
			const target = await startRunningCard();
			// Reconnect replay: aux:started again, then the snapshot naming it.
			receive(requireDom(), { type: "aux:started", data: run });
			receive(requireDom(), { type: "aux:active", thread_id: PARENT, runs: [run] });
			await dom?.settle();
			expect(target.querySelectorAll('[data-aux-call-id="call-aux-1"]')).toHaveLength(1);
		});

		it("ignores a snapshot for a different thread", async () => {
			const target = await startRunningCard();
			receive(requireDom(), { type: "aux:active", thread_id: "other-parent", runs: [] });
			await dom?.settle();
			expect(target.querySelectorAll('[data-aux-call-id="call-aux-1"]')).toHaveLength(1);
		});
	});

	it("renders streaming text in the thinking row while the agent is active", async () => {
		// streamingText is shown by MessageList only inside the `waiting ||
		// isAgentActive` thinking row; drive the agent active via status first.
		const { target } = await mountView({
			thread: thread(),
			messages: [],
			status: status({ active: true, state: "thinking" }),
		});
		receive(requireDom(), {
			type: "stream:chunk",
			thread_id: "thread-abc-1234567890",
			chunk: { type: "text", content: "Hello " },
		});
		receive(requireDom(), {
			type: "stream:chunk",
			thread_id: "thread-abc-1234567890",
			chunk: { type: "text", content: "world" },
		});
		await dom?.settle();
		expect(target.textContent).toContain("Hello world");
	});

	it("ignores stream chunks for a different thread", async () => {
		const { target } = await mountView({
			thread: thread(),
			messages: [],
			status: status({ active: true, state: "thinking" }),
		});
		receive(requireDom(), {
			type: "stream:chunk",
			thread_id: "some-other-thread",
			chunk: { type: "text", content: "leak" },
		});
		await dom?.settle();
		expect(target.textContent).not.toContain("leak");
	});

	it("clears streaming text when an agent message:created lands", async () => {
		const { target } = await mountView({
			thread: thread(),
			messages: [],
			status: status({ active: true, state: "thinking" }),
		});
		receive(requireDom(), {
			type: "stream:chunk",
			thread_id: "thread-abc-1234567890",
			chunk: { type: "text", content: "partial stream" },
		});
		await dom?.settle();
		expect(target.textContent).toContain("partial stream");
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "final-1",
				role: "assistant",
				content: "final persisted",
			},
		});
		await dom?.settle();
		expect(target.textContent).not.toContain("partial stream");
	});

	it("streams a live tool-call preview and clears it when the tool_call row lands", async () => {
		const { target } = await mountView({
			thread: thread(),
			messages: [],
			status: status({ active: true, state: "thinking" }),
		});
		const chunk = (c: Record<string, unknown>) =>
			receive(requireDom(), { type: "stream:chunk", thread_id: "thread-abc-1234567890", chunk: c });
		chunk({ type: "tool_use_start", id: "call-1", name: "boundless_write" });
		chunk({
			type: "tool_use_args",
			id: "call-1",
			partial_json: '{"path":"src/a.ts","content":"hel',
		});
		await dom?.settle();
		const row = target.querySelector('[data-streaming-tool-id="call-1"]');
		expect(row?.textContent).toContain("boundless_write");
		expect(row?.textContent).toContain("src/a.ts");
		expect(row?.textContent).toContain("hel");
		expect(row?.textContent).not.toContain('"path"');
		chunk({ type: "tool_use_args", id: "call-1", partial_json: 'lo"}' });
		chunk({ type: "tool_use_end", id: "call-1" });
		await dom?.settle();
		expect(target.querySelector('[data-streaming-tool-id="call-1"]')?.textContent).toContain(
			"hello",
		);
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "tc-1",
				role: "tool_call",
				content: JSON.stringify([
					{ type: "tool_use", id: "call-1", name: "boundless_write", input: {} },
				]),
			},
		});
		await dom?.settle();
		expect(target.querySelector("[data-streaming-tool-id]")).toBeNull();
	});

	it("clears streaming tool-call previews when the agent goes idle", async () => {
		const { target } = await mountView({
			thread: thread(),
			messages: [],
			status: status({ active: true, state: "thinking" }),
		});
		receive(requireDom(), {
			type: "stream:chunk",
			thread_id: "thread-abc-1234567890",
			chunk: { type: "tool_use_start", id: "call-2", name: "bash" },
		});
		await dom?.settle();
		expect(target.querySelector('[data-streaming-tool-id="call-2"]')).not.toBeNull();
		receive(requireDom(), {
			type: "thread:status",
			thread_id: "thread-abc-1234567890",
			active: false,
			state: null,
		});
		await dom?.settle();
		expect(target.querySelector("[data-streaming-tool-id]")).toBeNull();
	});

	it("clears the waiting indicator when an assistant message:created arrives", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		// Enter the waiting state by sending; server echoes user + assistant message:created.
		await dom?.type(target.querySelector("textarea") as Element, "hi");
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "u1",
				role: "user",
				content: "hi",
			},
		});
		// User echo alone does not clear waiting; assistant message:created clears it (shouldClearWaiting).
		receive(requireDom(), {
			type: "message:created",
			data: {
				thread_id: "thread-abc-1234567890",
				id: "a1",
				role: "assistant",
				content: "done",
			},
		});
		await dom?.settle();
		// The sent message and the live assistant message are both kept (merge by id).
		expect(target.querySelector(".fields")?.textContent).toContain("Messages 2");
		expect(target.querySelector(".wait-indicator, .waiting")).toBeNull();
	});

	// --- Thread model chip + per-turn provenance wiring (§9.1) ---

	it("mounts the thread model chip in the header with the active model's display name", async () => {
		dom = null;
		const mountPromise = (async () => {
			const mounted = await mountView({
				thread: thread(),
				messages: [
					{
						id: "a1",
						role: "assistant",
						content: "hi",
						// A turn's model_id is the serving BACKEND id, never the logical key.
						model_id: "zai-glm-5.3-flash",
						created_at: "2026-11-19T01:00:05.000Z",
					},
				],
			});
			return mounted;
		})();
		// mountView installs the DOM synchronously before its first await, so the
		// routing route can be registered before LineView's onMount fetch lands.
		requireDom().route("GET", "/api/routing/models", () => ({
			models: [
				{
					logical_model: "glm-5.3-flash",
					display_name: "GLM-5.3 Flash",
					route_order: null,
					fallback_policy: {},
					routes: [
						{
							route_id: "site-msi:zai:zai-glm-5.3-flash",
							site_id: "site-msi",
							host_name: "MSI",
							provider: "zai",
							display_name: "GLM-5.3 Flash",
							drained: false,
							health: "healthy",
						},
					],
					stale_routes: [],
				},
			],
		}));
		const { target } = await mountPromise;
		await requireDom().settle();
		const chip = target.querySelector(".chip");
		expect(chip).not.toBeNull();
		expect(chip?.querySelector(".name")?.textContent).toBe("GLM-5.3 Flash");
		expect(target.textContent ?? "").not.toContain("zai-glm-5.3-flash");
	});

	it("fetches provenance and annotates a substituted turn in the message header", async () => {
		const threadId = "thread-abc-1234567890";
		dom = installDom();
		dom.route("GET", new RegExp(`/api/threads/${threadId}$`), () => thread());
		dom.route("GET", new RegExp(`/api/threads/${threadId}/messages`), () => [
			{
				id: "a1",
				role: "assistant",
				content: "answer",
				model_id: "gpt-5.6-sol",
				created_at: "2026-11-19T01:00:05.000Z",
			},
		]);
		dom.route("GET", new RegExp(`/api/threads/${threadId}/status`), () => status());
		dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
		// The provenance endpoint the view calls on mount (client.getThreadProvenance).
		dom.route("GET", new RegExp(`/api/threads/${threadId}/provenance`), () => ({
			turns: [
				{
					id: "turn-1",
					created_at: "2026-11-19T01:00:00.000Z",
					model_id: "gpt-5.6-sol",
					route_id: "site-hub:codex:sol",
					substituted_from: "opus-4.8",
					status: "ok",
					cost_usd: 0.5,
					attempts: null,
				},
			],
		}));
		const Component = (await import("../../views/LineView.svelte")).default;
		const { target } = await dom.mount(Component, { threadId });
		await openSockets(dom);
		await dom.settle();
		// No per-message footer; the substitution shows as a quiet header note.
		expect(target.querySelector('[data-message-id="a1"] .provenance')).toBeNull();
		const note = target.querySelector('[data-message-id="a1"] .model-note');
		expect(note?.textContent).toBe("\u00b7 fallback from opus-4.8");
	});

	it("keeps the substitution chip and original model when an open turn follows (#1087)", async () => {
		const threadId = "thread-abc-1234567890";
		dom = installDom();
		dom.route("GET", new RegExp(`/api/threads/${threadId}$`), () => thread());
		dom.route("GET", new RegExp(`/api/threads/${threadId}/messages`), () => [
			{
				id: "a1",
				role: "assistant",
				content: "answer",
				model_id: "gpt-5.6-sol",
				created_at: "2026-11-19T01:00:05.000Z",
			},
		]);
		dom.route("GET", new RegExp(`/api/threads/${threadId}/status`), () => status());
		dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
		dom.route("GET", new RegExp(`/api/threads/${threadId}/provenance`), () => ({
			turns: [
				{
					id: "turn-1",
					created_at: "2026-11-19T01:00:00.000Z",
					model_id: "gpt-5.6-sol",
					route_id: "site-hub:codex:sol",
					substituted_from: "opus-4.8",
					status: "ok",
					cost_usd: 0.5,
					attempts: null,
				},
				{
					id: "turn-2",
					created_at: "2026-11-19T01:05:00.000Z",
					model_id: "gpt-5.6-sol",
					route_id: "site-hub:codex:sol",
					substituted_from: null,
					status: "open",
					cost_usd: null,
					attempts: null,
				},
			],
		}));
		const Component = (await import("../../views/LineView.svelte")).default;
		const { target } = await dom.mount(Component, { threadId });
		await openSockets(dom);
		await dom.settle();
		const chip = target.querySelector(".chip");
		expect(chip?.querySelector(".name")?.textContent).toBe("opus-4.8");
		expect(chip?.querySelector(".sub")?.textContent).toContain("gpt-5.6-sol");
		expect(chip?.querySelector(".via")).not.toBeNull();
	});

	// --- Live `llm:fallback` substitution notice lifetime (#391) ---

	const normalTurn = (id: string, created_at: string) => ({
		id,
		created_at,
		model_id: "opus-4.8",
		route_id: "site-hub:bedrock:opus",
		substituted_from: null,
		status: "ok",
		cost_usd: 0.1,
		attempts: null,
	});

	async function mountWithProvenance(provenance: () => unknown) {
		const threadId = "thread-abc-1234567890";
		dom = installDom();
		dom.route("GET", new RegExp(`/api/threads/${threadId}$`), () => thread());
		dom.route("GET", new RegExp(`/api/threads/${threadId}/messages`), () => []);
		dom.route("GET", new RegExp(`/api/threads/${threadId}/status`), () => status());
		dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
		dom.route("GET", new RegExp(`/api/threads/${threadId}/provenance`), provenance);
		const Component = (await import("../../views/LineView.svelte")).default;
		const mounted = await dom.mount(Component, { threadId });
		await openSockets(dom);
		await dom.settle();
		return mounted;
	}

	const fallbackFrame = {
		type: "llm:fallback",
		data: {
			thread_id: "thread-abc-1234567890",
			refused_model: "opus-4.8",
			substitute_model: "gpt-5.6-sol",
			credit_redeemed: false,
			policy_mode: "auto",
		},
	};

	it("shows a live substitution notice until a newer turn lands", async () => {
		const turns = [normalTurn("turn-1", "2026-11-19T01:00:00.000Z")];
		const { target } = await mountWithProvenance(() => ({ turns }));
		expect(target.querySelector(".subst-notice")).toBeNull();
		receive(requireDom(), fallbackFrame);
		await requireDom().settle();
		// The refetch still has only the pre-fallback turn: the live notice holds.
		expect(target.querySelector(".subst-notice")).not.toBeNull();
	});

	it("retires the live substitution notice once a newer normal turn is saved", async () => {
		const turns = [normalTurn("turn-1", "2026-11-19T01:00:00.000Z")];
		const { target } = await mountWithProvenance(() => ({ turns: [...turns] }));
		// The fallback's own refetch returns a later, non-substituted turn.
		turns.push(normalTurn("turn-2", "2026-11-19T01:05:00.000Z"));
		receive(requireDom(), fallbackFrame);
		await requireDom().settle();
		expect(target.querySelector(".subst-notice")).toBeNull();
	});
});

describe("LineView — inline rename", () => {
	const threadId = "thread-abc-1234567890";

	function patches(): Array<{ path: string; body: unknown }> {
		return requireDom().requests.filter((r) => r.method === "PATCH");
	}

	it("renames the thread from the header and shows the new title", async () => {
		const { target } = await mountView({ thread: thread({ title: "Planning" }) });
		requireDom().route("PATCH", new RegExp(`/api/threads/${threadId}$`), () =>
			thread({ title: "Roadmap review" }),
		);
		await requireDom().fire(target.querySelector(".rename-button") as Element, "click");
		const input = target.querySelector("input.title-input") as HTMLInputElement;
		expect(input).not.toBeNull();
		expect(input.value).toBe("Planning");
		await requireDom().type(input, "  Roadmap review  ");
		await requireDom().fire(input, "keydown", { key: "Enter" });
		await requireDom().settle();
		expect(patches()).toEqual([
			expect.objectContaining({
				path: `/api/threads/${threadId}`,
				body: { title: "Roadmap review" },
			}),
		]);
		expect(target.querySelector("input.title-input")).toBeNull();
		expect(target.querySelector("h1.title")?.textContent).toBe("Roadmap review");
	});

	it("cancels on Escape without a PATCH", async () => {
		const { target } = await mountView({ thread: thread({ title: "Keep me" }) });
		await requireDom().fire(target.querySelector(".rename-button") as Element, "click");
		const input = target.querySelector("input.title-input") as HTMLInputElement;
		await requireDom().type(input, "Discarded");
		await requireDom().fire(input, "keydown", { key: "Escape" });
		expect(patches()).toEqual([]);
		expect(target.querySelector("input.title-input")).toBeNull();
		expect(target.querySelector("h1.title")?.textContent).toBe("Keep me");
	});

	it("skips the PATCH when the title is blank or unchanged", async () => {
		const { target } = await mountView({ thread: thread({ title: "Same" }) });
		const dom = requireDom();
		await dom.fire(target.querySelector(".rename-button") as Element, "click");
		await dom.type(target.querySelector("input.title-input") as Element, "Same");
		await dom.fire(target.querySelector("input.title-input") as Element, "blur");
		await dom.fire(target.querySelector(".rename-button") as Element, "click");
		await dom.type(target.querySelector("input.title-input") as Element, "   ");
		await dom.fire(target.querySelector("input.title-input") as Element, "blur");
		expect(patches()).toEqual([]);
		expect(target.querySelector("h1.title")?.textContent).toBe("Same");
	});

	it("opens an untitled thread's rename empty and sends no PATCH on blur", async () => {
		const { target } = await mountView({
			thread: thread({ title: null }),
			messages: [{ id: "m1", role: "user", content: "hello" }],
		});
		const dom = requireDom();
		await dom.settle();
		expect(target.querySelector("h1.title")?.textContent).toBe("Conversation");
		await dom.fire(target.querySelector(".rename-button") as Element, "click");
		const input = target.querySelector("input.title-input") as HTMLInputElement;
		expect(input.value).toBe("");
		expect(input.placeholder).toBe("Conversation");
		await dom.fire(input, "blur");
		await dom.settle();
		expect(patches()).toEqual([]);
		expect(target.querySelector("input.title-input")).toBeNull();
		expect(target.querySelector("h1.title")?.textContent).toBe("Conversation");
	});

	it("keeps the old title and reports the error when the rename fails", async () => {
		const { target } = await mountView({ thread: thread({ title: "Original" }) });
		const dom = requireDom();
		dom.route(
			"PATCH",
			new RegExp(`/api/threads/${threadId}$`),
			() => new Response(JSON.stringify({ error: "Title too long" }), { status: 400 }),
		);
		await dom.fire(target.querySelector(".rename-button") as Element, "click");
		const input = target.querySelector("input.title-input") as HTMLInputElement;
		await dom.type(input, "Replacement");
		await dom.fire(input, "keydown", { key: "Enter" });
		await dom.settle();
		expect(patches()).toHaveLength(1);
		expect(target.querySelector("h1.title")?.textContent).toBe("Original");
		expect(target.querySelector(".rename-error")?.textContent).toContain("Rename failed");
	});
});

describe("LineView — live title updates (#540, #566)", () => {
	const threadId = "thread-abc-1234567890";

	/** Deliver a server frame to every open FakeWebSocket. */
	function receive(frame: unknown): void {
		const ctor = requireDom().window.WebSocket as unknown as {
			instances: Array<{ readyState: number; receive: (f: unknown) => void }>;
		};
		for (const ws of ctor.instances) {
			if (ws.readyState === 1) ws.receive(frame);
		}
	}

	it("updates the rendered header when a thread:updated frame lands", async () => {
		const { target } = await mountView({
			thread: thread({ title: null }),
			messages: [{ id: "m1", role: "user", content: "hello" }],
		});
		expect(target.querySelector("h1.title")?.textContent).toBe("Conversation");
		receive({ type: "thread:updated", thread_id: threadId, title: "Generated title" });
		await requireDom().settle();
		expect(target.querySelector("h1.title")?.textContent).toBe("Generated title");
		expect(target.querySelector(".rename-button")?.getAttribute("aria-label")).toBe(
			"Rename Generated title",
		);
	});

	it("ignores a thread:updated frame for another thread", async () => {
		const { target } = await mountView({ thread: thread({ title: "Planning" }) });
		receive({ type: "thread:updated", thread_id: "thread-other", title: "Elsewhere" });
		await requireDom().settle();
		expect(target.querySelector("h1.title")?.textContent).toBe("Planning");
	});

	it("does not overwrite an active inline title edit", async () => {
		const { target } = await mountView({ thread: thread({ title: "Planning" }) });
		const dom = requireDom();
		await dom.fire(target.querySelector(".rename-button") as Element, "click");
		const input = target.querySelector("input.title-input") as HTMLInputElement;
		await dom.type(input, "My draft");
		receive({ type: "thread:updated", thread_id: threadId, title: "Synced title" });
		await dom.settle();
		// The edit stays open with the operator's draft intact.
		const still = target.querySelector("input.title-input") as HTMLInputElement | null;
		expect(still).not.toBeNull();
		expect(still?.value).toBe("My draft");
		// Cancelling reveals the live title that landed underneath the edit.
		await dom.fire(still as Element, "keydown", { key: "Escape" });
		expect(dom.requests.filter((r) => r.method === "PATCH")).toEqual([]);
		expect(target.querySelector("h1.title")?.textContent).toBe("Synced title");
	});
});

describe("LineView — server error frames (#402)", () => {
	function receive(d: ReturnType<typeof installDom>, frame: unknown): void {
		const ctor = d.window.WebSocket as unknown as {
			instances: Array<{ readyState: number; receive: (f: unknown) => void }>;
		};
		for (const ws of ctor.instances) {
			if (ws.readyState === 1) ws.receive(frame);
		}
	}

	it("shows the error in the composer and restores the rejected draft and staged files", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		dom?.route("POST", "/api/files/upload", () => ({ id: "file-1" }));
		const fileInput = target.querySelector("input[type=file]") as HTMLInputElement;
		const file = new File(["data"], "a.txt", { type: "text/plain" });
		Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
		await dom?.fire(fileInput, "change");
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "too big to send");
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		await dom?.settle();
		expect((target.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");

		receive(requireDom(), {
			type: "error",
			code: "content_too_large",
			message: "Maximum content length is 512KB",
		});
		await dom?.settle();

		const status = target.querySelector(".send-error");
		expect(status?.textContent).toContain("Maximum content length is 512KB");
		expect((target.querySelector("textarea") as HTMLTextAreaElement).value).toBe("too big to send");
		expect(target.querySelector(".thinking-row")).toBeNull();

		// The restored attachment is re-uploaded on retry, and the status line clears.
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		await dom?.settle();
		const uploads = dom?.requests.filter(
			(r) => r.method === "POST" && r.path.startsWith("/api/files/upload"),
		);
		expect(uploads).toHaveLength(2);
		expect(target.querySelector(".send-error")).toBeNull();
	});

	it("does not restore a draft once the user's message was persisted", async () => {
		const { target } = await mountView({ thread: thread(), messages: [] });
		const textarea = target.querySelector("textarea") as HTMLTextAreaElement;
		await dom?.type(textarea, "accepted");
		await dom?.fire(target.querySelector("button.dispatch") as Element, "click");
		receive(requireDom(), {
			type: "message:created",
			data: { thread_id: "thread-abc-1234567890", id: "u1", role: "user", content: "accepted" },
		});
		await dom?.settle();
		receive(requireDom(), { type: "error", code: "thread_not_found", message: "Thread not found" });
		await dom?.settle();
		expect(target.querySelector(".send-error")?.textContent).toContain("Thread not found");
		expect((target.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
	});
});

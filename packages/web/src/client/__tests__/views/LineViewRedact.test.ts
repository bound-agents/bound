import { afterEach, describe, expect, it } from "bun:test";
import { client, wsEvents } from "../../lib/bound";
import { installDom } from "../harness/dom";

// #1122: the transcript redacts one message, and the header redacts the whole
// thread, behind a confirm(); the placeholder shows without a reload.

const THREAD_ID = "thread-redact-1234567890";

const threadRow = () => ({
	id: THREAD_ID,
	title: "Secrets",
	color: 2,
	model_hint: null,
	attachedSessionHosts: [],
});

const messageRows = () => [
	{
		id: "m1",
		role: "user",
		content: "my password is hunter2",
		created_at: "2026-11-19T01:00:00.000Z",
	},
	{
		id: "m2",
		role: "assistant",
		content: "Noted the secret.",
		created_at: "2026-11-19T01:00:05.000Z",
	},
	{ id: "m3", role: "user", content: "[redacted]", created_at: "2026-11-19T01:00:10.000Z" },
];

let dom: ReturnType<typeof installDom> | null = null;
const unmounters: Array<() => void> = [];
const originalConfirm = globalThis.confirm;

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
	globalThis.confirm = originalConfirm;
	dom?.teardown();
	dom = null;
});

function requireDom(): ReturnType<typeof installDom> {
	if (!dom) throw new Error("harness not mounted");
	return dom;
}

async function mountView(redactRoutes: { message?: () => unknown; thread?: () => unknown }) {
	dom = installDom();
	dom.route("GET", new RegExp(`/api/threads/${THREAD_ID}$`), threadRow);
	dom.route("GET", new RegExp(`/api/threads/${THREAD_ID}/messages`), messageRows);
	dom.route("GET", new RegExp(`/api/threads/${THREAD_ID}/status`), () => ({
		thread_id: THREAD_ID,
		active: false,
		state: null,
		detail: null,
		tokens: 0,
		model: null,
	}));
	dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
	dom.route("GET", new RegExp(`/api/threads/${THREAD_ID}/provenance`), () => ({ turns: [] }));
	dom.route(
		"POST",
		/\/api\/threads\/[^/]+\/messages\/[^/]+\/redact$/,
		redactRoutes.message ?? (() => ({ redacted: true, messageId: "m1" })),
	);
	dom.route(
		"POST",
		new RegExp(`/api/threads/${THREAD_ID}/redact$`),
		redactRoutes.thread ??
			(() => ({ redacted: true, threadId: THREAD_ID, messagesRedacted: 3, memoriesAffected: 0 })),
	);
	const Component = (await import("../../views/LineView.svelte")).default;
	const mounted = await dom.mount(Component, { threadId: THREAD_ID });
	unmounters.push(mounted.unmount);
	await dom.settle(10);
	return mounted;
}

const redactPosts = () =>
	requireDom().requests.filter((r) => r.method === "POST" && r.path.endsWith("/redact"));

function messageRedactButtons(target: Element): HTMLButtonElement[] {
	return Array.from(target.querySelectorAll('button[aria-label="Redact message"]'));
}

describe("LineView message redaction (#1122)", () => {
	it("offers redact only on messages that still hold text", async () => {
		const { target } = await mountView({});
		expect(target.textContent).toContain("hunter2");
		// m1 and m2 are redactable; m3 already shows the placeholder.
		expect(messageRedactButtons(target)).toHaveLength(2);
	});

	it("redacts the message once confirmed and shows the placeholder", async () => {
		const { target } = await mountView({});
		let prompt = "";
		globalThis.confirm = (text?: string) => {
			prompt = text ?? "";
			return true;
		};
		await requireDom().fire(messageRedactButtons(target)[0], "click");
		await requireDom().settle(5);
		expect(prompt).toContain("cannot be undone");
		expect(redactPosts().map((r) => r.path)).toEqual([
			`/api/threads/${THREAD_ID}/messages/m1/redact`,
		]);
		expect(target.textContent).not.toContain("hunter2");
		expect(target.textContent).toContain("Noted the secret.");
		expect(messageRedactButtons(target)).toHaveLength(1);
	});

	it("does nothing when the confirmation is declined", async () => {
		const { target } = await mountView({});
		globalThis.confirm = () => false;
		await requireDom().fire(messageRedactButtons(target)[0], "click");
		await requireDom().settle(5);
		expect(redactPosts()).toHaveLength(0);
		expect(target.textContent).toContain("hunter2");
	});

	it("shows the server's error and keeps the text when redaction fails", async () => {
		const { target } = await mountView({
			message: () =>
				new Response(JSON.stringify({ error: "Failed to redact message" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				}),
		});
		globalThis.confirm = () => true;
		await requireDom().fire(messageRedactButtons(target)[0], "click");
		await requireDom().settle(5);
		const alert = target.querySelector(".redact-error");
		expect(alert?.textContent).toContain("Redaction failed");
		expect(target.textContent).toContain("hunter2");
	});
});

describe("LineView thread redaction (#1122)", () => {
	const threadButton = (target: Element) =>
		target.querySelector('button[aria-label="Redact this thread"]') as HTMLButtonElement;

	it("redacts every message and the title once confirmed", async () => {
		const { target } = await mountView({});
		let prompt = "";
		globalThis.confirm = (text?: string) => {
			prompt = text ?? "";
			return true;
		};
		await requireDom().fire(threadButton(target), "click");
		await requireDom().settle(5);
		expect(prompt).toContain("entire thread");
		expect(redactPosts().map((r) => r.path)).toEqual([`/api/threads/${THREAD_ID}/redact`]);
		expect(target.textContent).not.toContain("hunter2");
		expect(target.textContent).not.toContain("Noted the secret.");
		expect(target.querySelector("h1.title")?.textContent).not.toBe("Secrets");
		expect(messageRedactButtons(target)).toHaveLength(0);
	});

	it("does nothing when the confirmation is declined", async () => {
		const { target } = await mountView({});
		globalThis.confirm = () => false;
		await requireDom().fire(threadButton(target), "click");
		await requireDom().settle(5);
		expect(redactPosts()).toHaveLength(0);
		expect(target.textContent).toContain("hunter2");
		expect(target.querySelector("h1.title")?.textContent).toBe("Secrets");
	});
});

import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { CheckListEntry } from "@bound/client";
import { installDom } from "../harness/dom";

const dom = installDom();
afterAll(() => dom.teardown());

function q<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
	const el = root.querySelector<T>(selector);
	if (!el) throw new Error(`no element for selector: ${selector}`);
	return el;
}

function button(root: ParentNode, text: string): HTMLButtonElement {
	const btn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
	if (!btn) throw new Error(`no button: ${text}`);
	return btn;
}

const ChecksView = (await import("../../views/ChecksView.svelte")).default;

function makeCheck(over: Partial<CheckListEntry> = {}): CheckListEntry {
	return {
		id: "check-1",
		name: "disk",
		description: null,
		command: "df -h",
		interval_seconds: 300,
		timeout_seconds: 60,
		trigger_mode: "on_nonzero",
		last_run_at: null,
		last_exit_code: null,
		last_error: null,
		last_fired_at: null,
		task_id: null,
		thread_id: "thread-1",
		created_at: "2026-12-01T00:00:00.000Z",
		modified_at: "2026-12-01T00:00:00.000Z",
		prompt: null,
		model_hint: null,
		no_history: false,
		paused: false,
		workspace: null,
		...over,
	};
}

function routes(checks: CheckListEntry[]): void {
	dom.route("GET", "/api/checks", () => checks);
	dom.route("GET", "/api/status/models", () => ({ models: [], default: "opus" }));
}

beforeEach(() => {
	dom.requests.length = 0;
	globalThis.confirm = () => true;
});

async function openDetail(check: CheckListEntry) {
	routes([check]);
	const mounted = await dom.mount(ChecksView);
	await dom.settle();
	await dom.fire(q(mounted.target, ".data-row"), "click");
	await dom.settle();
	return mounted;
}

describe("ChecksView", () => {
	it("lists checks with state and active/paused count", async () => {
		routes([makeCheck(), makeCheck({ id: "c2", name: "paused-one", paused: true })]);
		const { target, unmount } = await dom.mount(ChecksView);
		await dom.settle();
		expect(target.textContent).toContain("Pre-checks · 2");
		expect(target.textContent).toContain("1 active · 1 paused");
		expect(target.textContent).toContain("Non-zero exit");
		expect(target.textContent).toContain("5m");
		unmount();
	});

	it("shows the empty state", async () => {
		routes([]);
		const { target, unmount } = await dom.mount(ChecksView);
		await dom.settle();
		expect(target.textContent).toContain("No pre-checks configured yet.");
		unmount();
	});

	it("validates then creates a check with workspace targeting", async () => {
		let calls = 0;
		const created = makeCheck({ name: "probe", workspace: "bound@laptop" });
		dom.route("GET", "/api/checks", () => (calls++ === 0 ? [] : [created]));
		dom.route("GET", "/api/status/models", () => ({ models: [], default: "" }));
		dom.route("POST", "/api/checks", () => created);
		const { target, unmount } = await dom.mount(ChecksView);
		await dom.settle();
		await dom.fire(button(target, "New Check"), "click");
		await dom.type(q<HTMLInputElement>(target, "#name"), "probe");
		await dom.fire(q(target, "form"), "submit");
		expect(target.textContent).toContain("Command is required");
		expect(dom.requests.some((r) => r.method === "POST")).toBe(false);

		await dom.type(q<HTMLTextAreaElement>(target, "#command"), "true");
		await dom.type(q<HTMLInputElement>(target, "#create-workspace"), "bound@laptop");
		await dom.fire(q(target, "form"), "submit");
		await dom.settle();
		const post = dom.requests.find((r) => r.method === "POST" && r.path === "/api/checks");
		const body = post?.body as Record<string, unknown>;
		expect(body).toMatchObject({
			name: "probe",
			command: "true",
			trigger_mode: "on_nonzero",
			interval_seconds: 300,
			workspace: "bound@laptop",
			paused: false,
		});
		expect(target.textContent).toContain("Pre-checks · 1");
		unmount();
	});

	it("pauses and resumes from detail", async () => {
		const check = makeCheck();
		const { target, unmount } = await openDetail(check);
		dom.route("PATCH", /\/api\/checks\/[^/]+$/, () => ({ ...check, paused: true }));
		dom.route("GET", "/api/checks", () => [{ ...check, paused: true }]);
		await dom.fire(button(target, "Pause"), "click");
		await dom.settle();
		const patch = dom.requests.find((r) => r.method === "PATCH");
		expect(patch?.body).toEqual({ paused: true });
		expect(q(target, ".state-chip").textContent).toBe("paused");
		expect(button(target, "Resume")).toBeTruthy();
		unmount();
	});

	it("saves edits including clearing the workspace", async () => {
		const check = makeCheck({ workspace: "bound" });
		const { target, unmount } = await openDetail(check);
		expect(q<HTMLInputElement>(target, "#edit-workspace").value).toBe("bound");
		dom.route("PATCH", /\/api\/checks\/[^/]+$/, () => check);
		await dom.type(q<HTMLInputElement>(target, "#edit-workspace"), "");
		const forms = [...target.querySelectorAll("form")];
		await dom.fire(forms[forms.length - 1] as HTMLFormElement, "submit");
		await dom.settle();
		const patch = dom.requests.find((r) => r.method === "PATCH");
		expect((patch?.body as Record<string, unknown>).workspace).toBeNull();
		unmount();
	});

	it("test-runs a check as a dry run and shows the result", async () => {
		const check = makeCheck();
		const { target, unmount } = await openDetail(check);
		dom.route("POST", /\/api\/checks\/[^/]+\/run$/, () => ({
			check: "disk",
			ran_at: "2026-12-08T00:00:00.000Z",
			exit_code: 1,
			timed_out: false,
			stdout: "full",
			stderr: "",
			stdout_truncated: false,
			stderr_truncated: false,
			output_hash: "h",
			fired: true,
			delivered: false,
			seeded: false,
			error: null,
		}));
		await dom.fire(button(target, "Test run"), "click");
		await dom.settle();
		const run = dom.requests.find((r) => r.method === "POST" && r.path.endsWith("/run"));
		expect(run?.body).toEqual({ fire: false });
		expect(target.textContent).toContain("would fire");
		expect(target.textContent).toContain("full");
		unmount();
	});

	it("deletes a confirmed check and returns to the list", async () => {
		const { target, unmount } = await openDetail(makeCheck());
		dom.route("DELETE", /\/api\/checks\/[^/]+$/, () => new Response(null, { status: 204 }));
		dom.route("GET", "/api/checks", () => []);
		await dom.fire(button(target, "Delete"), "click");
		await dom.settle();
		expect(dom.requests.some((r) => r.method === "DELETE")).toBe(true);
		expect(target.textContent).toContain("No pre-checks configured yet.");
		unmount();
	});
});

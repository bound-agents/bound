import { afterAll, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

const dom = installDom();
afterAll(() => dom.teardown());

const SignalFlow = (await import("../../components/SignalFlow.svelte")).default;

const RECENT = new Date(Date.now() - 60_000).toISOString();

function routes(): void {
	dom.route("GET", /\/api\/tasks/, () => [
		{ id: "c1", type: "cron", status: "pending", thread_id: "t1", last_run_at: RECENT },
	]);
	dom.route("GET", "/api/webhooks", () => [{ id: "w", task_id: null, thread_id: "tw" }]);
	dom.route("GET", "/api/rss-feeds", () => new Response("boom", { status: 500 }));
	dom.route("GET", "/api/connectors/bindings", () => ({ bindings: [] }));
	dom.route("GET", "/api/checks", () => [
		{ id: "k", task_id: "kt", thread_id: "kth", paused: true, last_fired_at: null },
	]);
}

describe("SignalFlow", () => {
	it("renders bounded nodes with counts, tolerating a failed endpoint", async () => {
		routes();
		const { target, unmount } = await dom.mount(SignalFlow, { active: "prechecks" });
		await dom.settle();
		const nodes = [...target.querySelectorAll("[data-node]")].map((n) =>
			n.getAttribute("data-node"),
		);
		expect(nodes).toEqual([
			"cron",
			"webhooks",
			"rss",
			"connectors",
			"prechecks",
			"direct",
			"firing",
		]);
		expect(q(target, '[data-node="prechecks"]').classList.contains("current")).toBe(true);
		expect(q(target, '[data-node="prechecks"]').getAttribute("aria-label")).toContain("1 paused");
		expect(q(target, '[data-node="cron"]').getAttribute("aria-label")).toContain("1 recent");
		// One pulse dot per edge carrying recent triggers (cron→direct,
		// direct→firing) — never one per item.
		expect(target.querySelectorAll("circle.pulse").length).toBe(2);
		// Narrow-viewport strip mirrors the nodes as real buttons.
		expect(target.querySelectorAll("button[data-strip-node]").length).toBe(7);
		unmount();
	});

	it("clicking a source switches to its table", async () => {
		routes();
		const { target, unmount } = await dom.mount(SignalFlow, {});
		await dom.settle();
		await dom.fire(q(target, '[data-node="webhooks"]'), "click");
		expect(window.location.hash).toBe("#/timetable/webhooks");
		await dom.fire(q(target, '[data-node="prechecks"]'), "keydown", { key: "Enter" });
		expect(window.location.hash).toBe("#/timetable/prechecks");
		await dom.fire(q(target, 'button[data-strip-node="connectors"]'), "click");
		expect(window.location.hash).toBe("#/interchanges/connectors");
		await dom.fire(q(target, 'button[data-strip-node="cron"]'), "click");
		expect(window.location.hash).toBe("#/timetable");
		unmount();
	});
});

function q(root: ParentNode, selector: string): HTMLElement {
	const el = root.querySelector<HTMLElement>(selector);
	if (!el) throw new Error(`no element for selector: ${selector}`);
	return el;
}

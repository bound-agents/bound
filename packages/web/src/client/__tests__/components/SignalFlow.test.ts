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
		expect(q(target, '[data-node="cron"] .pulses').textContent?.trim()).toBe("1 / 15m");
		// One pulse dot per edge carrying recent triggers (cron→direct,
		// direct→firing) — never one per item.
		expect(target.querySelectorAll("circle.pulse").length).toBe(2);
		// Header bar shows aggregated counts and recent status pill.
		expect(target.querySelector(".schematic-bar .flow-pill")?.textContent?.trim()).toBe(
			"1 recent · 15m",
		);
		// Narrow-viewport strip renders navigable nodes as buttons and summary nodes as read-only.
		expect(target.querySelectorAll("button[data-strip-node]").length).toBe(5);
		expect(target.querySelectorAll("div.informational[data-strip-node]").length).toBe(2);
		for (const id of ["direct", "firing"]) {
			const el = q(target, `[data-node="${id}"]`);
			expect(el.classList.contains("informational")).toBe(true);
			expect(el.getAttribute("role")).toBe("img");
			expect(el.getAttribute("tabindex")).toBeNull();
		}
		unmount();
	});

	it("renders skeleton placeholders and pending status pill while loading, then settles", async () => {
		let release: (() => void) | null = null;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		routes();
		dom.route("GET", /\/api\/tasks/, async () => {
			await gate;
			return [{ id: "c1", type: "cron", status: "running", thread_id: "t1", last_run_at: RECENT }];
		});
		const { target, unmount } = await dom.mount(SignalFlow, { active: "cron" });

		const section = target.querySelector("section.signal-flow");
		expect(section?.getAttribute("aria-busy")).toBe("true");
		expect(target.querySelector(".flow-pill")?.textContent?.trim()).toBe("Checking drivers…");
		expect(target.querySelectorAll(".sf-skeleton").length).toBeGreaterThan(0);

		release?.();
		await dom.settle();
		expect(section?.getAttribute("aria-busy")).toBe("false");
		expect(target.querySelector(".flow-pill")?.textContent?.trim()).toBe("1 running");
		expect(target.querySelectorAll(".sf-skeleton").length).toBe(0);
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

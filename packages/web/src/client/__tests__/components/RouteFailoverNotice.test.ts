import { afterAll, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// RouteFailoverNotice: the single thread-level notice shown after a route fails
// repeatedly on one thread (2026-11-21-model-routing.md §9.2). Per-turn failover
// stays silent; this notice names the failing route, the failure run, and the
// route now serving.

const dom = installDom();
afterAll(() => dom.teardown());

async function mountNotice(props: Record<string, unknown>) {
	const RouteFailoverNotice = (await import("../../components/RouteFailoverNotice.svelte")).default;
	return dom.mount(RouteFailoverNotice, props);
}

describe("RouteFailoverNotice", () => {
	it("states the failing route, the run, and the serving route", async () => {
		const { target } = await mountNotice({
			failedRoute: "MSI / Codex",
			failedCount: 4,
			windowSize: 5,
			servingRoute: "hub / Bedrock",
		});
		const text = target.querySelector(".text")?.textContent ?? "";
		expect(text).toContain("MSI / Codex failed 4 of the last 5 turns");
		expect(text).toContain("using hub / Bedrock");
	});
});

describe("RouteFailoverNotice one-off + dismissal (#391)", () => {
	it("renders the compact form for a first failover", async () => {
		const { target } = await mountNotice({
			failedRoute: "MSI / Codex",
			failedCount: 1,
			windowSize: 1,
			servingRoute: "hub / Bedrock",
			compact: true,
		});
		const text = target.querySelector(".text")?.textContent?.replace(/\s+/g, " ").trim();
		expect(text).toBe("MSI / Codex failed; using hub / Bedrock");
		// No thread/notice id → not dismissible.
		expect(target.querySelector(".dismiss")).toBeNull();
	});

	it("dismisses per thread + notice id and stays dismissed on remount", async () => {
		const props = {
			failedRoute: "MSI / Codex",
			failedCount: 3,
			windowSize: 5,
			servingRoute: "hub / Bedrock",
			threadId: "thread-fo",
			noticeId: "failover:msi:t3",
		};
		const first = await mountNotice(props);
		const btn = first.target.querySelector(".dismiss") as HTMLElement;
		expect(btn).not.toBeNull();
		btn.dispatchEvent(new (globalThis as typeof window).Event("click", { bubbles: true }));
		await dom.settle();
		expect(first.target.querySelector(".failover-notice")).toBeNull();
		const again = await mountNotice(props);
		expect(again.target.querySelector(".failover-notice")).toBeNull();
		// A different notice on the same thread still shows.
		const next = await mountNotice({ ...props, noticeId: "failover:msi:t4" });
		expect(next.target.querySelector(".failover-notice")).not.toBeNull();
	});
});

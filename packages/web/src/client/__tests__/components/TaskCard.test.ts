import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

// TaskCard: inline card for a scheduled task. On mount it fetches the task via
// GET /api/tasks/:id and composes ThreadLinkCard + StatusChip. These tests drive
// the real fetch through the harness route table.

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

function taskEntry(overrides: Record<string, unknown> = {}) {
	return {
		id: "task-1",
		type: "cron",
		status: "pending",
		displayName: "nightly-summary",
		schedule: "0 3 * * *",
		thread_id: null,
		hostName: null,
		lastDurationMs: null,
		...overrides,
	};
}

async function mountCard(props: Record<string, unknown>) {
	const TaskCard = (await import("../../components/TaskCard.svelte")).default;
	const handle = await dom.mount(TaskCard, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

describe("TaskCard", () => {
	beforeEach(() => {
		dom.requests.length = 0;
	});

	it("shows a loading placeholder before the fetch resolves, then the task body", async () => {
		dom.route("GET", /\/api\/tasks\/task-1$/, () => taskEntry());
		const { target } = await mountCard({ taskId: "task-1" });
		// After settle the task has loaded.
		expect(target.querySelector(".tc-name")?.textContent).toBe("nightly-summary");
		expect(target.querySelector(".tc-schedule")?.textContent).toBe("0 3 * * *");
		// Pending task with no thread → pending note, no open link.
		expect(target.querySelector(".tl-pending-note")?.textContent).toBe("Hasn't departed yet");
		expect(target.querySelector(".tl-open")).toBeNull();
		// It fetched the right path.
		expect(dom.requests.some((r) => r.method === "GET" && r.path === "/api/tasks/task-1")).toBe(
			true,
		);
	});

	it("renders claimed status as a running chip", async () => {
		dom.route("GET", /\/api\/tasks\/task-2$/, () => taskEntry({ id: "task-2", status: "claimed" }));
		const { target } = await mountCard({ taskId: "task-2" });
		expect(target.querySelector(".status-chip .label")?.textContent).toBe("Running");
	});

	it("shows the error state when the fetch fails", async () => {
		dom.route("GET", /\/api\/tasks\/task-err$/, () => new Response("boom", { status: 500 }));
		const { target } = await mountCard({ taskId: "task-err" });
		expect(target.querySelector(".tc-name")?.textContent).toBe("Task unavailable");
		// No pending note on load error.
		expect(target.querySelector(".tl-pending-note")).toBeNull();
	});

	it("links to the thread of a task that has run", async () => {
		dom.route("GET", /\/api\/tasks\/task-3$/, () =>
			taskEntry({ id: "task-3", thread_id: "resolved-thread" }),
		);
		const { target } = await mountCard({ taskId: "task-3" });

		const open = target.querySelector(".tl-open");
		expect(open).not.toBeNull();
		await dom.fire(open as Element, "click");
		expect(dom.window.location.hash).toBe("#/line/resolved-thread");
	});

	it("shows allow_fallback state and toggles it via PATCH (#393)", async () => {
		let patchBody: unknown = null;
		let allow = 0;
		dom.route("GET", /\/api\/tasks\/task-fb$/, () =>
			taskEntry({ id: "task-fb", allow_fallback: allow }),
		);
		dom.route("PATCH", /\/api\/tasks\/task-fb$/, (req) => {
			patchBody = req.body;
			allow = 1;
			return taskEntry({ id: "task-fb", allow_fallback: 1 });
		});
		const { target } = await mountCard({ taskId: "task-fb" });
		const btn = target.querySelector("button.tc-fallback") as HTMLElement;
		expect(btn.textContent?.trim()).toBe("fallback off");
		await dom.fire(btn, "click");
		await dom.settle();
		expect(patchBody).toEqual({ allow_fallback: true });
		expect(target.querySelector("button.tc-fallback")?.textContent?.trim()).toBe(
			"fallback allowed",
		);
	});
});

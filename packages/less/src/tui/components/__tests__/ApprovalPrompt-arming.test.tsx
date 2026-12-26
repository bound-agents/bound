import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { render } from "ink-testing-library";
import React from "react";
import { ApprovalQueue } from "../../../mcp/approval";
import { ApprovalPrompt } from "../ApprovalPrompt";

/**
 * #839: the quiet wait starts only once the layout has room for the whole
 * card, restarts when the card's width, height limit or measured height
 * changes, and is left alone by re-renders that change none of them.
 */

const ARM = 80;
/**
 * Quiet wait for tests that must see the card disarmed, or re-render inside the
 * wait: far longer than a loaded runner stalls between two polls.
 */
const LONG_ARM = 1000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CTRL_Y = "\x19";
const ARMED = "Ctrl+Y: run this call once";

setDefaultTimeout(15_000);

/** Retry `check` until it passes; past the deadline, its own failure is thrown. */
async function eventually(check: () => void) {
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() > deadline) throw error;
			await sleep(5);
		}
	}
}

const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
	for (const view of mounted.splice(0)) view.unmount();
});

function setup(props: { drawnRows?: number; maxRows?: number }, keys = 1, armDelayMs = ARM) {
	const queue = new ApprovalQueue();
	const el = (p: { drawnRows?: number; maxRows?: number }) =>
		React.createElement(ApprovalPrompt, { queue, armDelayMs, ...p });
	const view = render(el(props));
	mounted.push(view);
	const args = Object.fromEntries(Array.from({ length: keys }, (_, i) => [`key${i}`, i]));
	const pending = queue.approve(
		{ serverName: "admin", toolName: "destroy", arguments: args, requester: { threadId: "t-1" } },
		new AbortController().signal,
	);
	return { queue, view, pending, rerender: (p: typeof props) => view.rerender(el(p)) };
}

const waitForArmed = (t: ReturnType<typeof setup>) =>
	eventually(() => expect(t.view.lastFrame()).toContain(ARMED));

/** Ctrl+Y now is refused, and the card arms again after a full quiet wait. */
async function expectRefusedThenRearms(t: ReturnType<typeof setup>) {
	await eventually(() => expect(t.view.lastFrame()).not.toContain(ARMED));
	t.view.stdin.write(CTRL_Y);
	await sleep(10);
	expect(t.queue.current()).not.toBeNull();
	await waitForArmed(t);
	t.view.stdin.write(CTRL_Y);
	expect(await t.pending).toBe(true);
}

describe("ApprovalPrompt arming (#839)", () => {
	it("does not arm while the layout gives the card fewer rows than it needs", async () => {
		const t = setup({ drawnRows: 1 });
		await eventually(() => expect(t.view.lastFrame()).toContain("Approve MCP tool call"));
		await sleep(ARM * 5);
		expect(t.view.lastFrame()).not.toContain(ARMED);
		t.view.stdin.write(CTRL_Y);
		await sleep(ARM * 3);
		expect(t.queue.current()).not.toBeNull();
		expect(t.view.lastFrame()).not.toContain(ARMED);
		t.rerender({ drawnRows: 100 });
		await waitForArmed(t);
		t.view.stdin.write(CTRL_Y);
		expect(await t.pending).toBe(true);
	});

	it("restarts the wait when the height limit changes", async () => {
		const t = setup({ maxRows: 40 }, 1, LONG_ARM);
		await waitForArmed(t);
		t.rerender({ maxRows: 50 });
		await expectRefusedThenRearms(t);
	});

	it("restarts the wait when the card's measured height changes", async () => {
		const t = setup({ maxRows: 30 }, 40, LONG_ARM);
		await waitForArmed(t);
		const before = (t.view.lastFrame() ?? "").split("\n").length;
		t.rerender({ maxRows: 12 });
		await eventually(() =>
			expect((t.view.lastFrame() ?? "").split("\n").length).toBeLessThan(before),
		);
		await expectRefusedThenRearms(t);
	});

	it("keeps a running wait through re-renders that change nothing it depends on", async () => {
		const t = setup({ maxRows: 40 }, 1, LONG_ARM);
		// A re-render that restarted the wait would keep it from ever arming.
		const deadline = Date.now() + LONG_ARM * 4;
		while (!t.view.lastFrame()?.includes(ARMED) && Date.now() < deadline) {
			t.rerender({ maxRows: 40 });
			await sleep(15);
		}
		expect(t.view.lastFrame()).toContain(ARMED);
		t.view.stdin.write(CTRL_Y);
		expect(await t.pending).toBe(true);
	});
});

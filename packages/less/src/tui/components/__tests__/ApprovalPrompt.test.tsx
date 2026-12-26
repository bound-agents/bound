import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { render } from "ink-testing-library";
import React from "react";
import { ApprovalQueue, escapeApprovalText } from "../../../mcp/approval";
import { ApprovalPrompt, wrapApprovalLines } from "../ApprovalPrompt";

const ARM = 80;
/** Quiet wait for tests whose keys must not be answered even if the runner stalls. */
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

const waitForText = (lastFrame: () => string | undefined, text: string) =>
	eventually(() => expect(lastFrame()).toContain(text));

const request = (name: string, extra: Record<string, unknown> = {}) => ({
	serverName: "admin",
	toolName: "destroy",
	callName: "boundless_mcp_admin_destroy",
	arguments: { name, ...extra },
	requester: { threadId: "t-1" },
});

const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
	for (const view of mounted.splice(0)) view.unmount();
});

function setup(isActive = true, armDelayMs = ARM) {
	const queue = new ApprovalQueue();
	const view = render(React.createElement(ApprovalPrompt, { queue, isActive, armDelayMs }));
	mounted.push(view);
	return { queue, ...view };
}

describe("wrapApprovalLines (#839)", () => {
	const cases: Array<[string, string]> = [
		["full-width", "漢字漢字漢字かなカナ"],
		["emoji", "👍🏽👨‍👩‍👧‍👦🇯🇵ab👍🏽"],
		["combining", "e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301"],
		["mixed", "a漢b👍🏽c\u0301d字"],
	];
	for (const [label, text] of cases) {
		it(`wraps ${label} text by display width and keeps every character`, () => {
			const rows = wrapApprovalLines(text, 5);
			expect(rows.join("")).toBe(text);
			for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(5);
			expect(rows.length).toBeGreaterThan(1);
		});
	}

	it("breaks full-width text at two columns per character", () => {
		expect(wrapApprovalLines("漢字漢字", 5)).toEqual(["漢字", "漢字"]);
		expect(wrapApprovalLines("漢字漢字", 4)).toEqual(["漢字", "漢字"]);
	});

	it("keeps combining marks and emoji sequences with their base", () => {
		expect(wrapApprovalLines("ae\u0301", 1)).toEqual(["a", "e\u0301"]);
		expect(wrapApprovalLines("a👨‍👩‍👧‍👦", 2)).toEqual(["a", "👨‍👩‍👧‍👦"]);
	});

	it("keeps empty lines", () => {
		expect(wrapApprovalLines("a\n\nb", 5)).toEqual(["a", "", "b"]);
	});

	it("shows the end of a long full-width argument in the card", async () => {
		const { queue, lastFrame } = setup();
		const long = `${"漢".repeat(60)}末尾`;
		void queue.approve(request(long), new AbortController().signal);
		await waitForText(lastFrame, "末尾");
		const frame = lastFrame() ?? "";
		expect(frame).toContain("末尾");
		expect(frame.replace(/[^漢]/g, "").length).toBe(60);
		queue.refuseAll();
	});
});

describe("ApprovalPrompt keystrokes (#839)", () => {
	it("approves only a deliberate Ctrl+Y after the card is drawn and input is quiet", async () => {
		const { queue, stdin, lastFrame } = setup(true, LONG_ARM);
		const pending = queue.approve(request("a"), new AbortController().signal);
		await waitForText(lastFrame, ARMED);
		expect(lastFrame()).toContain("Approve MCP tool call: admin/destroy");
		expect(lastFrame()).toContain("Requested by thread t-1");
		stdin.write("y");
		await eventually(() => expect(lastFrame()).not.toContain(ARMED));
		expect(queue.current()).not.toBeNull();
		await waitForText(lastFrame, ARMED);
		stdin.write(CTRL_Y);
		expect(await pending).toBe(true);
	});

	it("ignores typing that was in progress when the card appeared", async () => {
		const { queue, stdin, lastFrame } = setup(true, LONG_ARM);
		const pending = queue.approve(request("a"), new AbortController().signal);
		// Hold Ctrl+Y for longer than the quiet wait: if an unarmed key failed to
		// restart it, the card would arm and the next one would approve.
		const stop = Date.now() + LONG_ARM * 1.5;
		while (Date.now() < stop && queue.current()) {
			stdin.write(CTRL_Y);
			await sleep(ARM / 3);
		}
		expect(lastFrame()).toContain("Approve MCP tool call");
		expect(queue.current()).not.toBeNull();
		queue.refuseAll();
		expect(await pending).toBe(false);
	});

	it("ignores a paste that contains the approve key", async () => {
		const { queue, stdin, lastFrame } = setup();
		const pending = queue.approve(request("a"), new AbortController().signal);
		await waitForText(lastFrame, ARMED);
		stdin.write(`yes please${CTRL_Y}y`);
		await sleep(20);
		expect(queue.current()).not.toBeNull();
		queue.refuseAll();
		expect(await pending).toBe(false);
	});

	it("key repeat approves at most one of two queued cards", async () => {
		const { queue, stdin, lastFrame } = setup(true, LONG_ARM);
		const first = queue.approve(request("a"), new AbortController().signal);
		const second = queue.approve(request("b"), new AbortController().signal);
		await waitForText(lastFrame, ARMED);
		for (let i = 0; i < 5; i++) {
			stdin.write(CTRL_Y);
			await sleep(15);
		}
		expect(await first).toBe(true);
		await waitForText(lastFrame, '"name": "b"');
		expect(queue.current()).not.toBeNull();
		queue.refuseAll();
		expect(await second).toBe(false);
	});

	it("takes no keys while another view is open", async () => {
		const { queue, stdin, lastFrame } = setup(false);
		const pending = queue.approve(request("a"), new AbortController().signal);
		await waitForText(lastFrame, "Return to the chat view");
		await sleep(ARM * 2);
		stdin.write(CTRL_Y);
		stdin.write("n");
		await sleep(20);
		expect(queue.current()).not.toBeNull();
		expect(lastFrame()).toContain("Return to the chat view");
		queue.refuseAll();
		expect(await pending).toBe(false);
	});

	it("refuses with n once armed", async () => {
		const { queue, stdin, lastFrame } = setup();
		const pending = queue.approve(request("a"), new AbortController().signal);
		await waitForText(lastFrame, ARMED);
		stdin.write("n");
		expect(await pending).toBe(false);
	});

	it("bounds the argument height, says it truncated, and scrolls to the rest", async () => {
		const { queue, stdin, lastFrame } = setup();
		const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
		void queue.approve(request("a", many), new AbortController().signal);
		await waitForText(lastFrame, ARMED);
		const frame = lastFrame() ?? "";
		expect(frame).toContain("Approve MCP tool call: admin/destroy");
		expect(frame).toContain("Arguments truncated");
		expect(frame).toContain("Ctrl+Y");
		expect(frame).not.toContain('"k29"');
		for (let i = 0; i < 3; i++) {
			stdin.write("\x1b[6~");
			await sleep(10);
		}
		await waitForText(lastFrame, '"k29"');
		queue.refuseAll();
	});

	it("escapes bidi, zero-width, separator and C1 characters", async () => {
		const { queue, lastFrame } = setup();
		void queue.approve(
			{
				...request("ok\u202Eevil\u200B\u2028\u0085"),
				serverName: "ad\u2066min",
				toolName: "de\u200Dstroy",
			},
			new AbortController().signal,
		);
		await waitForText(lastFrame, "stroy");
		const frame = lastFrame() ?? "";
		expect(frame).toContain("ad\\u{2066}min/de\\u{200d}stroy");
		expect(frame).toContain("\\u{202e}");
		expect(frame).not.toMatch(/[\u202E\u200B\u2028\u0085\u2066\u200D]/);
		expect(escapeApprovalText("a\nb")).toBe("a\\u{a}b");
		expect(escapeApprovalText("a\nb", true)).toBe("a\nb");
		queue.refuseAll();
	});

	it("escapes variation selectors, Hangul fillers, blank Braille, CGJ and other format characters", () => {
		const hidden = [
			0xfe0f, 0xe0100, 0x180b, 0x115f, 0x1160, 0x3164, 0xffa0, 0x2800, 0x034f, 0x0600, 0x06dd,
			0x070f, 0x2064, 0x206a, 0xfff9, 0x110bd, 0x13430, 0x1bca0, 0x1d173, 0x17b4,
		];
		for (const cp of hidden) {
			const ch = String.fromCodePoint(cp);
			expect(escapeApprovalText(`a${ch}b`)).toBe(`a\\u{${cp.toString(16)}}b`);
		}
		expect(escapeApprovalText("漢字 é 👍")).toBe("漢字 é 👍");
	});
});

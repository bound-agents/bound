import { describe, expect, it, vi } from "bun:test";
import type { BoundClient } from "@bound/client";
import fc from "fast-check";
import { Text } from "ink";
import { render } from "ink-testing-library";
import type React from "react";
import { formatSpinnerText, spinnerGlyph } from "../tui/components/Spinner";
import { formatToolCardHeader, formatToolCardStdout } from "../tui/components/ToolCallCard";
import {
	EMPTY_STREAMING_OUTPUT,
	type StreamingOutput,
	shouldSmoothTuiStream,
	useStreamingOutput,
} from "../tui/hooks/useStreamingOutput";
import { applyStdoutUpdates, type InFlightTool } from "../tui/hooks/useToolCalls";
import { createFrameClock, type FrameClockTimers } from "../tui/util/frame-clock";
import { prepareViewportLine } from "../tui/util/fullscreen-images";
import { findSearchMatches } from "../tui/util/fullscreen-search";
import { stripTerminalControlSequences } from "../tui/util/terminal-control";
import {
	buildTranscriptLines,
	createSplitTranscriptBuilder,
	createTranscriptLineCache,
	type TranscriptLineSource,
} from "../tui/util/transcript-lines";
import { expandTabs, wrapLineAtWidth } from "../tui/util/wrap";

/**
 * #535: per-frame cost of the fullscreen transcript is O(live items). These
 * tests count the expensive operations (Ink renders, viewport line
 * preparation) per simulated frame, so the bound holds deterministically
 * regardless of machine speed.
 */

function countingRender() {
	const calls = { n: 0 };
	const renderLines = (el: React.ReactElement) => {
		calls.n += 1;
		const text = (el.props as { children: string }).children;
		return text.split("|");
	};
	return { calls, renderLines };
}

function countingPrepare() {
	const calls = { n: 0 };
	const prepare = (text: string) => {
		calls.n += 1;
		return { text };
	};
	return { calls, prepare };
}

function committedHistory(n: number): TranscriptLineSource[] {
	return Array.from({ length: n }, (_, i) => ({
		key: `m${i}`,
		cacheRef: {},
		signature: "",
		marginTop: 0,
		marginBottom: 1,
		render: () => <Text>{`message ${i} line a|message ${i} line b`}</Text>,
	}));
}

function liveCards(frame: number, count: number, refs: object[]): TranscriptLineSource[] {
	return Array.from({ length: count }, (_, i) => ({
		key: `live:tool:${i}`,
		cacheRef: refs[i],
		signature: "stdout-v1",
		marginTop: 0,
		marginBottom: 1,
		prefix: () => [formatSpinnerText({ frame, startTime: 0, label: `tool ${i}`, now: 5_000 })],
		render: () => <Text>{`out ${i}`}</Text>,
	}));
}

function measureTicks(historySize: number, liveCount: number, ticks: number) {
	const r = countingRender();
	const p = countingPrepare();
	const builder = createSplitTranscriptBuilder({ renderLines: r.renderLines, prepare: p.prepare });
	const committed = committedHistory(historySize);
	const refs = Array.from({ length: liveCount }, () => ({}));
	builder.build(committed, liveCards(0, liveCount, refs), 80);
	const before = { render: r.calls.n, prepare: p.calls.n };
	let last = builder.build(committed, liveCards(1, liveCount, refs), 80);
	for (let frame = 2; frame <= ticks; frame++) {
		last = builder.build(committed, liveCards(frame, liveCount, refs), 80);
	}
	return {
		rendersPerTick: (r.calls.n - before.render) / ticks,
		preparesPerTick: (p.calls.n - before.prepare) / ticks,
		last,
	};
}

describe("split transcript builder (#535)", () => {
	it("a frame tick renders no committed item and no live body, only re-prepares spinner rows", () => {
		const small = measureTicks(10, 2, 50);
		const large = measureTicks(2_000, 2, 50);
		// Spinner rows are formatted directly — zero Ink renders per tick.
		expect(small.rendersPerTick).toBe(0);
		expect(large.rendersPerTick).toBe(0);
		// One prepared row per live card per tick, independent of history size.
		expect(small.preparesPerTick).toBe(2);
		expect(large.preparesPerTick).toBe(2);
	});

	it("per-tick work scales with live items, not with history", () => {
		const one = measureTicks(1_000, 1, 20);
		const four = measureTicks(1_000, 4, 20);
		expect(four.preparesPerTick).toBe(4 * one.preparesPerTick);
	});

	it("reuses the committed prefix by identity across live-only rebuilds", () => {
		const builder = createSplitTranscriptBuilder({ renderLines: countingRender().renderLines });
		const committed = committedHistory(5);
		const refs = [{}];
		const a = builder.build(committed, liveCards(1, 1, refs), 80);
		const b = builder.build(committed, liveCards(2, 1, refs), 80);
		expect(b.committed).toBe(a.committed);
		expect(b.lines).not.toBe(a.lines);
		expect(b.lines.slice(0, b.committed.length)).toEqual(b.committed);
		expect(b.lines[b.committed.length].text).toContain(spinnerGlyph(2));
		// No live items → the committed array is the transcript itself.
		expect(builder.build(committed, [], 80).lines).toBe(a.committed);
	});

	it("re-flattens the committed history when its sources or the width change", () => {
		const r = countingRender();
		const builder = createSplitTranscriptBuilder({ renderLines: r.renderLines });
		const committed = committedHistory(3);
		builder.build(committed, [], 80);
		expect(r.calls.n).toBe(3);
		const grown = [...committed, ...committedHistory(1)];
		builder.build(grown, [], 80);
		expect(r.calls.n).toBe(4); // only the new item renders; the rest hit the cache
		builder.build(grown, [], 60);
		expect(r.calls.n).toBe(8);
	});

	it("a live body re-renders only when its signature changes", () => {
		const r = countingRender();
		const builder = createSplitTranscriptBuilder({ renderLines: r.renderLines });
		const ref = {};
		const card = (frame: number, signature: string): TranscriptLineSource => ({
			key: "live:tool:x",
			cacheRef: ref,
			signature,
			marginTop: 0,
			marginBottom: 1,
			prefix: () => [`frame ${frame}`],
			render: () => <Text>{`body ${signature}`}</Text>,
		});
		builder.build([], [card(1, "v1")], 80);
		builder.build([], [card(2, "v1")], 80);
		builder.build([], [card(3, "v1")], 80);
		expect(r.calls.n).toBe(1);
		const next = builder.build([], [card(4, "v2")], 80);
		expect(r.calls.n).toBe(2);
		expect(next.lines.map((l) => l.text)).toEqual(["frame 4", "body v2", ""]);
	});
});

describe("per-item viewport preparation (#535)", () => {
	it("prepares each rendered row once, at cache fill, with the viewport transform", () => {
		const p = countingPrepare();
		const cache = createTranscriptLineCache();
		const ref = {};
		const src: TranscriptLineSource = {
			key: "a",
			cacheRef: ref,
			signature: "",
			marginTop: 0,
			marginBottom: 0,
			render: () => <Text>x|y</Text>,
		};
		const renderLines = countingRender().renderLines;
		buildTranscriptLines([src], 40, cache, renderLines, p.prepare);
		buildTranscriptLines([src], 40, cache, renderLines, p.prepare);
		expect(p.calls.n).toBe(2);
	});

	it("prepareViewportLine drops terminal-graphics payloads", () => {
		expect(prepareViewportLine("a\u001B_Gf=100;AAAA\u001B\\b")).toEqual({ text: "ab" });
	});
});

describe("findSearchMatches from offset (#535)", () => {
	it("scans only from `from` and reports absolute line indices", () => {
		const lines = ["foo", "bar foo", "foo foo"].map((text) => ({ itemKey: "k", text }));
		const all = findSearchMatches(lines, "foo");
		const tail = findSearchMatches(lines, "foo", 1);
		expect(tail).toEqual(all.filter((m) => m.line >= 1));
		expect(findSearchMatches(lines, "foo", 0).concat()).toEqual(all);
	});
});

/** The pre-#535 implementation: wrap every row of the whole stdout, then slice. */
function referenceStdout(stdout: string, columns: number, cap: number): string | undefined {
	const rowCap = Math.max(0, Math.min(15, cap));
	if (!stdout || rowCap <= 0) return undefined;
	const wrapColumn = Math.max(1, columns - 4);
	const rows: string[] = [];
	for (const line of stripTerminalControlSequences(stdout).split("\n")) {
		rows.push(...wrapLineAtWidth(expandTabs(line), wrapColumn));
	}
	if (rows.length > rowCap) {
		return `${rows.slice(-rowCap).join("\n")}\n... (showing last ${rowCap} lines)`;
	}
	return rows.join("\n");
}

describe("formatToolCardStdout (#535)", () => {
	it("matches the full-wrap reference on arbitrary output", () => {
		fc.assert(
			fc.property(
				fc.array(
					fc.oneof(
						fc.string({ maxLength: 120 }),
						fc.constantFrom("\n", "\t", "\r", "\u001B[31m", "\u001B[0m", "x".repeat(200)),
					),
					{ maxLength: 40 },
				),
				fc.integer({ min: 1, max: 120 }),
				fc.integer({ min: -2, max: 20 }),
				(parts, columns, cap) => {
					const stdout = parts.join("");
					expect(formatToolCardStdout(stdout, columns, cap)).toEqual(
						referenceStdout(stdout, columns, cap),
					);
				},
			),
			{ numRuns: 300 },
		);
	});

	it("wraps only the rows it shows, however long the tail", () => {
		const stdout = Array.from({ length: 50_000 }, (_, i) => `row ${i}`).join("\n");
		const out = formatToolCardStdout(stdout, 80, 15) ?? "";
		expect(out.split("\n")).toHaveLength(16);
		expect(out).toContain("row 49999");
		expect(out).not.toContain("row 49984\n");
	});
});

describe("formatToolCardHeader (#535)", () => {
	it("advances glyph and elapsed without changing the args text", () => {
		const base = {
			toolName: "boundless_bash",
			startTime: 0,
			argsSummary: "bun test\nmore",
			terminalColumns: 60,
		};
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the live header is SGR-styled (#626)
		const strip = (s: string) => s.replace(/\u001B\[[0-9;]*m/g, "");
		const a = strip(formatToolCardHeader({ ...base, frame: 0, now: 1_000 }));
		const b = strip(formatToolCardHeader({ ...base, frame: 1, now: 2_000 }));
		expect(a.startsWith(`${spinnerGlyph(0)} 1s`)).toBe(true);
		expect(b.startsWith(`${spinnerGlyph(1)} 2s`)).toBe(true);
		expect(a).toContain("bun test …");
		expect(a.slice(a.indexOf("bun"))).toBe(b.slice(b.indexOf("bun")));
		expect(a).not.toContain("more");
	});

	it("never exceeds the column budget", () => {
		for (const columns of [10, 20, 40, 80]) {
			const header = formatToolCardHeader({
				toolName: "boundless_bash",
				startTime: 0,
				argsSummary: "x".repeat(500),
				terminalColumns: columns,
				frame: 3,
				now: 0,
			});
			// biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR from the dimmed args
			const plain = header.replace(/\u001B\[[0-9;]*m/g, "");
			expect(plain.length).toBeLessThanOrEqual(columns);
		}
	});
});

describe("applyStdoutUpdates (#535)", () => {
	const tool = (): InFlightTool => ({
		controller: new AbortController(),
		toolName: "bash",
		startTime: 0,
		args: {},
	});

	it("updates immutably and skips finished calls", () => {
		const original = tool();
		const prev = new Map([["a", original]]);
		const next = applyStdoutUpdates(
			prev,
			new Map([
				["a", { stdout: "hi", seq: 3 }],
				["gone", { stdout: "x", seq: 1 }],
			]),
		);
		expect(next).not.toBe(prev);
		expect(next.get("a")).toMatchObject({ stdout: "hi", stdoutSeq: 3 });
		expect(original.stdout).toBeUndefined();
		expect(next.has("gone")).toBe(false);
		expect(applyStdoutUpdates(prev, new Map([["gone", { stdout: "x", seq: 1 }]]))).toBe(prev);
	});
});

function manualTimers() {
	let armed: (() => void) | null = null;
	const timers: FrameClockTimers = {
		setInterval: (fn) => {
			armed = fn;
			return 1;
		},
		clearInterval: () => {
			armed = null;
		},
	};
	return { timers, fire: () => armed?.() };
}

describe("useStreamingOutput frame coalescing (#535)", () => {
	it("folds a burst of deltas into one state update per frame", async () => {
		const listeners = new Map<string, Set<(d: unknown) => void>>();
		const client = {
			on: vi.fn((event: string, h: (d: unknown) => void) => {
				if (!listeners.has(event)) listeners.set(event, new Set());
				listeners.get(event)?.add(h);
			}),
			off: vi.fn((event: string, h: (d: unknown) => void) => listeners.get(event)?.delete(h)),
		};
		const emit = (event: string, data: unknown) => {
			for (const h of listeners.get(event) ?? []) h(data);
		};
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		let renders = 0;
		let latest: StreamingOutput = EMPTY_STREAMING_OUTPUT;
		function Harness() {
			latest = useStreamingOutput(client as unknown as BoundClient, "t1", clock);
			renders += 1;
			return <Text>{latest.text.length}</Text>;
		}
		const view = render(<Harness />);
		await new Promise((r) => setTimeout(r, 20));
		const baseline = renders;
		for (let i = 0; i < 500; i++) {
			emit("stream:chunk", { thread_id: "t1", chunk: { type: "text", content: "x" } });
		}
		await new Promise((r) => setTimeout(r, 20));
		expect(renders).toBe(baseline); // nothing until the frame
		t.fire();
		await new Promise((r) => setTimeout(r, 20));
		expect(latest.text.length).toBe(500);
		expect(renders - baseline).toBeLessThanOrEqual(2);
		// A persisted assistant row clears the preview and drops a pending flush.
		emit("stream:chunk", { thread_id: "t1", chunk: { type: "text", content: "y" } });
		emit("message:created", { thread_id: "t1", role: "assistant" });
		t.fire();
		await new Promise((r) => setTimeout(r, 20));
		expect(latest).toEqual(EMPTY_STREAMING_OUTPUT);
		view.unmount();
	});
});

describe("useStreamingOutput smoothing (#587)", () => {
	function setup() {
		const listeners = new Map<string, Set<(d: unknown) => void>>();
		const client = {
			on: vi.fn((event: string, h: (d: unknown) => void) => {
				if (!listeners.has(event)) listeners.set(event, new Set());
				listeners.get(event)?.add(h);
			}),
			off: vi.fn((event: string, h: (d: unknown) => void) => listeners.get(event)?.delete(h)),
		};
		const emit = (event: string, data: unknown) => {
			for (const h of listeners.get(event) ?? []) h(data);
		};
		const t = manualTimers();
		const clock = createFrameClock({ timers: t.timers });
		let now = 0;
		const smoothing = { now: () => now };
		const state = { latest: EMPTY_STREAMING_OUTPUT };
		function Harness() {
			state.latest = useStreamingOutput(client as unknown as BoundClient, "t1", clock, smoothing);
			return <Text>{state.latest.text.length}</Text>;
		}
		const view = render(<Harness />);
		const frame = async () => {
			now += 64;
			t.fire();
			await new Promise((r) => setTimeout(r, 10));
		};
		const text = (content: string) =>
			emit("stream:chunk", { thread_id: "t1", chunk: { type: "text", content } });
		return { view, emit, frame, text, clock, state };
	}

	it("reveals a burst across frames, then a tool call flushes the rest", async () => {
		const h = setup();
		await new Promise((r) => setTimeout(r, 20));
		h.text("x".repeat(2000));
		await h.frame();
		const first = h.state.latest.text.length;
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(2000);
		expect(h.clock.isRunning()).toBe(true);
		h.emit("stream:chunk", { thread_id: "t1", chunk: { type: "tool_use_start", id: "c1" } });
		await new Promise((r) => setTimeout(r, 10));
		expect(h.state.latest.text.length).toBe(2000);
		expect(h.clock.isRunning()).toBe(false);
		h.view.unmount();
	});

	it("drains to the full text without further chunks and stops the clock", async () => {
		const h = setup();
		await new Promise((r) => setTimeout(r, 20));
		h.text("y".repeat(800));
		for (let i = 0; i < 20 && h.clock.isRunning(); i++) await h.frame();
		expect(h.state.latest.text).toBe("y".repeat(800));
		expect(h.clock.isRunning()).toBe(false);
		h.view.unmount();
	});

	it("a persisted row clears buffered text and unmount cancels the frame", async () => {
		const h = setup();
		await new Promise((r) => setTimeout(r, 20));
		h.text("z".repeat(2000));
		await h.frame();
		h.emit("message:created", { thread_id: "t1", role: "assistant" });
		await new Promise((r) => setTimeout(r, 10));
		expect(h.state.latest).toEqual(EMPTY_STREAMING_OUTPUT);
		expect(h.clock.isRunning()).toBe(false);
		h.text("again");
		expect(h.clock.isRunning()).toBe(true);
		h.view.unmount();
		expect(h.clock.isRunning()).toBe(false);
	});

	it("shouldSmoothTuiStream requires a TTY outside tests", () => {
		expect(shouldSmoothTuiStream({ NODE_ENV: "production" }, true)).toBe(true);
		expect(shouldSmoothTuiStream({ NODE_ENV: "production" }, false)).toBe(false);
		expect(shouldSmoothTuiStream({ NODE_ENV: "test" }, true)).toBe(false);
		expect(shouldSmoothTuiStream({}, undefined)).toBe(false);
	});
});

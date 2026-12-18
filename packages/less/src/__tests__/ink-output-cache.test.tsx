import { expect, test } from "bun:test";
import { Box, renderToString, Text, Transform } from "ink";
import Output from "../../node_modules/ink/build/output.js";
import { installInkOutputCache } from "../tui/util/ink-output-cache";

function frame(text: string) {
	const out = new Output({ width: 40, height: 1 });
	out.write(0, 0, text, { transformers: [] });
	out.get();
	return Reflect.get(out, "caches").styledChars.get(text);
}

test("Ink reuses parsed characters for consecutive frames only and releases them on uninstall", () => {
	const original = Output.prototype.get;
	const stop = installInkOutputCache();
	try {
		const a = frame("駅");
		expect(a).toBeDefined();
		expect(frame("駅")).toBe(a);
		expect(frame("駅")).toBe(a);
		frame("other");
		expect(frame("駅")).not.toBe(a);
		const long = "x".repeat(8192);
		expect(frame(long)).not.toBe(frame(long));
	} finally {
		stop();
	}
	expect(Output.prototype.get).toBe(original);
});

test("real Ink renderer hits the same Output and preserves bytes across clipping, transforms and resize", () => {
	let calls = 0;
	function sequence() {
		calls = 0;
		return [25, 25, 12, 18, 12, 25].map((columns, i) =>
			renderToString(
				<Box width={columns} flexDirection="column" overflow="hidden">
					<Text>{"\x1b[31m東京👩‍💻e\u0301\x1b[0m\n  端"}</Text>
					<Box width={8} overflow="hidden" contentOffsetX={1}>
						<Text wrap="truncate">駅前広場です</Text>
					</Box>
					<Transform transform={(s) => `${s}${++calls}`}>
						<Text>same</Text>
					</Transform>
					<Text>{i % 2 ? "⠋" : "⠙"}</Text>
					<Box position="absolute" marginLeft={i}>
						<Text>!</Text>
					</Box>
				</Box>,
				{ columns },
			),
		);
	}
	const reference = sequence();
	const stop = installInkOutputCache();
	try {
		expect(sequence()).toEqual(reference);
		const a = frame("identity");
		renderToString(<Text>identity</Text>);
		expect(frame("identity")).toBe(a);
		renderToString(<Text>different</Text>);
		expect(frame("identity")).not.toBe(a);
	} finally {
		stop();
	}
});

function clippedFrame(lines: string[], from = 1, to = 5) {
	const out = new Output({ width: 16, height: lines.length });
	out.clip({ x1: from, x2: to, y1: undefined, y2: undefined });
	for (const [y, line] of lines.entries()) out.write(0, y, line, { transformers: [] });
	out.unclip();
	return out;
}

function withSliceCounter(run: (count: () => number) => void) {
	const original = Output.prototype.sliceLineToColumns;
	let misses = 0;
	Output.prototype.sliceLineToColumns = function (line, from, to) {
		misses++;
		return original.call(this, line, from, to);
	};
	try {
		run(() => misses);
	} finally {
		Output.prototype.sliceLineToColumns = original;
	}
}

test("column cache keys on line and both bounds, including empty slice results", () => {
	withSliceCounter((count) => {
		const stop = installInkOutputCache();
		try {
			const first = clippedFrame(["abcdef", "abcdef", "a"]).get();
			expect(count()).toBe(2);
			expect(clippedFrame(["abcdef", "abcdef", "a"]).get()).toEqual(first);
			expect(count()).toBe(2);
			expect(clippedFrame(["abcdeg"]).get().output).toBe(" bcde");
			expect(clippedFrame(["abcdeg"], 2, 5).get().output).toBe("  cde");
			expect(clippedFrame(["abcdeg"], 2, 6).get().output).toBe("  cdeg");
			expect(count()).toBe(5);
		} finally {
			stop();
		}
	});
});

test("column cache drops unused entries and bounds retained entry count and text", () => {
	withSliceCounter((count) => {
		const stop = installInkOutputCache();
		try {
			const line = "abcdef";
			clippedFrame([line]).get();
			new Output({ width: 1, height: 1 }).get();
			clippedFrame([line]).get();
			expect(count()).toBe(2);

			const short = Array.from({ length: 2049 }, (_, i) => i.toString(36).padStart(3, "0"));
			clippedFrame(short).get();
			const afterShort = count();
			clippedFrame([short[0], short[2048]]).get();
			expect(count() - afterShort).toBe(1);

			const large = Array.from({ length: 9 }, (_, i) => `${i}${"x".repeat(3999)}`);
			clippedFrame(large).get();
			const afterLarge = count();
			clippedFrame([large[0], large[8]]).get();
			expect(count() - afterLarge).toBe(1);

			const oversized = "x".repeat(4097);
			const beforeOversized = count();
			expect(clippedFrame([oversized]).get().output).toBe(" xxxx");
			expect(clippedFrame([oversized]).get().output).toBe(" xxxx");
			expect(count() - beforeOversized).toBe(2);
		} finally {
			stop();
		}
	});
});

test("column hook is frame-scoped, restores on uninstall, and can be disabled independently", () => {
	withSliceCounter((count) => {
		const original = Output.prototype.sliceLineToColumns;
		const stop = installInkOutputCache();
		try {
			expect(Output.prototype.sliceLineToColumns).not.toBe(original);
			for (let i = 0; i < 2; i++) {
				const out = new Output({ width: 10, height: 1 });
				expect(out.sliceLineToColumns("abcdef", 1, 5)).toBe("bcde");
			}
			clippedFrame(["abcdef"]).get();
			clippedFrame(["abcdef"]).get();
			expect(count()).toBe(3);
		} finally {
			stop();
		}
		expect(Output.prototype.sliceLineToColumns).toBe(original);
		const restart = installInkOutputCache();
		try {
			clippedFrame(["abcdef"]).get();
			expect(count()).toBe(4);
		} finally {
			restart();
		}
		const stopWithoutClip = installInkOutputCache({ clip: false });
		try {
			expect(Output.prototype.sliceLineToColumns).toBe(original);
			const parsed = frame("abcdef");
			expect(frame("abcdef")).toBe(parsed);
			clippedFrame(["abcdef"]).get();
			clippedFrame(["abcdef"]).get();
			expect(count()).toBe(6);
		} finally {
			stopWithoutClip();
		}
	});
});

test("an unpatchable Ink slice method leaves frame caching and rendering intact", () => {
	const prototype = Output.prototype;
	const descriptor = Object.getOwnPropertyDescriptor(prototype, "sliceLineToColumns");
	if (!descriptor) throw new Error("Ink slice method is missing");
	const stock = clippedFrame(["abcdef"]).get();
	Object.defineProperty(prototype, "sliceLineToColumns", { writable: false });
	try {
		const stop = installInkOutputCache();
		try {
			expect(prototype.sliceLineToColumns).toBe(descriptor.value);
			const parsed = frame("abcdef");
			expect(frame("abcdef")).toBe(parsed);
			expect(clippedFrame(["abcdef"]).get()).toEqual(stock);
		} finally {
			stop();
		}
	} finally {
		Object.defineProperty(prototype, "sliceLineToColumns", descriptor);
	}
});

test("fallback and failed renders do not leave stale column entries", () => {
	withSliceCounter((count) => {
		const stop = installInkOutputCache();
		try {
			const out = clippedFrame(["abcdef"]);
			const result = out.get();
			expect(out.get()).toEqual(result); // already-populated Ink cache layout
			expect(clippedFrame(["abcdef"]).get()).toEqual(result);
			expect(count()).toBe(3);

			const failing = clippedFrame(["abcdef"]);
			failing.write(0, 0, "fail", {
				transformers: [
					() => {
						throw new Error("render failed");
					},
				],
			});
			expect(() => failing.get()).toThrow("render failed");
			expect(new Output({ width: 10, height: 1 }).sliceLineToColumns("abcdef", 1, 5)).toBe("bcde");
			expect(clippedFrame(["abcdef"]).get()).toEqual(result);
			expect(count()).toBe(5);
		} finally {
			stop();
		}
	});
});

test("column clipping matches stock Ink and clip:false across nested clips, wide edges and transforms", () => {
	function sequence() {
		const calls: Array<[string, number]> = [];
		const results = [1, 1, 2, 3, 3, 0, 1].map((edge, i) => {
			const out = new Output({ width: i < 5 ? 12 : 7, height: 4 });
			out.clip({ x1: edge, x2: 7, y1: 0, y2: 3 });
			out.clip({ x1: 0, x2: i === 4 ? 3 : 6, y1: 1, y2: undefined });
			out.write(0, 0, "\x1b[44m東京👩‍💻e\u0301\n駅前広場\n\u200b端🇯🇵\x1b[0m", {
				transformers: [
					(line, row) => {
						calls.push([line, row]);
						return `${line}${i}`;
					},
				],
			});
			out.unclip();
			out.write(4, 2, "!", { transformers: [] });
			out.unclip();
			return out.get();
		});
		return { calls, results };
	}
	const stock = sequence();
	expect(stock.calls.length).toBeGreaterThan(0);
	for (const options of [undefined, { clip: false }]) {
		const stop = installInkOutputCache(options);
		try {
			expect(sequence()).toEqual(stock);
		} finally {
			stop();
		}
	}
});

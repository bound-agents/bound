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

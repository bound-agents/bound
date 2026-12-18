import { expect, test } from "bun:test";
import { Box, renderToString, Text } from "ink";
import { ViewportRow, ViewportRows } from "../tui/components/ViewportRow";
import { renderScrollbar } from "../tui/util/fullscreen";
import type { TranscriptLine } from "../tui/util/viewport";

// The per-row layout ViewportRows replaced: each row a Box carrying its own scrollbar cell.
function LegacyRows({
	lines,
	scrollbar,
	columns,
}: {
	lines: TranscriptLine[];
	scrollbar: string[] | null;
	columns: number;
}) {
	return (
		<>
			{lines.map((line, i) =>
				scrollbar ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: positional fixture rows
					<Box key={i} flexDirection="row">
						<Box width={columns} flexShrink={0}>
							<ViewportRow line={line} text={line.text} columns={columns} />
						</Box>
						<Text dimColor>{scrollbar[i]}</Text>
					</Box>
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: positional fixture rows
					<ViewportRow key={i} line={line} text={line.text} columns={columns} />
				),
			)}
		</>
	);
}

const texts = [
	"",
	"plain row",
	"\x1b[1;38;2;200;100;50mbold colored\x1b[0m tail",
	"東京駅前広場👩‍💻 wide glyphs that run past the edge of the transcript column",
	"x".repeat(200),
	"   ",
	"\x1b[2mdim\x1b[0m e\u0301 combining",
];

test("scrollbar column paints the same bytes as the per-row scrollbar layout", () => {
	for (const columns of [1, 8, 30, 79]) {
		for (const count of [1, 3, texts.length]) {
			for (const top of [0, 5]) {
				const lines: TranscriptLine[] = texts
					.slice(0, count)
					.map((text, i) => ({ itemKey: `k${i}`, text }));
				for (const scrollbar of [renderScrollbar(count * 4, count, top), null]) {
					const width = columns + (scrollbar ? 1 : 0);
					const ours = renderToString(
						<Box flexDirection="column" width={width}>
							<ViewportRows
								lines={lines}
								top={top}
								paint={(l) => l.text}
								scrollbar={scrollbar}
								columns={columns}
							/>
						</Box>,
						{ columns: width },
					);
					const legacy = renderToString(
						<Box flexDirection="column" width={width}>
							<LegacyRows lines={lines} scrollbar={scrollbar} columns={columns} />
						</Box>,
						{ columns: width },
					);
					expect(ours).toBe(legacy);
				}
			}
		}
	}
});

test("rows paint through the paint callback with their transcript index", () => {
	const lines: TranscriptLine[] = [
		{ itemKey: "a", text: "alpha" },
		{ itemKey: "b", text: "beta" },
	];
	const seen: number[] = [];
	const out = renderToString(
		<Box flexDirection="column" width={11}>
			<ViewportRows
				lines={lines}
				top={7}
				paint={(l, i) => {
					seen.push(i);
					return `${i}:${l.text}`;
				}}
				scrollbar={["┃", "│"]}
				columns={10}
			/>
		</Box>,
		{ columns: 11 },
	);
	expect(seen).toEqual([7, 8]);
	expect(Bun.stripANSI(out)).toBe("7:alpha   ┃\n8:beta    │");
});

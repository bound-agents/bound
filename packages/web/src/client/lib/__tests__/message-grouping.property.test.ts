import { expect, it } from "bun:test";
import fc from "fast-check";
import {
	contentPreviewText,
	groupMessages,
	toolUseIdsInItem,
	UNREADABLE_CONTENT_PLACEHOLDER,
} from "../message-grouping";

const id = fc.constantFrom("0", "1", "-1", "", "__proto__", ":,=[]");
const row = fc.record({
	kind: fc.constantFrom("plain", "result", "broken", "call", "yard", "aux", "list"),
	text: fc.constantFrom("", " ", "hi", " [x] "),
	callIds: fc.array(id, { minLength: 1, maxLength: 3 }),
	timed: fc.boolean(),
});

it("partitions visible messages at the exact adjacent boundaries and honors empty panel overrides", () => {
	fc.assert(
		fc.property(
			fc.array(row, { minLength: 3, maxLength: 12 }),
			fc.array(id, { minLength: 1, maxLength: 5 }),
			(rows, panelIds) => {
				const messages = rows.map(({ kind, text, callIds, timed }, i) => ({
					id: String(i),
					created_at: timed ? new Date(i).toISOString() : undefined,
					role: kind === "plain" ? "assistant" : kind === "result" ? "tool_result" : "tool_call",
					content:
						kind === "broken"
							? '[{"type":'
							: kind === "plain"
								? text
								: JSON.stringify([
										{ type: "text", text },
										...callIds.map((id) => ({
											type: "tool_use",
											id,
											name:
												kind === "yard"
													? "yard"
													: kind === "aux" || kind === "list"
														? "aux"
														: "read",
											input: { action: kind === "aux" ? "invoke" : "list" },
										})),
									]),
				}));
				for (const ids of [new Set(panelIds), new Set<string>()]) {
					const visible = rows
						.map((row, i) => ({ ...row, i }))
						.filter((row) => row.kind !== "result");
					const partitions: number[][] = [];
					for (const [index, row] of visible.entries()) {
						const prev = visible[index - 1];
						const prevAnchor =
							prev &&
							(prev.kind === "yard" ||
								prev.kind === "aux" ||
								(prev.kind !== "broken" && prev.callIds.some((id) => ids.has(id))));
						if (
							!prev ||
							prev.kind === "plain" ||
							prevAnchor ||
							row.kind === "plain" ||
							(row.kind !== "broken" && row.text.trim())
						)
							partitions.push([]);
						partitions.at(-1)?.push(row.i);
					}
					const items = groupMessages(messages, { splitAfterToolUseIds: ids });
					expect(items).toEqual(
						partitions.map((indices) => {
							const first = messages[indices[0]];
							const base = { key: first.id, earliest: first.created_at };
							if (first.role !== "tool_call") return { ...base, kind: "message", msg: first };
							const group = indices.map((i) => messages[i]);
							return {
								...base,
								kind: "toolGroup",
								messages: group,
								timestamps: group.flatMap((m) => (m.created_at ? [m.created_at] : [])),
							};
						}),
					);
					expect(items.flatMap(toolUseIdsInItem)).toEqual(
						visible.flatMap((row) =>
							row.kind === "broken" || row.kind === "plain" ? [] : row.callIds,
						),
					);
				}
			},
		),
		{ numRuns: 150 },
	);
});

it("previews independently generated blocks and detects truncated block-array serialization", () => {
	const blocks = fc.array(
		fc.tuple(
			fc.constantFrom("text", "image", "video"),
			fc.constantFrom("a", " [x] ", "🚆", "", " "),
		),
		{ minLength: 1, maxLength: 6 },
	);
	fc.assert(
		fc.property(blocks, (sample) => {
			const raw = JSON.stringify(
				sample.map(([kind, text]) =>
					kind === "video"
						? { type: "document", source: { media_type: "video/mp4" } }
						: { type: kind, text },
				),
			);
			const expected = sample.flatMap(([kind, text]) =>
				kind !== "text" ? [`[${kind}]`] : text.trim() ? [text] : [],
			);
			expect(contentPreviewText(raw)).toBe(expected.length ? expected.join(" ") : raw);
			expect(contentPreviewText(raw.slice(0, -1))).toBe(UNREADABLE_CONTENT_PLACEHOLDER);
		}),
		{ numRuns: 90 },
	);
});

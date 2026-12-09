import { expect, test } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import fc from "fast-check";
import { findHistoryBoundary, isWireLegalHistoryOpener } from "../history-boundary";

const role = fc.constantFrom<LLMMessage["role"]>(
	"user",
	"assistant",
	"developer",
	"tool_call",
	"tool_result",
	"cache",
);

test("history boundary finds the longest affordable suffix before user anchoring", () => {
	fc.assert(
		fc.property(
			fc.array(fc.tuple(role, fc.integer({ min: 0, max: 5 })), { maxLength: 12 }),
			(rows) => {
				const messages = rows.map(([r], i) => ({ role: r, content: String(i) }));
				const tokens = rows.map(([, n]) => n);
				const positions = Array.from({ length: rows.length + 1 }, (_, i) => i);
				const users = positions.filter((i) => messages[i]?.role === "user");
				const total = tokens.reduce((a, b) => a + b, 0);
				for (let budget = 0; budget <= total + 1; budget++) {
					const n = rows.length;
					const floor = Math.max(0, n - 2);
					const cut =
						positions.find(
							(i) => i === floor || tokens.slice(i).reduce((a, b) => a + b, 0) <= budget,
						) ?? n;
					const expected =
						users.find((i) => i >= cut) ??
						users.at(-1) ??
						positions.find((i) => i >= cut && messages[i]?.role !== "tool_result");
					const visited: number[] = [];
					const lazy = findHistoryBoundary(
						messages,
						(msg, i) => {
							expect(msg).toBe(messages[i]);
							visited.push(i);
							return tokens[i];
						},
						budget,
					);
					const lastVisited = Math.max(
						0,
						(positions.find((i) => tokens.slice(i).reduce((a, b) => a + b, 0) <= budget) ?? n) - 1,
					);
					expect(visited).toEqual(positions.slice(lastVisited, n).reverse());
					expect(lazy).toBe(expected);
					expect(findHistoryBoundary(messages, tokens, budget)).toBe(expected);
					// The internal cache marker is intentionally not a provider opener.
					expect(isWireLegalHistoryOpener(messages, lazy)).toBe(
						!["cache", "tool_result"].includes(messages[lazy]?.role),
					);
				}
			},
		),
		{ numRuns: 45 },
	);
});

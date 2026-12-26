import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	type BackendCapabilities,
	PROVIDER_REQUEST_IMAGE_BASE64_MAX_BYTES as CAP,
	type LLMMessage,
} from "@bound/llm";
import fc from "fast-check";
import { getMessageSourceId, recordMessageSourceId } from "../source-locator";
import { substituteWarmDelta } from "../warm-reduction";

function image(size: number) {
	return {
		type: "image" as const,
		source: { type: "base64" as const, media_type: "image/png" as const, data: "A".repeat(size) },
	};
}

const almostFull = [CAP - 4, CAP, CAP + 4].map(image);

test("warm deltas respect the bytes already spent by carried images across complete tool pairs", () => {
	fc.assert(
		fc.property(
			fc.constantFrom(-1, 0, 1, 2),
			fc.array(fc.constantFrom(4, 8, 12), { minLength: 1, maxLength: 3 }),
			(baseIndex, sizes) => {
				const base = almostFull[baseIndex];
				using db = new Database(":memory:");
				const carried: LLMMessage[] = base ? [{ role: "user", content: [base] }] : [];
				const blocks = sizes.map((size, i) => ({ id: String(i), image: image(size) }));
				const delta: LLMMessage[] = [
					{
						role: "tool_call",
						content: blocks.map(({ id }) => ({ type: "tool_use", id, name: "probe", input: {} })),
					},
					...blocks.map(({ id, image }): LLMMessage => ({
						role: "tool_result",
						tool_use_id: id,
						content: [image],
					})),
				];
				for (const [i, message] of delta.entries()) recordMessageSourceId(message, `row-${i}`);
				let occupied = base?.source.data.length ?? 0;
				const kept = sizes
					.toReversed()
					.map((n) => {
						if (occupied !== 0 && occupied + n > CAP) return false;
						occupied += n;
						return true;
					})
					.reverse();
				const result = substituteWarmDelta({
					delta,
					carried,
					targetCapabilities: { vision: true } as BackendCapabilities,
					db,
					caller: { threadId: null },
				});
				expect(result.messages[0]).toBe(delta[0]);
				expect(result.messages.slice(1).map((m) => m.content[0])).toEqual(
					kept.map((keep, i) =>
						keep
							? blocks[i].image
							: {
									type: "text",
									text: `[Image omitted to stay within request size limit: image (${sizes[i]} bytes base64)]`,
								},
					),
				);
				expect(result.messages.map((m) => m.tool_use_id)).toEqual(delta.map((m) => m.tool_use_id));
				expect(result.messages.map(getMessageSourceId)).toEqual(delta.map(getMessageSourceId));
				expect(carried[0]?.content[0]).toBe(base);
				expect(delta.slice(1).map((m) => m.content[0])).toEqual(blocks.map((b) => b.image));
			},
		),
		{ numRuns: 24 },
	);
});

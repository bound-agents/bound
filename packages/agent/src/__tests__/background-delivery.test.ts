import { describe, expect, it } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import type { Message } from "@bound/shared";
import { backgroundDeliveryOf, projectBackgroundDeliveries } from "../background-delivery";
import { findStaleAnchorTurnStart } from "../history-boundary";

const row = (id: string, role: string, created: string, extra: Partial<Message> = {}): Message =>
	({
		id,
		thread_id: "t",
		role,
		content: `${id}-content`,
		model_id: null,
		tool_name: null,
		created_at: created,
		modified_at: created,
		host_origin: "h",
		deleted: 0,
		exit_code: null,
		metadata: null,
		...extra,
	}) as Message;

const delivered = (id: string, created: string, at: string, exit = 0) =>
	row(id, "tool_result", created, {
		tool_name: id,
		content: `${id} result`,
		exit_code: exit,
		metadata: JSON.stringify({
			background_placeholder: `${id} running`,
			background_delivered_at: at,
		}),
	});

describe("#1099 projectBackgroundDeliveries", () => {
	it("never splits a call from its results when a result arrives during a tool round", () => {
		const rows = [
			delivered("a", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:03.500Z"),
			row("c", "tool_call", "2026-01-01T00:00:03.000Z"),
			row("r1", "tool_result", "2026-01-01T00:00:04.000Z"),
			row("r2", "tool_result", "2026-01-01T00:00:05.000Z"),
			row("u", "user", "2026-01-01T00:00:06.000Z"),
		];
		const out = projectBackgroundDeliveries(rows).messages.map((m) => `${m.role}:${m.id}`);
		expect(out).toEqual([
			"tool_result:a",
			"tool_call:c",
			"tool_result:r1",
			"tool_result:r2",
			"developer:a",
			"user:u",
		]);
	});

	it("places two results at once by instant then id, with an error marker", () => {
		const rows = [
			delivered("b", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:09.000Z", 1),
			delivered("a", "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:09.000Z"),
			row("x", "assistant", "2026-01-01T00:00:03.000Z"),
		];
		const { messages, projected } = projectBackgroundDeliveries(rows);
		expect(messages.map((m) => `${m.role}:${m.id}`)).toEqual([
			"tool_result:b",
			"tool_result:a",
			"assistant:x",
			"developer:a",
			"developer:b",
		]);
		expect(messages[0].content).toBe("b running");
		expect(messages[4].content).toContain("It ended with an error.");
		expect(messages[4].content).toContain("b result");
		expect(projected).toEqual({ ids: ["a", "b"], through: "2026-01-01T00:00:09.000Z" });
	});

	it("keeps block content as blocks behind a leading text block", () => {
		const image = { type: "image", source: { type: "file_ref", file_id: "f1" } };
		const { messages } = projectBackgroundDeliveries([
			{
				...delivered("a", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:09.000Z"),
				content: JSON.stringify([image]),
			},
		]);
		const blocks = JSON.parse(messages[1].content);
		expect(blocks).toHaveLength(2);
		expect(blocks[0].type).toBe("text");
		expect(blocks[0].text).toContain("this is the call's actual result");
		expect(blocks[1]).toEqual(image);
	});

	it("leaves redacted, deleted, early and old rows in place", () => {
		const d = delivered("a", "2026-01-01T00:00:01.000Z", "2026-01-01T00:00:09.000Z");
		expect(backgroundDeliveryOf({ ...d, content: "[redacted]" })).toBeNull();
		expect(backgroundDeliveryOf({ ...d, deleted: 1 })).toBeNull();
		expect(backgroundDeliveryOf({ ...d, metadata: '{"background_delivered":true}' })).toBeNull();
		expect(backgroundDeliveryOf(d)).not.toBeNull();
	});

	const roles = (ms: Message[]) =>
		ms.map((m) => ({ role: m.role, content: m.content }) as unknown as LLMMessage);

	it("a projected result after a finished reply counts as a wakeup", () => {
		const { messages } = projectBackgroundDeliveries([
			row("u", "user", "2026-01-01T00:00:00.000Z"),
			row("c", "tool_call", "2026-01-01T00:00:01.000Z"),
			delivered("a", "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:09.000Z"),
			row("x", "assistant", "2026-01-01T00:00:03.000Z"),
		]);
		expect(findStaleAnchorTurnStart(roles(messages))).toBe(4);
	});

	it("a projected result during an active turn leaves the anchor live", () => {
		const { messages } = projectBackgroundDeliveries([
			row("u", "user", "2026-01-01T00:00:00.000Z"),
			row("c", "tool_call", "2026-01-01T00:00:01.000Z"),
			delivered("a", "2026-01-01T00:00:02.000Z", "2026-01-01T00:00:02.500Z"),
			row("c2", "tool_call", "2026-01-01T00:00:03.000Z"),
			row("r2", "tool_result", "2026-01-01T00:00:04.000Z"),
		]);
		expect(messages.map((m) => m.role)).toEqual([
			"user",
			"tool_call",
			"tool_result",
			"developer",
			"tool_call",
			"tool_result",
		]);
		expect(findStaleAnchorTurnStart(roles(messages))).toBe(-1);
	});
});

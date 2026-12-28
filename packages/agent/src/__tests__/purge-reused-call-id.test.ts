import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { Message } from "@bound/shared";
import { substitutePurgedMessages } from "../purge-substitution";
import { createPurgeTool } from "../tools/purge";

// A purge takes the result of the purged call, also when calls share an ID (#1021).

const CALL = "call_1";
let clock = 0;
beforeEach(() => {
	clock = Date.parse("2026-12-27T00:00:00.000Z");
});

function row(id: string, role: Message["role"], answers?: string, content = id): Message {
	const at = new Date(clock++).toISOString();
	return {
		id,
		thread_id: "t",
		role,
		content:
			role === "tool_call"
				? JSON.stringify([{ type: "tool_use", id: CALL, name: "read", input: {} }])
				: content,
		model_id: null,
		tool_name: role === "tool_result" ? CALL : null,
		created_at: at,
		modified_at: at,
		host_origin: "h",
		deleted: 0,
		exit_code: null,
		metadata: answers ? JSON.stringify({ call_message: answers }) : null,
	};
}
const purge = (...ids: string[]) =>
	row("p", "purge", undefined, JSON.stringify({ target_ids: ids, summary: "s" }));
const left = (messages: Message[]) =>
	substitutePurgedMessages({ messages, threadId: "t" })
		.map((m) => m.id)
		.filter((id) => !id.startsWith("purge-summary"));

describe("purge with a reused call ID (#1021)", () => {
	const named = () => [
		row("A", "tool_call"),
		row("rA", "tool_result", "A"),
		row("B", "tool_call"),
		row("rB", "tool_result", "B"),
	];

	it.each([
		["A", ["B", "rB"]],
		["rA", ["B", "rB"]],
		["B", ["A", "rA"]],
		["rB", ["A", "rA"]],
	])("purging %s leaves exactly the other pair", (target, rest) => {
		expect(left([...named(), purge(target)])).toEqual(rest);
	});

	it("goes by the name when the results arrived in the other order", () => {
		const rows = [
			row("A", "tool_call"),
			row("B", "tool_call"),
			row("rB", "tool_result", "B"),
			row("rA", "tool_result", "A"),
		];
		expect(left([...rows, purge("A")])).toEqual(["B", "rB"]);
	});

	it("does not remove a result whose call is not in the context with another call", () => {
		const rows = [
			row("r", "tool_result", "gone"),
			row("B", "tool_call"),
			row("rB", "tool_result", "B"),
		];
		expect(left([...rows, purge("B")])).toEqual(["r"]);
	});

	it("keeps the old rule for an unnamed result next to a named one", () => {
		const rows = [
			row("A", "tool_call"),
			row("old", "tool_result"),
			row("B", "tool_call"),
			row("rB", "tool_result", "B"),
		];
		expect(left([...rows, purge("B")])).toEqual(["A"]);
		expect(left([...rows, purge("A")])).toEqual(["old", "B", "rB"]);
	});

	it("removes every result that names the purged call", () => {
		expect(left([...named(), row("rA2", "tool_result", "A"), purge("A")])).toEqual(["B", "rB"]);
	});

	it("keeps the old rule when no result names its call: the last call with the ID wins", () => {
		const rows = [
			row("A", "tool_call"),
			row("r1", "tool_result"),
			row("B", "tool_call"),
			row("r2", "tool_result"),
		];
		expect(left([...rows, purge("B")])).toEqual(["A"]);
		expect(left([...rows, purge("A")])).toEqual(["r1", "B", "r2"]);
	});
});

describe("the purge tool stores the result of the purged call (#1021)", () => {
	let db: Database;
	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
	});
	afterEach(() => db.close());

	const targets = async (rows: Message[], id: string) => {
		for (const message of rows) insertRow(db, "messages", { ...message }, "h");
		const tool = createPurgeTool({ db, siteId: "h", threadId: "t" } as never);
		expect(await tool.execute?.({ message_ids: id })).toContain("Purge message created");
		const stored = db.query("SELECT content FROM messages WHERE role = 'purge'").get() as {
			content: string;
		};
		return JSON.parse(stored.content).target_ids;
	};

	it("skips the result of another call that came first", async () => {
		const rows = [
			row("A", "tool_call"),
			row("B", "tool_call"),
			row("rB", "tool_result", "B"),
			row("rA", "tool_result", "A"),
		];
		expect(await targets(rows, "A")).toEqual(["A", "rA"]);
	});

	it("adds nothing when only another call was answered", async () => {
		const rows = [row("A", "tool_call"), row("B", "tool_call"), row("rB", "tool_result", "B")];
		expect(await targets(rows, "A")).toEqual(["A"]);
	});

	it("takes the next result when none is named", async () => {
		expect(await targets([row("A", "tool_call"), row("r", "tool_result")], "A")).toEqual([
			"A",
			"r",
		]);
	});

	it("reads the results once, however many calls it purges", async () => {
		const reads = async (count: number) => {
			const rows = Array.from({ length: count }, (_, n) => [
				row(`c${count}-${n}`, "tool_call"),
				row(`r${count}-${n}`, "tool_result", n % 2 ? `c${count}-${n}` : undefined),
			]).flat();
			for (const message of rows) insertRow(db, "messages", { ...message }, "h");
			let prepared = 0;
			let executed = 0;
			const counting = new Proxy(db, {
				get(target, key) {
					const value = Reflect.get(target, key, target);
					if (typeof value !== "function") return value;
					if (key !== "prepare") return value.bind(target);
					return (sql: string) => {
						prepared++;
						const statement = target.prepare(sql);
						return new Proxy(statement, {
							get(inner, name) {
								const method = Reflect.get(inner, name, inner);
								if (typeof method !== "function") return method;
								return (...args: unknown[]) => {
									executed++;
									return method.apply(inner, args);
								};
							},
						});
					};
				},
			});
			const ids = rows.filter((message) => message.role === "tool_call").map(({ id }) => id);
			const tool = createPurgeTool({ db: counting, siteId: "h", threadId: "t" } as never);
			expect(await tool.execute?.({ message_ids: ids.join(",") })).toContain(
				`Targeted ${count * 2} messages`,
			);
			return { prepared, executed };
		};
		const one = await reads(1);
		expect(one.executed).toBeGreaterThan(0);
		expect(await reads(40)).toEqual(one);
	});
});

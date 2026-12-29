import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { Message } from "@bound/shared";
import fc from "fast-check";
import { assembleContext } from "../context-assembly";
import { substitutePurgedMessages } from "../purge-substitution";
import {
	extractToolUseIds,
	hasOrphanedToolResult,
	hasUnclosedToolCall,
	sanitizeToolPairs,
} from "../tool-pair-sanitize";
import { answeredCall } from "../tool-pair-sanitize/sanitize";
import { createPurgeTool } from "../tools/purge";

// A purge takes the result of the purged call, also when calls share an ID (#1021, #1028).

const CALL = "call_1";
let clock = 0;
beforeEach(() => {
	clock = Date.parse("2026-12-27T00:00:00.000Z");
});

function row(
	id: string,
	role: Message["role"],
	answers?: string,
	content = id,
	callId = CALL,
): Message {
	const at = new Date(clock++).toISOString();
	return {
		id,
		thread_id: "t",
		role,
		content:
			role === "tool_call"
				? JSON.stringify([{ type: "tool_use", id: callId, name: "read", input: {} }])
				: content,
		model_id: null,
		tool_name: role === "tool_result" ? callId : null,
		created_at: at,
		modified_at: at,
		host_origin: "h",
		deleted: 0,
		exit_code: null,
		metadata: answers ? JSON.stringify({ call_message: answers }) : null,
	};
}
/** A purge as the tool stores it now. */
const purge = (...ids: string[]) =>
	row("p", "purge", undefined, JSON.stringify({ target_ids: ids, summary: "s", pairing: "order" }));
/** A purge stored before #1028. */
const oldPurge = (...ids: string[]) =>
	row("p", "purge", undefined, JSON.stringify({ target_ids: ids, summary: "s" }));
const left = (messages: Message[]) =>
	substitutePurgedMessages({ messages, threadId: "t" })
		.map((m) => m.id)
		.filter((id) => !id.startsWith("purge-summary"));
const sanitized = (messages: Message[]) =>
	sanitizeToolPairs({
		messages: substitutePurgedMessages({ messages, threadId: "t" }),
		threadId: "t",
		nowIso: "2026-12-27T01:00:00.000Z",
	});
const isPaired = (messages: Message[]) => {
	const out = sanitized(messages);
	return !hasOrphanedToolResult(out) && !hasUnclosedToolCall(out);
};
/** What the model gets after the sanitizer, which must have no unpaired call or result. */
const shown = (messages: Message[]) => {
	expect(isPaired(messages)).toBe(true);
	return sanitized(messages).map((m) => m.id);
};
/** What a purge of `ids` hid before #1028: a copy of the rule at 50f149ee. */
function hiddenBefore1028(rows: Message[], ids: string[]): Set<string> {
	const last = new Map<string, string>();
	const calls = rows.filter((m) => m.role === "tool_call");
	for (const call of calls) for (const id of extractToolUseIds(call.content)) last.set(id, call.id);
	const owner = new Map<string, string>();
	let nearest: string | undefined;
	for (const m of rows) {
		if (m.role === "tool_call") nearest = m.id;
		if (m.role !== "tool_result") continue;
		const matched = last.get(m.tool_name ?? "");
		const named = matched === undefined ? null : answeredCall(m);
		if (named !== null && !calls.some((call) => call.id === named)) continue;
		const call = named ?? matched ?? nearest;
		if (call !== undefined) owner.set(m.id, call);
	}
	const hidden = new Set(ids);
	for (const id of ids) hidden.add(owner.get(id) ?? id);
	for (const [result, call] of owner) if (hidden.has(call)) hidden.add(result);
	return hidden;
}
/** What the purge tool stored before #1028 for a call: the first result naming it, else the next unnamed one. */
function storedBefore1028(rows: Message[], call: string): string[] {
	const at = rows.findIndex((m) => m.id === call);
	const results = rows.filter((m) => m.role === "tool_result");
	const next =
		results.find((m) => answeredCall(m) === call) ??
		rows.slice(at + 1).find((m) => m.role === "tool_result" && answeredCall(m) === null);
	return next ? [call, next.id] : [call];
}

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

	it("gives an unnamed result next to a named one to the call it follows (#1028)", () => {
		const rows = [
			row("A", "tool_call"),
			row("old", "tool_result"),
			row("B", "tool_call"),
			row("rB", "tool_result", "B"),
		];
		expect(left([...rows, purge("B")])).toEqual(["A", "old"]);
		expect(left([...rows, purge("A")])).toEqual(["B", "rB"]);
	});

	it("removes every result that names the purged call", () => {
		expect(left([...named(), row("rA2", "tool_result", "A"), purge("A")])).toEqual(["B", "rB"]);
	});

	it.each([
		["A", ["B", "r2"]],
		["r1", ["B", "r2"]],
		["B", ["A", "r1"]],
		["r2", ["A", "r1"]],
	])("pairs unnamed results by order: purging %s leaves the other pair (#1028)", (target, rest) => {
		const rows = [
			row("A", "tool_call"),
			row("r1", "tool_result"),
			row("B", "tool_call"),
			row("r2", "tool_result"),
		];
		expect(left([...rows, purge(target)])).toEqual(rest);
		expect(shown([...rows, purge(target)]).toSorted()).toEqual(
			["purge-summary-0", ...rest].toSorted(),
		);
	});

	it.each(["A", "B"])(
		"purging %s hides both unnamed results that may be its own (#1028)",
		(target) => {
			// Both calls were open when the results came, so the rows do not say which result is whose.
			const rows = [
				row("A", "tool_call"),
				row("B", "tool_call"),
				row("r1", "tool_result"),
				row("r2", "tool_result"),
			];
			expect(left([...rows, purge(target)])).toEqual([]);
		},
	);

	it("hides an unnamed result stored before every call with its ID (#1028)", () => {
		// r may be A's, stored early, and then rA may be B's: purging B takes both, as main did, and
		// with rA its guessed call A.

		const rows = [
			row("r", "tool_result"),
			row("A", "tool_call"),
			row("rA", "tool_result"),
			row("B", "tool_call"),
			row("rB", "tool_result"),
		];
		expect(left([...rows, purge("A")])).toEqual(["B", "rB"]);
		expect(left([...rows, purge("B")])).toEqual([]);
	});

	it("hides every result that may be the purged call's when there are more results than calls", () => {
		// A was answered twice, the second time after B: rA2 stands where the result of B would.
		const rows = [
			row("A", "tool_call"),
			row("rA", "tool_result"),
			row("B", "tool_call"),
			row("rA2", "tool_result"),
			row("rB", "tool_result"),
		];
		expect(left([...rows, purge("A")])).toEqual([]);
		expect(left([...rows, purge("B")])).toEqual(["A", "rA"]);
	});

	it("hides a late result of the purged call, but never the results of later calls (#1028)", () => {
		// A never got a result, so without a bound every later result might be B's.
		const rows = [
			row("A", "tool_call"),
			row("B", "tool_call"),
			purge("B"),
			row("r", "tool_result"),
			row("C", "tool_call"),
			row("rC", "tool_result"),
			row("D", "tool_call"),
			row("rD", "tool_result"),
		];
		expect(left(rows)).toEqual(["A", "C", "rC", "D", "rD"]);
	});

	it("does not give a result to an unrelated call when the call it names is absent (#1028)", () => {
		const rows = [
			row("X", "tool_call", undefined, "X", "other"),
			row("rX", "tool_result", "X", "rX", "other"),
			row("r", "tool_result", "gone"),
		];
		expect(left([...rows, purge("X")])).toEqual(["r"]);
		expect(left([...rows, purge("r")])).toEqual(["X", "rX"]);
		expect(shown([...rows, purge("X")])).toEqual(["purge-summary-0", "synthetic-r", "r"]);
	});

	it("keeps a result that names an absent call apart from a call that still waits (#1028)", () => {
		const rows = [
			row("Y", "tool_call", undefined, "Y", "y"),
			row("X", "tool_call", undefined, "X", "x"),
			row("r", "tool_result", "gone"),
			row("rY", "tool_result", "Y", "rY", "y"),
		];
		expect(shown([...rows, purge("X")])).toEqual([
			"purge-summary-0",
			"Y",
			"rY",
			"synthetic-r",
			"r",
		]);
		// The same when that call never got its result.
		expect(shown([...rows.slice(0, 3), purge("X")])).toEqual([
			"purge-summary-0",
			"Y",
			"synthetic-Y-0",
			"synthetic-r",
			"r",
		]);
	});

	it("takes a late second result with the call it follows, so it cannot reappear", () => {
		const rows = [
			row("A", "tool_call"),
			row("r1", "tool_result"),
			row("u", "user"),
			row("r1b", "tool_result"),
			row("B", "tool_call"),
			row("r2", "tool_result"),
		];
		expect(left([...rows, purge("A")])).toEqual(["u", "B", "r2"]);
	});

	it("keeps the rule for IDs used once, also for a result stored before its call", () => {
		const rows = [row("r", "tool_result"), row("A", "tool_call"), row("r2", "tool_result")];
		for (const stored of [purge("A"), oldPurge("A")]) expect(left([...rows, stored])).toEqual([]);
	});

	it("hides the purged call's own result stored before it, after another call with the ID (#1028)", () => {
		// rB is B's, stored early: A has two results after it, one more than calls so far. Either result
		// may be either call's, so both pairs go.
		const rows = [
			row("A", "tool_call"),
			row("rA", "tool_result"),
			row("rB", "tool_result"),
			row("B", "tool_call"),
		];
		expect(left([...rows, purge("B")])).not.toContain("rB");
		expect(left([...rows, purge("B")])).toEqual([]);
		expect(shown([...rows, purge("B")])).toEqual(["purge-summary-0"]);
	});
});

describe("purge records stored before #1028", () => {
	it("never show again what they hid, and also hide the purged call's own result", () => {
		const CALLS = ["A", "B", "C"];
		const wrong: unknown[] = [];
		fc.assert(
			fc.property(
				fc.array(
					fc.record({
						role: fc.constantFrom<Message["role"]>("tool_call", "tool_result", "user"),
						names: fc.constantFrom(undefined, 0, 1, 2, 9),
						id: fc.constantFrom(CALL, CALL, "other"),
						target: fc.boolean(),
					}),
					{ minLength: 1, maxLength: 9 },
				),
				(specs) => {
					let calls = 0;
					// A result that names a call in the context has an ID which that call declares.
					const callSpecs = specs.filter((spec) => spec.role === "tool_call");
					const rows = specs.map((spec, n) =>
						spec.role === "tool_call"
							? row(CALLS[calls++] ?? `D${n}`, spec.role, undefined, "", spec.id)
							: row(
									`x${n}`,
									spec.role,
									spec.names === undefined ? undefined : (CALLS[spec.names] ?? "gone"),
									"",
									callSpecs[spec.names ?? 9]?.id ?? spec.id,
								),
					);
					const ids = rows.filter((_, n) => specs[n].target).map(({ id }) => id);
					if (ids.length === 0) return;
					const before = hiddenBefore1028(rows, ids);
					const visible = new Set(left([...rows, oldPurge(...ids)]));
					const now = new Set(left([...rows, purge(...ids)]));
					if ([...before].some((id) => visible.has(id))) wrong.push({ rows, ids });
					if ([...visible].some((id) => !now.has(id))) wrong.push({ rows, ids });
					if (ids.some((id) => now.has(id))) wrong.push({ rows, ids });
					// The sanitizer does not repair every result that was stored before its call, or that
					// has neither a name nor a declared ID, so those say nothing about the purge.
					const early = rows.some((m, n) => {
						if (m.role !== "tool_result") return false;
						const named = answeredCall(m);
						const isCall = (other: Message) =>
							other.role === "tool_call" &&
							(named === null
								? extractToolUseIds(other.content).includes(m.tool_name ?? "")
								: other.id === named);
						return !rows.slice(0, n).some(isCall) && (named === null || rows.some(isCall));
					});
					if (early || !isPaired(rows)) return;
					for (const stored of [purge(...ids), oldPurge(...ids)]) {
						if (!isPaired([...rows, stored])) wrong.push({ rows, ids, unpaired: stored.content });
					}
				},
			),
			{ numRuns: 1000 },
		);
		expect(wrong.slice(0, 1)).toEqual([]);
	});

	it("hides a result that may belong to the purged call or to an unanswered one", () => {
		// The result may be B's: A was interrupted. A new record must hide it too. Until the review of
		// #1028 this test wanted ["A", "r"] for a new record, which showed B's own result under A.
		const rows = [row("A", "tool_call"), row("B", "tool_call"), row("r", "tool_result")];
		expect(left([...rows, oldPurge("B")])).toEqual(["A"]);
		expect(left([...rows, purge("B")])).toEqual(["A"]);
	});

	it("hides the result of the first call for a record that lists only the call", () => {
		const rows = [
			row("A", "tool_call"),
			row("r1", "tool_result"),
			row("B", "tool_call"),
			row("r2", "tool_result"),
		];
		expect(left([...rows, oldPurge("A")])).toEqual(["B", "r2"]);
		// This one listed the result, and the old rule took the second pair with it.
		expect(left([...rows, oldPurge("A", "r1")])).toEqual([]);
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

	it("stores every result that may be the purged call's (#1028)", async () => {
		const rows = [
			row("A", "tool_call"),
			row("B", "tool_call"),
			row("r1", "tool_result"),
			row("r2", "tool_result"),
		];
		expect((await targets(rows, "B")).toSorted()).toEqual(["B", "r1", "r2"]);
	});

	/** The rows that the model still sees after a purge by the tool, found by their content. */
	const seenAfter = async (rows: Message[], id: string) => {
		db.run("DELETE FROM messages");
		const stored: string[] = await targets(rows, id);
		const { messages } = assembleContext({ db, threadId: "t", userId: "u" });
		const text = JSON.stringify(messages);
		const seen = rows.filter((m) => m.role !== "tool_call" && text.includes(m.content));
		return { stored, seen: seen.map((m) => m.id) };
	};
	const result = (id: string, answers?: string) =>
		row(id, "tool_result", answers, `text-of-${id};`);

	it("hides the purged call's result when an earlier call was never answered (#1028)", async () => {
		const rows = [
			row("A", "tool_call"),
			row("u", "user", undefined, "text-of-u;"),
			row("B", "tool_call"),
			result("rB"),
		];
		expect(await seenAfter(rows, "B")).toEqual({ stored: ["B", "rB"], seen: ["u"] });
	});

	it("does not shift later pairs past the purged call's own result (#1028)", async () => {
		const rows = [
			row("A", "tool_call"),
			row("u", "user", undefined, "text-of-u;"),
			row("B", "tool_call"),
			result("rB"),
			row("C", "tool_call"),
			result("rC"),
			row("D", "tool_call"),
			result("rD"),
		];
		const { stored, seen } = await seenAfter(rows, "C");
		expect(stored).toContain("rC");
		// rD goes too: if A was answered late, each later result may be the previous call's.
		expect(seen).toEqual(["u", "rB"]);
	});

	it("never shows the true result of the purged call, and hides one pair when that is certain", async () => {
		// Each call has at most one result, stored after the call. Excluded: a result stored before its
		// call, and two unnamed results of one call. See docs/design/agent-system.md.
		const call = fc.record({
			answered: fc.boolean(),
			named: fc.boolean(),
			// How many later calls come before the result.
			delay: fc.nat({ max: 3 }),
			rank: fc.nat({ max: 9 }),
			user: fc.boolean(),
		});
		const calls = fc.oneof(
			fc.array(call, { minLength: 2, maxLength: 4 }),
			// Cases in which the owner is certain are rare above.
			fc.array(
				call.map((c) => ({ ...c, answered: true, delay: 0 })),
				{ minLength: 2, maxLength: 4 },
			),
			fc.array(
				call.map((c) => ({ ...c, named: true })),
				{ minLength: 2, maxLength: 4 },
			),
		);
		let certainRuns = 0;
		await fc.assert(
			fc.asyncProperty(calls, fc.nat({ max: 3 }), async (specs, pick) => {
				const rows = specs.flatMap((spec, n) => [
					...(spec.user ? [row(`u${n}`, "user", undefined, `text-of-u${n};`)] : []),
					row(`c${n}`, "tool_call"),
					...specs
						.map((s, owner) => ({ ...s, owner }))
						.filter((s) => s.answered && Math.min(s.owner + s.delay, specs.length - 1) === n)
						.toSorted((a, b) => a.rank - b.rank)
						.map((s) => result(`r${s.owner}`, s.named ? `c${s.owner}` : undefined)),
				]);
				const target = pick % specs.length;
				const { seen } = await seenAfter(rows, `c${target}`);
				expect(seen).not.toContain(`r${target}`);

				const certain =
					specs.every((s) => s.named || !s.answered) ||
					specs.every((s, n) => s.answered && (s.delay === 0 || n === specs.length - 1));
				if (!certain) return;
				certainRuns++;
				const others = rows.filter((m) => m.role !== "tool_call" && m.id !== `r${target}`);
				expect(seen).toEqual(others.map((m) => m.id));
				expect(left([...rows, purge(`c${target}`)])).toEqual(
					rows.map((m) => m.id).filter((id) => id !== `c${target}` && id !== `r${target}`),
				);
			}),
			{ numRuns: 400, seed: 1028 },
		);
		expect(certainRuns).toBeGreaterThan(100);
	});

	it("hides the purged call's own result wherever the rule before #1028 hid it", async () => {
		// Results may be stored before their call. Such a result is recognised only when it leaves more
		// results than calls at some point; otherwise the rows look like results in order, and the purge
		// follows that order. See docs/design/agent-system.md.
		const call = fc.record({
			answered: fc.boolean(),
			named: fc.boolean(),
			early: fc.boolean(),
			gap: fc.nat({ max: 4 }),
			rank: fc.nat({ max: 9 }),
			user: fc.boolean(),
		});
		let checked = 0;
		let checkedEarly = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.array(call, { minLength: 2, maxLength: 4 }),
				fc.nat({ max: 3 }),
				async (specs, pick) => {
					const n = specs.length;
					// The number of calls stored before each result. A named result is never early.
					const gapOf = specs.map((s, k) =>
						s.named || !s.early ? Math.min(k + 1 + s.gap, n) : s.gap % (k + 1),
					);
					const rows: Message[] = [];
					for (let g = 0; g <= n; g++) {
						const here = specs
							.map((s, owner) => ({ ...s, owner }))
							.filter((s) => s.answered && gapOf[s.owner] === g)
							.toSorted((a, b) => a.rank - b.rank);
						for (const s of here)
							rows.push(result(`r${s.owner}`, s.named ? `c${s.owner}` : undefined));
						if (g === n) continue;
						if (specs[g].user) rows.push(row(`u${g}`, "user", undefined, `text-of-u${g};`));
						rows.push(row(`c${g}`, "tool_call"));
					}
					const target = pick % n;
					if (!specs[target].answered) return;
					const own = `r${target}`;
					const hiddenByMain = hiddenBefore1028(rows, storedBefore1028(rows, `c${target}`));
					if (!hiddenByMain.has(own)) return;

					const inOrder = specs.every((s, k) => !s.answered || gapOf[k] > k);
					let open = 0;
					let surplus = false;
					for (const m of rows) {
						const k = Number(m.id.slice(1));
						if (m.role === "tool_call" && !(specs[k].answered && specs[k].named)) open++;
						if (m.role !== "tool_result" || answeredCall(m) !== null) continue;
						if (open === 0) surplus = true;
						else open--;
					}
					if (!inOrder && !surplus) return;

					const { stored, seen } = await seenAfter(rows, `c${target}`);
					expect(stored).toContain(own);
					expect(seen).not.toContain(own);
					checked++;
					if (!inOrder) checkedEarly++;
				},
			),
			{ numRuns: 600, seed: 1028 },
		);
		expect(checked).toBeGreaterThan(150);
		expect(checkedEarly).toBeGreaterThan(20);
	});

	it("does not take the result of a parallel call with another ID (#1028)", async () => {
		const rows = [
			row("A", "tool_call"),
			row("X", "tool_call", undefined, "X", "other"),
			row("rX", "tool_result", undefined, "rX", "other"),
			row("rA", "tool_result"),
		];
		expect(await targets(rows, "A")).toEqual(["A", "rA"]);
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

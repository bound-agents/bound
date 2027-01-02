/**
 * Built-in harness tool calls of an external turn
 * (2026-12-29-antigravity-external-turns.md R-ET123 to R-ET126).
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import {
	DUPLICATE_TOOL_CALL_NUDGE_AT,
	ERROR_SIGNATURE_NUDGE_AT,
	MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS,
	MAX_CONSECUTIVE_ERROR_TOOL_CALLS,
} from "@bound/loop";
import {
	BUILTIN_OUTCOME_UNKNOWN,
	encodeHarnessCallId,
	type HarnessGuardAction,
	type HarnessToolEvent,
	HarnessToolRecorder,
	type HarnessToolRecorderOptions,
	harnessCallSignature,
} from "../builtin-calls";

const SITE = "leader-site";
const SESSION = "sess-1";
const enc = (id: string) => encodeHarnessCallId(id, SESSION);

let db: Database;
let threadId: string;

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	threadId = randomUUID();
});

afterEach(() => db.close());

function recorder(stored: string[] = [], over: Partial<HarnessToolRecorderOptions> = {}) {
	return new HarnessToolRecorder({
		db,
		siteId: SITE,
		threadId,
		sessionId: SESSION,
		modelId: "gemini-x",
		onStored: (id) => stored.push(id),
		...over,
	});
}

function rows(role: string) {
	return db
		.query(
			"SELECT id, tool_name, exit_code, content, metadata, model_id FROM messages WHERE thread_id = ? AND role = ? AND deleted = 0 ORDER BY rowid",
		)
		.all(threadId, role) as Array<{
		id: string;
		tool_name: string | null;
		exit_code: number | null;
		content: string;
		metadata: string | null;
		model_id: string | null;
	}>;
}

const strip = (s: string) => s.replace(/\n\n\[duration: \d+\.\d{3}s\]$/, "");

function call(id: string, over: Partial<HarnessToolEvent> = {}): HarnessToolEvent {
	return {
		type: "tool_call",
		toolCallId: id,
		name: "run_command",
		kind: "execute",
		status: "in_progress",
		title: `Run ${id}`,
		input: { CommandLine: "make test", Cwd: "/home/user" },
		content: null,
		exitCode: null,
		rawOutput: undefined,
		...over,
	};
}

function done(
	id: string,
	text: string,
	exitCode: number | null,
	over: Partial<HarnessToolEvent> = {},
) {
	return call(id, {
		type: "tool_call_update",
		name: null,
		kind: null,
		title: null,
		input: undefined,
		status: "completed",
		content: [{ type: "content", content: { type: "text", text } }],
		exitCode,
		rawOutput: exitCode === null ? undefined : { exit_code: exitCode },
		...over,
	});
}

/** A bridge entry-point call (its rows belong to the bridge's dispatcher). */
function bridgeCall(id: string, over: Partial<HarnessToolEvent> = {}): HarnessToolEvent {
	return call(id, {
		name: "call_mcp_tool",
		kind: "other",
		input: { ServerName: "bound", ToolName: "memory", Arguments: { action: "search" } },
		...over,
	});
}

const kinds = (actions: readonly HarnessGuardAction[]) =>
	actions.map((a) => `${a.action}:${a.reason}`);

describe("R-ET123: a built-in call is an ordinary tool_call / tool_result pair", () => {
	it("stores the call and its result marked as executed by the harness, with the harness's exit code", () => {
		const stored: string[] = [];
		const r = recorder(stored);
		r.onEvent(call("t1"));
		r.onEvent(done("t1", "2 failed", 2));

		const calls = rows("tool_call");
		expect(calls).toHaveLength(1);
		expect(JSON.parse(calls[0]?.content as string)).toEqual([
			{
				type: "tool_use",
				id: enc("t1"),
				name: "run_command",
				input: { CommandLine: "make test", Cwd: "/home/user" },
			},
		]);
		expect(JSON.parse(calls[0]?.metadata as string)).toEqual({ executed_by: "harness" });
		expect(calls[0]?.model_id).toBe("gemini-x");

		const results = rows("tool_result");
		expect(results).toHaveLength(1);
		expect(results[0]?.tool_name).toBe(enc("t1"));
		expect(results[0]?.exit_code).toBe(2);
		expect(strip(results[0]?.content as string)).toBe("2 failed");
		expect(results[0]?.content).toMatch(/\[duration: \d+\.\d{3}s\]$/);
		expect(JSON.parse(results[0]?.metadata as string)).toEqual({
			executed_by: "harness",
			call_message: calls[0]?.id,
		});
		expect(stored).toEqual([calls[0]?.id, results[0]?.id]);
	});

	it("takes exit code 0 for a completed call without one and 1 for a failed one", () => {
		const r = recorder();
		r.onEvent(call("a", { name: "view_file", kind: "read", input: { AbsolutePath: "/w/x" } }));
		r.onEvent(done("a", "contents", null));
		r.onEvent(call("b", { name: "view_file", kind: "read", input: { AbsolutePath: "/w/y" } }));
		r.onEvent(done("b", "no such file", null, { status: "failed" }));
		expect(rows("tool_result").map((x) => [x.tool_name, x.exit_code])).toEqual([
			[enc("a"), 0],
			[enc("b"), 1],
		]);
	});

	it("a failed call reported with exit code 0 is stored, and guarded, as exit code 1", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= ERROR_SIGNATURE_NUDGE_AT; i++) {
			r.onEvent(call(`f${i}`, { input: { CommandLine: `x ${i}` } }));
			actions.push(...r.onEvent(done(`f${i}`, "denied", 0, { status: "failed" })));
		}
		expect(rows("tool_result").every((x) => x.exit_code === 1)).toBe(true);
		expect(kinds(actions)).toEqual(["warn:identical-error"]);
	});

	it("keeps a non-zero exit code although the harness reports the status completed", () => {
		const r = recorder();
		r.onEvent(call("t"));
		r.onEvent(done("t", "boom", 127));
		expect(rows("tool_result")[0]?.exit_code).toBe(127);
	});

	it("records a call reported already finished, and stores each call and result once", () => {
		const r = recorder();
		r.onEvent(
			call("t", {
				status: "completed",
				exitCode: 0,
				content: [{ type: "content", content: { type: "text", text: "ok" } }],
			}),
		);
		r.onEvent(call("t"));
		r.onEvent(done("t", "again", 0));
		expect(rows("tool_call")).toHaveLength(1);
		expect(rows("tool_result").map((x) => strip(x.content))).toEqual(["ok"]);
	});

	it("falls back to the kind as the name and to the raw output when there is no text", () => {
		const r = recorder();
		r.onEvent(call("t", { name: null, kind: "search", input: { Query: "x" } }));
		r.onEvent(done("t", "", 0, { content: null, rawOutput: { matches: 3 } }));
		expect(JSON.parse(rows("tool_call")[0]?.content as string)[0].name).toBe("search");
		expect(strip(rows("tool_result")[0]?.content as string)).toBe('{"matches":3}');
	});

	it("keeps the streamed output when the finishing update has no content", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= ERROR_SIGNATURE_NUDGE_AT; i++) {
			r.onEvent(call(`s${i}`, { input: { CommandLine: `make ${i}` } }));
			r.onEvent(done(`s${i}`, "FAIL src/a.test.ts\n2 failed", null, { status: "in_progress" }));
			actions.push(
				...r.onEvent(done(`s${i}`, "", 2, { content: null, rawOutput: { exit_code: 2 } })),
			);
		}
		const result = rows("tool_result")[0];
		expect(strip(result?.content as string)).toBe("FAIL src/a.test.ts\n2 failed");
		expect(result?.exit_code).toBe(2);
		const warn = actions.find((a) => a.action === "warn");
		expect(warn?.action === "warn" && warn.prompt).toContain("2 failed");
		expect(warn?.action === "warn" && warn.prompt).not.toContain("exit_code");
	});

	it("renders diff and terminal content instead of dropping it", () => {
		const r = recorder();
		r.onEvent(
			call("e", { name: "replace_file_content", kind: "edit", input: { TargetFile: "/w/a.ts" } }),
		);
		r.onEvent(
			done("e", "", 0, {
				content: [
					{ type: "diff", path: "/w/a.ts", oldText: "a\nb", newText: "a\nc\nd" },
					{ type: "diff", path: "/w/new.ts", oldText: null, newText: "x" },
					{ type: "terminal", terminalId: "term-7" },
				],
			}),
		);
		const text = strip(rows("tool_result")[0]?.content as string);
		expect(text).toContain("/w/a.ts");
		expect(text).toContain("-2 +3");
		expect(text).toContain("/w/new.ts");
		expect(text).toContain("term-7");
	});

	it("a failed result insert leaves the call open, so finish still answers it", () => {
		db.run(
			"CREATE TRIGGER fail_once BEFORE INSERT ON messages WHEN NEW.role = 'tool_result' AND NEW.content LIKE '%FAILME%' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
		);
		const r = recorder();
		r.onEvent(call("t"));
		expect(() => r.onEvent(done("t", "FAILME", 0))).toThrow();
		expect(r.finish()).toEqual([{ toolCallId: "t", outcome: "unknown" }]);
		expect(rows("tool_result")).toHaveLength(1);
	});
});

describe("R-ET123: stored call IDs are valid for every provider", () => {
	const VALID = /^[A-Za-z0-9_-]{1,40}$/;

	it("encodes special characters and long ACP IDs into short provider-safe IDs", () => {
		const special = "toolu:01/ab+c d=?&é";
		const long = `call-${"x".repeat(300)}`;
		const longer = `call-${"y".repeat(300)}`;
		for (const id of [special, long, longer, "t1"]) expect(enc(id)).toMatch(VALID);
		expect(enc(long)).not.toBe(enc(longer));
		expect(enc(special)).toBe(enc(special));

		const r = recorder();
		r.onEvent(call(special));
		r.onEvent(done(special, "ok", 0));
		expect(JSON.parse(rows("tool_call")[0]?.content as string)[0].id).toBe(enc(special));
		expect(rows("tool_result")[0]?.tool_name).toBe(enc(special));
	});

	it("two sessions reusing an ACP call ID store distinct call IDs", () => {
		const a = recorder([], { sessionId: "session-a" });
		const b = recorder([], { sessionId: "session-b" });
		a.onEvent(call("t1"));
		b.onEvent(call("t1"));
		a.onEvent(done("t1", "a", 0));
		b.onEvent(done("t1", "b", 0));
		const ids = rows("tool_result").map((x) => x.tool_name);
		expect(ids).toEqual([
			encodeHarnessCallId("t1", "session-a"),
			encodeHarnessCallId("t1", "session-b"),
		]);
		expect(ids[0]).not.toBe(ids[1]);
	});
});

describe("R-ET124: the existing guards apply with the same limits", () => {
	it("warns once at the duplicate nudge count and stops at the duplicate limit", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let i = 1; i <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; i++) {
			seen.push(kinds(r.onEvent(call(`d${i}`))));
			r.onEvent(done(`d${i}`, "still waiting", 0));
		}
		for (let i = 0; i < seen.length; i++) {
			const n = i + 1;
			if (n === DUPLICATE_TOOL_CALL_NUDGE_AT) expect(seen[i]).toEqual(["warn:duplicate"]);
			else if (n === MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS)
				expect(seen[i]).toEqual(["stop:duplicate"]);
			else expect(seen[i]).toEqual([]);
		}
	});

	it("a warning is a further prompt and a stop cancels the turn", () => {
		const r = recorder();
		const all: HarnessGuardAction[] = [];
		for (let i = 1; i <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; i++)
			all.push(...r.onEvent(call(`d${i}`)));
		const warn = all.find((a) => a.action === "warn");
		const stop = all.find((a) => a.action === "stop");
		expect(warn?.action === "warn" && warn.prompt).toContain('"run_command"');
		expect(stop?.action === "stop" && stop.detail).toContain("[Agent loop aborted]");
		expect(r.stopped).toBe(true);
	});

	it("a different call resets the duplicate chain", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i < DUPLICATE_TOOL_CALL_NUDGE_AT; i++)
			actions.push(...r.onEvent(call(`a${i}`)));
		actions.push(...r.onEvent(call("other", { input: { CommandLine: "ls" } })));
		for (let i = 1; i < DUPLICATE_TOOL_CALL_NUDGE_AT; i++)
			actions.push(...r.onEvent(call(`b${i}`)));
		expect(actions).toEqual([]);
	});

	it("ignores the descriptive labels the harness adds to a call", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= DUPLICATE_TOOL_CALL_NUDGE_AT; i++) {
			actions.push(
				...r.onEvent(
					call(`l${i}`, {
						title: `Running the tests, attempt ${i}`,
						input: {
							CommandLine: "make test",
							Cwd: "/home/user",
							toolSummary: `summary ${i}`,
							toolAction: `action ${i}`,
							Description: `describe ${i}`,
						},
					}),
				),
			);
		}
		expect(kinds(actions)).toEqual(["warn:duplicate"]);
	});

	it("the call signature keeps every real argument and key order does not matter", () => {
		const a = harnessCallSignature("run_command", {
			CommandLine: "ls",
			Cwd: "/a",
			toolSummary: "x",
		});
		expect(harnessCallSignature("run_command", { Cwd: "/a", CommandLine: "ls", title: "y" })).toBe(
			a,
		);
		expect(harnessCallSignature("run_command", { CommandLine: "ls", Cwd: "/b" })).not.toBe(a);
		expect(harnessCallSignature("view_file", { CommandLine: "ls", Cwd: "/a" })).not.toBe(a);
	});

	it("warns once at the error nudge count and stops at the error limit, calls varying", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let i = 1; i <= MAX_CONSECUTIVE_ERROR_TOOL_CALLS; i++) {
			r.onEvent(call(`e${i}`, { input: { CommandLine: `cmd --try ${i}` } }));
			seen.push(kinds(r.onEvent(done(`e${i}`, "permission denied", 1))));
		}
		for (let i = 0; i < seen.length; i++) {
			const n = i + 1;
			if (n === ERROR_SIGNATURE_NUDGE_AT) expect(seen[i]).toEqual(["warn:identical-error"]);
			else if (n === MAX_CONSECUTIVE_ERROR_TOOL_CALLS)
				expect(seen[i]).toEqual(["stop:identical-error"]);
			else expect(seen[i]).toEqual([]);
		}
	});

	it("counts a failing command that the harness reports as completed", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= ERROR_SIGNATURE_NUDGE_AT; i++) {
			r.onEvent(call(`c${i}`, { title: `label ${i}`, input: { CommandLine: `x ${i}` } }));
			actions.push(...r.onEvent(done(`c${i}`, "exit status 2", 2, { status: "completed" })));
		}
		expect(kinds(actions)).toEqual(["warn:identical-error"]);
	});

	it("a success or a different error resets the error chain", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		const step = (i: number, text: string, code: number) => {
			r.onEvent(call(`s${i}`, { input: { CommandLine: `c ${i}` } }));
			actions.push(...r.onEvent(done(`s${i}`, text, code)));
		};
		let i = 0;
		for (let k = 1; k < ERROR_SIGNATURE_NUDGE_AT; k++) step(++i, "boom", 1);
		step(++i, "fine", 0);
		for (let k = 1; k < ERROR_SIGNATURE_NUDGE_AT; k++) step(++i, "boom", 1);
		step(++i, "other error", 1);
		for (let k = 1; k < ERROR_SIGNATURE_NUDGE_AT; k++) step(++i, "boom", 1);
		expect(actions).toEqual([]);
	});

	it("takes the limits from the loop's thresholds when they are given", () => {
		const r = recorder([], {
			thresholds: { duplicateToolCallNudgeAt: 2, maxConsecutiveDuplicateToolCalls: 3 },
		});
		expect(kinds(r.onEvent(call("1")))).toEqual([]);
		expect(kinds(r.onEvent(call("2")))).toEqual(["warn:duplicate"]);
		expect(kinds(r.onEvent(call("3")))).toEqual(["stop:duplicate"]);
	});

	it("reports one stop: later calls are still recorded but do not stop again", () => {
		const r = recorder([], {
			thresholds: { duplicateToolCallNudgeAt: 5, maxConsecutiveDuplicateToolCalls: 2 },
		});
		r.onEvent(call("1"));
		expect(kinds(r.onEvent(call("2")))).toEqual(["stop:duplicate"]);
		expect(r.onEvent(call("3"))).toEqual([]);
		expect(rows("tool_call")).toHaveLength(3);
	});
});

describe("R-ET124: calls of one model step (one messageId) are one guard step", () => {
	const A = { CommandLine: "git status" };
	const B = { name: "view_file", kind: "read", input: { AbsolutePath: "/w/README.md" } } as const;

	it("an alternating parallel pair [A, B] repeated is a duplicate: warns, then stops", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let s = 1; s <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; s++) {
			const messageId = `m${s}`;
			seen.push(kinds(r.onEvent(call(`a${s}`, { messageId, input: A }))));
			r.onEvent(call(`b${s}`, { messageId, ...B }));
			r.onEvent(done(`a${s}`, "clean", 0));
			r.onEvent(done(`b${s}`, "# readme", 0));
		}
		// The last step closes when the next one starts.
		seen.push(
			kinds(r.onEvent(call("next", { messageId: "m-next", input: { CommandLine: "ls" } }))),
		);
		// Step n's duplicate check runs as step n+1 opens.
		for (let i = 0; i < seen.length; i++) {
			const closedStep = i;
			if (closedStep === DUPLICATE_TOOL_CALL_NUDGE_AT) expect(seen[i]).toEqual(["warn:duplicate"]);
			else if (closedStep === MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS)
				expect(seen[i]).toEqual(["stop:duplicate"]);
			else expect(seen[i]).toEqual([]);
		}
		expect(r.stopped).toBe(true);
	});

	it("an alternating parallel pair returning the same errors each step warns, then stops", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let s = 1; s <= MAX_CONSECUTIVE_ERROR_TOOL_CALLS; s++) {
			const messageId = `m${s}`;
			r.onEvent(call(`a${s}`, { messageId, input: { CommandLine: `build ${s}` } }));
			r.onEvent(call(`b${s}`, { messageId, ...B, input: { AbsolutePath: `/w/${s}` } }));
			r.onEvent(done(`a${s}`, "linker error", 1));
			seen.push(kinds(r.onEvent(done(`b${s}`, "no such file", 1))));
		}
		for (let i = 0; i < seen.length; i++) {
			const n = i + 1;
			if (n === ERROR_SIGNATURE_NUDGE_AT) expect(seen[i]).toEqual(["warn:identical-error"]);
			else if (n === MAX_CONSECUTIVE_ERROR_TOOL_CALLS)
				expect(seen[i]).toEqual(["stop:identical-error"]);
			else expect(seen[i]).toEqual([]);
		}
	});

	it("a step with an error and a success resets the error chain", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		let s = 0;
		const failing = () => {
			const messageId = `m${++s}`;
			r.onEvent(call(`f${s}`, { messageId, input: { CommandLine: `c ${s}` } }));
			actions.push(...r.onEvent(done(`f${s}`, "boom", 1)));
		};
		for (let k = 1; k < ERROR_SIGNATURE_NUDGE_AT; k++) failing();
		const messageId = `m${++s}`;
		r.onEvent(call("mixed-fail", { messageId, input: { CommandLine: "c mixed" } }));
		r.onEvent(call("mixed-ok", { messageId, ...B }));
		actions.push(...r.onEvent(done("mixed-fail", "boom", 1)));
		actions.push(...r.onEvent(done("mixed-ok", "# readme", 0)));
		for (let k = 1; k < ERROR_SIGNATURE_NUDGE_AT; k++) failing();
		expect(actions).toEqual([]);
	});

	it("a call joining its step after the others finished still makes the step one guard step", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let s = 1; s <= ERROR_SIGNATURE_NUDGE_AT; s++) {
			const messageId = `m${s}`;
			const step: HarnessGuardAction[] = [];
			r.onEvent(call(`a${s}`, { messageId, input: { CommandLine: `build ${s}` } }));
			step.push(...r.onEvent(done(`a${s}`, "linker error", 1)));
			step.push(
				...r.onEvent(call(`b${s}`, { messageId, ...B, input: { AbsolutePath: `/w/${s}` } })),
			);
			step.push(...r.onEvent(done(`b${s}`, "no such file", 1)));
			seen.push(kinds(step));
		}
		for (let i = 0; i < seen.length; i++) {
			if (i + 1 === ERROR_SIGNATURE_NUDGE_AT) expect(seen[i]).toEqual(["warn:identical-error"]);
			else expect(seen[i]).toEqual([]);
		}
	});

	it("identical parallel calls in one step count as one step", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; i++)
			actions.push(...r.onEvent(call(`p${i}`, { messageId: "m1" })));
		for (let i = 1; i <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; i++)
			actions.push(...r.onEvent(done(`p${i}`, "failed", 1)));
		actions.push(...r.onEvent(call("other", { messageId: "m2", input: { CommandLine: "ls" } })));
		expect(actions).toEqual([]);
		expect(r.stopped).toBe(false);
		expect(rows("tool_call")).toHaveLength(MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS + 1);
	});

	it("finish closes the open step", () => {
		const r = recorder([], {
			thresholds: { duplicateToolCallNudgeAt: 5, maxConsecutiveDuplicateToolCalls: 2 },
		});
		r.onEvent(call("1", { messageId: "m1" }));
		r.onEvent(call("2", { messageId: "m2" }));
		expect(r.stopped).toBe(false);
		r.finish();
		expect(r.stopped).toBe(true);
	});
});

describe("R-ET123, R-ET124: bridge entry-point calls are guarded but not stored here", () => {
	it("stores no rows for call_mcp_tool, list_resources or read_resource, but keeps manage_task", () => {
		const stored: string[] = [];
		const r = recorder(stored);
		for (const name of ["call_mcp_tool", "list_resources", "read_resource"]) {
			r.onEvent(bridgeCall(name, { name }));
			r.onEvent(done(name, "bridge result", 0));
		}
		r.onEvent(bridgeCall("open-bridge"));
		expect(rows("tool_call")).toHaveLength(0);
		expect(rows("tool_result")).toHaveLength(0);
		expect(stored).toEqual([]);
		expect(r.finish()).toEqual([]);
		expect(rows("tool_result")).toHaveLength(0);

		const t = recorder();
		t.onEvent(call("task", { name: "manage_task", kind: "other", input: { Action: "list" } }));
		expect(rows("tool_call")).toHaveLength(1);
	});

	it("repeated bridge calls advance and trip the duplicate guard", () => {
		const r = recorder();
		const seen: string[][] = [];
		for (let i = 1; i <= MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS; i++) {
			seen.push(kinds(r.onEvent(bridgeCall(`q${i}`))));
			r.onEvent(done(`q${i}`, "same", 0));
		}
		expect(seen[DUPLICATE_TOOL_CALL_NUDGE_AT - 1]).toEqual(["warn:duplicate"]);
		expect(seen[MAX_CONSECUTIVE_DUPLICATE_TOOL_CALLS - 1]).toEqual(["stop:duplicate"]);
		expect(rows("tool_call")).toHaveLength(0);
	});

	it("a step of a built-in call and a bridge call is one guard step for both chains", () => {
		const r = recorder();
		const dup: string[][] = [];
		const err: string[][] = [];
		for (let s = 1; s <= MAX_CONSECUTIVE_ERROR_TOOL_CALLS; s++) {
			const messageId = `m${s}`;
			dup.push(kinds(r.onEvent(call(`a${s}`, { messageId, input: { CommandLine: "make" } }))));
			r.onEvent(bridgeCall(`b${s}`, { messageId }));
			r.onEvent(done(`a${s}`, "make failed", 1));
			err.push(kinds(r.onEvent(done(`b${s}`, "bridge error", 1, { status: "failed" }))));
		}
		expect(err[ERROR_SIGNATURE_NUDGE_AT - 1]).toContain("warn:identical-error");
		expect(dup[DUPLICATE_TOOL_CALL_NUDGE_AT]).toContain("warn:duplicate");
		expect(r.stopped).toBe(true);
		// Only the built-in calls have rows.
		const calls = rows("tool_call");
		expect(calls).toHaveLength(MAX_CONSECUTIVE_ERROR_TOOL_CALLS);
		expect(calls.every((c) => JSON.parse(c.content)[0].name === "run_command")).toBe(true);
		expect(rows("tool_result")).toHaveLength(MAX_CONSECUTIVE_ERROR_TOOL_CALLS);
	});

	it("identical bridge errors from varying bridge calls advance the error guard", () => {
		const r = recorder();
		const actions: HarnessGuardAction[] = [];
		for (let i = 1; i <= ERROR_SIGNATURE_NUDGE_AT; i++) {
			r.onEvent(bridgeCall(`b${i}`, { input: { ServerName: "bound", ToolName: `t${i}` } }));
			actions.push(...r.onEvent(done(`b${i}`, "bridge error", 1)));
		}
		expect(kinds(actions)).toEqual(["warn:identical-error"]);
	});
});

describe("R-ET125, R-ET126: calls without a result when the turn ends or its route fails", () => {
	it("gives a started call with no result `outcome unknown` and leaves finished calls alone", () => {
		const r = recorder();
		r.onEvent(call("done"));
		r.onEvent(done("done", "ok", 0));
		r.onEvent(call("open", { name: "view_file", kind: "read", input: { AbsolutePath: "/w" } }));
		const summary = r.finish();
		expect(summary).toEqual([{ toolCallId: "open", outcome: "unknown" }]);
		const results = rows("tool_result");
		expect(results.map((x) => x.tool_name)).toEqual([enc("done"), enc("open")]);
		expect(results[1]?.exit_code).toBe(1);
		expect(results[1]?.content).toContain(BUILTIN_OUTCOME_UNKNOWN);
		expect(results[1]?.content).toContain('"view_file"');
		expect(JSON.parse(results[1]?.metadata as string)).toMatchObject({ executed_by: "harness" });
	});

	it("gives a command the leader confirmed it killed a stopped-before-it-finished result with its output so far", () => {
		const r = recorder();
		r.onEvent(call("build"));
		r.onEvent(done("build", "compiling 1/3\ncompiling 2/3", null, { status: "in_progress" }));
		const summary = r.finish({ killed: new Set(["build"]) });
		expect(summary).toEqual([{ toolCallId: "build", outcome: "cancelled" }]);
		const result = rows("tool_result")[0];
		expect(result?.exit_code).toBe(1);
		expect(result?.content).toContain("stopped before it finished");
		expect(result?.content).toContain("compiling 1/3\ncompiling 2/3");
		expect(result?.content).not.toContain(BUILTIN_OUTCOME_UNKNOWN);
	});

	it("a killed command with no output yet says so", () => {
		const r = recorder();
		r.onEvent(call("quiet"));
		r.finish({ killed: new Set(["quiet"]) });
		expect(rows("tool_result")[0]?.content).toContain("no output");
	});

	it("only a command is a confirmed cancellation: other killed calls, and unconfirmed commands, are unknown", () => {
		const r = recorder();
		r.onEvent(call("edit", { name: "write_to_file", kind: "edit", input: { TargetFile: "/w" } }));
		r.onEvent(call("cmd", { input: { CommandLine: "sleep 100" } }));
		const summary = r.finish({ killed: new Set(["edit"]) });
		expect(summary).toEqual([
			{ toolCallId: "edit", outcome: "unknown" },
			{ toolCallId: "cmd", outcome: "unknown" },
		]);
	});

	it("records once: a second finish and later events change nothing", () => {
		const r = recorder();
		r.onEvent(call("x"));
		r.finish();
		expect(r.finish({ killed: new Set(["x"]) })).toEqual([]);
		expect(r.onEvent(done("x", "late", 0))).toEqual([]);
		r.onEvent(call("y"));
		expect(rows("tool_result")).toHaveLength(1);
		expect(rows("tool_call")).toHaveLength(1);
	});

	it("reports whether every started call has a known outcome", () => {
		const r = recorder();
		r.onEvent(call("k"));
		r.onEvent(call("u", { input: { CommandLine: "other" } }));
		const summary = r.finish({ killed: new Set(["k"]) });
		expect(summary.every((s) => s.outcome === "cancelled")).toBe(false);
		expect(summary.find((s) => s.toolCallId === "k")?.outcome).toBe("cancelled");
	});

	it("lists the open commands the leader may kill", () => {
		const r = recorder();
		r.onEvent(call("run1"));
		r.onEvent(call("run2", { input: { CommandLine: "sleep 5" } }));
		r.onEvent(call("read", { name: "view_file", kind: "read", input: { AbsolutePath: "/w" } }));
		r.onEvent(bridgeCall("mcp", { kind: "execute" }));
		r.onEvent(done("run2", "ok", 0));
		expect(r.openCalls()).toEqual([
			{ callId: enc("run1"), toolCallId: "run1", name: "run_command" },
		]);
	});
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { LLMMessage } from "@bound/llm";
import { countTokens } from "@bound/shared";
import { repeatedSourceKey } from "../../context-assembly";
import { decodeSession } from "../decode";
import {
	type AgySessionLedger,
	decideResume,
	ledgerAppend,
	ledgerFromRender,
	type ResumeState,
} from "../ledger";
import { encodeVarint, parseFields, pbBytes, pbInt, textField } from "../protobuf";
import {
	AGY_MESSAGE_MAX_CHARS,
	AGY_TOOL_RESULT_MAX_CHARS,
	omittedNote,
	planTurns,
	renderSession,
	splitText,
} from "../render";
import { RULES_FILE_MAX_BYTES, RULES_TOKEN_BUDGET, splitRules } from "../rules";

const CWD = "/run/bound/external/t1";
let n = 0;
const rid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

function roundTrip(input: Parameters<typeof renderSession>[0]) {
	const s = renderSession(input, { cwd: CWD, randomId: rid, startSec: 1_700_000_000 });
	return { s, decoded: decodeSession(s.bytes) };
}

describe("protobuf", () => {
	test("varints and fields round-trip", () => {
		expect([...encodeVarint(300)]).toEqual([0xac, 0x02]);
		const f = parseFields(Buffer.concat([pbInt(1, 150), pbBytes(2, "héllo")]));
		expect(f?.[0]).toEqual({ no: 1, wire: 0, value: 150n });
		expect(textField(f ?? [], 2)).toBe("héllo");
		expect(parseFields(Uint8Array.from([0x0a, 0x05, 0x61]))).toBeNull();
	});
});

describe("message order and roles (R-ET92)", () => {
	test("each message is a turn of its own role, oldest first", () => {
		const history: LLMMessage[] = [
			{ role: "user", content: "first" },
			{ role: "assistant", content: "second", model_id: "gpt-6-sol" },
			{ role: "user", content: [{ type: "text", text: "third" }] },
			{ role: "assistant", content: "fourth", model_id: "claude-opus-5-5" },
		];
		const { decoded, s } = roundTrip({ stable: "", history });
		expect(decoded.sessionId).toBe(s.sessionId);
		expect(decoded.workspace).toBe(`file://${CWD}`);
		expect(decoded.turns).toEqual([
			{ kind: "user", text: "first" },
			{ kind: "assistant", text: "second" },
			{ kind: "user", text: "third" },
			{ kind: "assistant", text: "fourth" },
		]);
	});

	test("tool calls are paired with their results, whichever model served them", () => {
		const history: LLMMessage[] = [
			{ role: "user", content: "what did the build print?" },
			{
				role: "tool_call",
				model_id: "gpt-6-sol",
				content: [
					{ type: "text", text: "Checking." },
					{
						type: "tool_use",
						id: "c1",
						name: "boundless_shell",
						input: { command: "cat build.txt" },
					},
					{ type: "tool_use", id: "c2", name: "bms_bash", input: { command: "ls", timeout: 5 } },
				],
			},
			{ role: "tool_result", tool_use_id: "c1", content: "build-42\nexit 0" },
			{ role: "tool_result", tool_use_id: "c2", content: [{ type: "text", text: "a b" }] },
			{ role: "assistant", content: "It finished.", model_id: "claude-opus-5-5" },
		];
		const { decoded } = roundTrip({ stable: "", history });
		expect(decoded.turns).toEqual([
			{ kind: "user", text: "what did the build print?" },
			{ kind: "assistant", text: "Checking." },
			{
				kind: "tool_call",
				callId: "c1",
				name: "boundless_shell",
				input: { command: "cat build.txt" },
			},
			{
				kind: "tool_result",
				callId: "c1",
				name: "boundless_shell",
				input: { command: "cat build.txt" },
				text: "build-42\nexit 0",
			},
			{ kind: "tool_call", callId: "c2", name: "bms_bash", input: { command: "ls", timeout: 5 } },
			{
				kind: "tool_result",
				callId: "c2",
				name: "bms_bash",
				input: { command: "ls", timeout: 5 },
				text: "a b",
			},
			{ kind: "assistant", text: "It finished." },
		]);
	});

	test("a call without a result gets one; a result without its call becomes a note", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{ role: "tool_call", content: [{ type: "tool_use", id: "x", name: "t", input: {} }] },
				{ role: "user", content: "stop" },
				{ role: "tool_result", tool_use_id: "ghost", content: "orphan" },
			],
		});
		expect(turns.map((t) => t.kind)).toEqual(["tool_call", "tool_result", "user", "user"]);
		expect(turns[3]).toEqual({ kind: "user", text: "<tool-result>\norphan\n</tool-result>" });
	});
});

describe("content the format cannot hold (R-ET93)", () => {
	test("images and documents become notes saying how to retrieve them", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{ type: "image", source: { type: "file_ref", file_id: "f-9" } },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
					],
				},
			],
		});
		const text = turns[0]?.kind === "user" ? turns[0].text : "";
		expect(text).toContain("look");
		expect(text).toContain("file ID f-9");
		expect(text).toContain("image/png");
		expect(text).not.toContain("AAAA");
		expect(omittedNote({ type: "text", text: "x" })).toBeUndefined();
	});

	test("thinking blocks are not rendered", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret" },
						{ type: "text", text: "ok" },
					],
				},
			],
		});
		expect(turns).toEqual([{ kind: "assistant", text: "ok" }]);
	});
});

describe("splitting (R-ET103)", () => {
	test("no rendered message exceeds 100,000 characters", () => {
		const long = "a".repeat(AGY_MESSAGE_MAX_CHARS * 2 + 5);
		const { decoded } = roundTrip({
			stable: "",
			history: [
				{ role: "user", content: long },
				{ role: "tool_call", content: [{ type: "tool_use", id: "c", name: "t", input: {} }] },
				{ role: "tool_result", tool_use_id: "c", content: long },
			],
		});
		const texts = decoded.turns.map((t) => ("text" in t ? t.text : ""));
		for (const t of texts) expect(t.length).toBeLessThanOrEqual(AGY_MESSAGE_MAX_CHARS);
		expect(
			decoded.turns
				.filter((t) => t.kind === "user")
				.map((t) => ("text" in t ? t.text : ""))
				.join(""),
		).toBe(long);
		const results = decoded.turns.filter((t) => t.kind === "tool_result");
		expect(results.length).toBeGreaterThan(1);
		for (const r of results)
			expect("text" in r ? r.text.length : 0).toBeLessThanOrEqual(AGY_TOOL_RESULT_MAX_CHARS);
		expect(
			results
				.map((t) =>
					"text" in t ? t.text.replace(/^\[Part \d+ of \d+ of this result\.\]\n/, "") : "",
				)
				.join(""),
		).toBe(long);
	});

	test("a split never cuts a surrogate pair", () => {
		const text = `${"a".repeat(9)}😀b`;
		const parts = splitText(text, 10);
		expect(parts.join("")).toBe(text);
		expect(parts[0]).toBe("a".repeat(9));
	});
});

describe("order of parts (R-ET94, R-ET95)", () => {
	test("stable context, project instructions, summary, then messages", () => {
		const { decoded } = roundTrip({
			identityOverflow: "OVER",
			stable: "STABLE",
			project: { text: "PROJECT", satellite: "bound@mac", directory: "/repo" },
			summary: "SUMMARY",
			history: [{ role: "user", content: "MSG" }],
		});
		const texts = decoded.turns.map((t) => ("text" in t ? t.text : ""));
		expect(
			texts.map((t) => ["OVER", "STABLE", "PROJECT", "SUMMARY", "MSG"].find((k) => t.includes(k))),
		).toEqual(["OVER", "STABLE", "PROJECT", "SUMMARY", "MSG"]);
		expect(texts[2]).toContain('satellite="bound@mac" directory="/repo"');
	});

	test("project instructions are not part of the rules files", () => {
		const rules = splitRules("I am Polaris.");
		expect(rules.files).toEqual([{ name: "AGENTS.md", content: "I am Polaris." }]);
		expect(rules.overflow).toBe("");
	});
});

describe("rules files (R-ET88, R-ET89)", () => {
	test("no rules file exceeds 24,000 bytes; later files are always on", () => {
		const line = "Operating rule: always check the migration before shipping é.\n";
		const identity = line.repeat(700);
		const rules = splitRules(identity);
		expect(rules.files.length).toBeGreaterThan(1);
		expect(rules.files[0]?.name).toBe("AGENTS.md");
		for (const f of rules.files)
			expect(Buffer.byteLength(f.content)).toBeLessThanOrEqual(RULES_FILE_MAX_BYTES);
		for (const f of rules.files.slice(1))
			expect(f.content.startsWith("---\ntrigger: always_on\n")).toBe(true);
		const body =
			rules.files.map((f) => f.content.replace(/^---\n[\s\S]*?\n---\n/, "")).join("") +
			rules.overflow;
		expect(body).toBe(identity);
		// Byte-limited cuts end at a line break.
		expect(rules.files[0]?.content.endsWith("\n")).toBe(true);
	});

	test("rules stay within 20,000 tokens and the rest overflows", () => {
		const identity = "token ".repeat(60_000);
		const rules = splitRules(identity);
		const total = rules.files.reduce((s, f) => s + countTokens(f.content), 0);
		expect(total).toBeLessThanOrEqual(RULES_TOKEN_BUDGET);
		expect(rules.overflow.length).toBeGreaterThan(0);
		const body =
			rules.files.map((f) => f.content.replace(/^---\n[\s\S]*?\n---\n/, "")).join("") +
			rules.overflow;
		expect(body).toBe(identity);
	});
});

describe("ledger (R-ET106) and resume (R-ET107)", () => {
	const ledger: AgySessionLedger = ledgerFromRender({
		sessionId: "s1",
		sources: [
			{ id: "m1", contentHash: "h1", use: "message" },
			{ id: "m2", contentHash: "h2", use: "folded" },
			{ id: "m3", contentHash: "h3", use: "purged" },
			{ id: "p1", contentHash: "hp", use: "purge-record" },
			{ id: "m4", contentHash: "h4", use: "not-shown" },
		],
		repeated: {
			known: true,
			keys: [repeatedSourceKey("thread", "t"), repeatedSourceKey("memory", "k")],
		},
		credentialId: "cred-1",
		fileReadScope: "scope-a",
		identityHash: "id-1",
	});
	const base = (): ResumeState => ({
		runUsesHistory: true,
		session: { ledger, onThisHost: true, lastTurnCompleted: true },
		otherRouteServedSince: false,
		identityHash: "id-1",
		credentialId: "cred-1",
		fileReadScope: "scope-a",
		currentHashes: new Map([
			["m1", "h1"],
			["m2", "h2"],
			["m5", "h5"],
		]),
		purges: [{ id: "p1", targets: ["m1"] }],
		redactedKeys: new Set(),
	});

	test("the ledger holds shown and folded messages and the purge records", () => {
		expect(ledger.messages).toEqual([
			{ id: "m1", contentHash: "h1" },
			{ id: "m2", contentHash: "h2" },
		]);
		expect(ledger.purgeRecords).toEqual(["p1"]);
		const grown = ledgerAppend(ledger, [
			{ id: "m1", contentHash: "h1" },
			{ id: "m5", contentHash: "h5" },
		]);
		expect(grown.messages.map((m) => m.id)).toEqual(["m1", "m2", "m5"]);
	});

	test("resumes when every condition holds", () => {
		expect(decideResume(base())).toEqual({ resume: true, sessionId: "s1" });
	});

	const cases: [string, (s: ResumeState) => ResumeState][] = [
		["no-history", (s) => ({ ...s, runUsesHistory: false })],
		["no-session", ({ session: _, ...s }) => s],
		[
			"other-host",
			(s) => ({ ...s, session: { ledger, onThisHost: false, lastTurnCompleted: true } }),
		],
		[
			"last-turn-incomplete",
			(s) => ({ ...s, session: { ledger, onThisHost: true, lastTurnCompleted: false } }),
		],
		["other-route", (s) => ({ ...s, otherRouteServedSince: true })],
		["identity-changed", (s) => ({ ...s, identityHash: "id-2" })],
		["login-changed", (s) => ({ ...s, credentialId: "cred-2" })],
		["scope-changed", (s) => ({ ...s, fileReadScope: "scope-b" })],
		[
			"message-changed",
			(s) => ({
				...s,
				currentHashes: new Map([
					["m1", "edited"],
					["m2", "h2"],
				]),
			}),
		],
		["message-changed", (s) => ({ ...s, currentHashes: new Map([["m2", "h2"]]) })],
		["unreflected-purge", (s) => ({ ...s, purges: [...s.purges, { id: "p2", targets: ["m2"] }] })],
		[
			"repeated-redacted",
			(s) => ({ ...s, redactedKeys: new Set([repeatedSourceKey("memory", "k")]) }),
		],
	];
	for (const [reason, change] of cases) {
		test(`does not resume: ${reason}`, () => {
			expect(decideResume(change(base()))).toEqual({ resume: false, reason: reason as never });
		});
	}

	test("a purge that targets only messages the session does not hold does not block", () => {
		const s = base();
		expect(decideResume({ ...s, purges: [{ id: "p9", targets: ["m3", "m4"] }] }).resume).toBe(true);
	});
});

describe("review fixes", () => {
	const pairs = (turns: ReturnType<typeof planTurns>) => {
		const calls = turns.filter((t) => t.kind === "tool_call");
		const ids = calls.map((t) => (t.kind === "tool_call" ? t.callId : ""));
		expect(new Set(ids).size).toBe(ids.length);
		return turns
			.filter((t) => t.kind === "tool_result")
			.map((t) => (t.kind === "tool_result" ? [ids.indexOf(t.callId), t.text, t.input] : []));
	};

	test("repeated call IDs are paired by occurrence and made unique", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{ role: "tool_call", content: [{ type: "tool_use", id: "x", name: "t", input: { a: 1 } }] },
				{ role: "tool_result", tool_use_id: "x", content: "r1" },
				{ role: "tool_call", content: [{ type: "tool_use", id: "x", name: "t", input: { a: 2 } }] },
				{ role: "tool_result", tool_use_id: "x", content: "r2" },
			],
		});
		expect(turns.map((t) => t.kind)).toEqual([
			"tool_call",
			"tool_result",
			"tool_call",
			"tool_result",
		]);
		expect(pairs(turns)).toEqual([
			[0, "r1", { a: 1 }],
			[1, "r2", { a: 2 }],
		]);
	});

	test("parallel calls with repeated IDs are paired by occurrence", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{
					role: "tool_call",
					content: [
						{ type: "tool_use", id: "x", name: "t", input: { a: 1 } },
						{ type: "tool_use", id: "x", name: "t", input: { a: 2 } },
						{ type: "tool_use", id: "x-2", name: "t", input: { a: 3 } },
					],
				},
				{ role: "tool_result", tool_use_id: "x", content: "r1" },
				{ role: "tool_result", tool_use_id: "x", content: "r2" },
				{ role: "tool_result", tool_use_id: "x-2", content: "r3" },
			],
		});
		expect(pairs(turns)).toEqual([
			[0, "r1", { a: 1 }],
			[1, "r2", { a: 2 }],
			[2, "r3", { a: 3 }],
		]);
	});

	test("an oversized call input is replaced by a note and not repeated per result piece", () => {
		const big = "q".repeat(250_000);
		const long = "b".repeat(AGY_MESSAGE_MAX_CHARS * 2 + 7);
		const { decoded } = roundTrip({
			stable: "",
			history: [
				{
					role: "tool_call",
					content: [{ type: "tool_use", id: "big1", name: "write", input: { content: big } }],
				},
				{ role: "tool_result", tool_use_id: "big1", content: long },
			],
		});
		for (const t of decoded.turns) {
			const inputLen = "input" in t ? JSON.stringify(t.input).length : 0;
			const textLen = "text" in t ? t.text.length : 0;
			expect(inputLen + textLen).toBeLessThanOrEqual(AGY_MESSAGE_MAX_CHARS);
			expect(JSON.stringify(t)).not.toContain("qqqqqqqqqq");
		}
		const call = decoded.turns[0];
		expect(call?.kind).toBe("tool_call");
		const note = JSON.stringify(call && "input" in call ? call.input : {});
		expect(note).toContain("big1");
		expect(note).toContain("messages table");
		const results = decoded.turns.filter((t) => t.kind === "tool_result");
		expect(results.length).toBeGreaterThan(1);
		expect(
			results
				.map((t) =>
					"text" in t ? t.text.replace(/^\[Part \d+ of \d+ of this result\.\]\n/, "") : "",
				)
				.join(""),
		).toBe(long);
	});

	const good = (): AgySessionLedger =>
		ledgerFromRender({
			sessionId: "s1",
			sources: [{ id: "m1", contentHash: "h1", use: "message" }],
			repeated: { known: true, keys: [] },
			credentialId: "cred-1",
			fileReadScope: "scope-a",
			identityHash: "id-1",
		});
	const state = (ledger: unknown, over: Partial<ResumeState> = {}): ResumeState => ({
		runUsesHistory: true,
		session: { ledger: ledger as AgySessionLedger, onThisHost: true, lastTurnCompleted: true },
		otherRouteServedSince: false,
		identityHash: "id-1",
		credentialId: "cred-1",
		fileReadScope: "scope-a",
		currentHashes: new Map([["m1", "h1"]]),
		purges: [],
		redactedKeys: new Set(),
		...over,
	});

	test("a valid ledger resumes", () => {
		expect(decideResume(state(good()))).toEqual({ resume: true, sessionId: "s1" });
	});

	const invalid: [string, () => unknown][] = [
		["null", () => null],
		["empty object", () => ({})],
		["no messages field", () => ({ ...good(), messages: undefined })],
		["no purge records field", () => ({ ...good(), purgeRecords: undefined })],
		["empty message list", () => ({ ...good(), messages: [] })],
		["empty message ID", () => ({ ...good(), messages: [{ id: "", contentHash: "h1" }] })],
		["empty content hash", () => ({ ...good(), messages: [{ id: "m1", contentHash: "" }] })],
		["empty session ID", () => ({ ...good(), sessionId: "" })],
		["empty identity hash", () => ({ ...good(), identityHash: "" })],
		["missing credential ID", () => ({ ...good(), credentialId: undefined })],
	];
	for (const [what, ledger] of invalid) {
		test(`an invalid ledger does not resume: ${what}`, () => {
			expect(decideResume(state(ledger()))).toEqual({ resume: false, reason: "ledger-invalid" });
		});
	}

	test("two undefined credential IDs are not a match", () => {
		const ledger = { ...good(), credentialId: undefined };
		const s = state(ledger, { credentialId: undefined as unknown as string });
		expect(decideResume(s).resume).toBe(false);
	});

	test("an unknown list of repeated summaries and memories never resumes", () => {
		const ledger = ledgerFromRender({
			sessionId: "s1",
			sources: [{ id: "m1", contentHash: "h1", use: "message" }],
			repeated: { known: false },
			credentialId: "cred-1",
			fileReadScope: "scope-a",
			identityHash: "id-1",
		});
		expect(decideResume(state(ledger))).toEqual({ resume: false, reason: "repeated-unknown" });
	});

	test("a tool call inside a user message leaves a note; assistant documents use their text", () => {
		const turns = planTurns({
			stable: "",
			history: [
				{ role: "user", content: [{ type: "tool_use", id: "u1", name: "stray", input: {} }] },
				{
					role: "assistant",
					content: [
						{
							type: "document",
							source: { type: "file_ref", file_id: "d1" },
							text_representation: "DOC TEXT",
						} as never,
					],
				},
			],
		});
		expect(turns[0]?.kind === "user" ? turns[0].text : "").toContain("stray");
		expect(turns[1]).toEqual({ kind: "assistant", text: "DOC TEXT" });
	});

	test("default step timestamps are not in the future", () => {
		const now = Math.floor(Date.now() / 1000);
		const history: LLMMessage[] = Array.from({ length: 40 }, (_, i) => ({
			role: i % 2 ? "assistant" : "user",
			content: `m${i}`,
		}));
		const s = renderSession({ stable: "", history }, { cwd: CWD });
		const db = Database.deserialize(s.bytes);
		const rows = db.query("SELECT metadata FROM steps").all() as { metadata: Uint8Array }[];
		db.close();
		const stamps: bigint[] = [];
		const walk = (b: Uint8Array) => {
			const f = parseFields(b) ?? [];
			for (const x of f) {
				if ((x.no === 1 || x.no === 8) && x.wire === 2) {
					const inner = parseFields(x.value);
					const ts = inner?.find((y) => y.no === 1 && y.wire === 0);
					if (ts && ts.wire === 0) stamps.push(ts.value);
				}
			}
		};
		for (const r of rows) walk(r.metadata);
		expect(stamps.length).toBeGreaterThanOrEqual(40);
		for (const t of stamps) expect(Number(t)).toBeLessThanOrEqual(now + 1);
	});
});

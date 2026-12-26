/**
 * #482: offload pointers in reduced history expose an explicit recovery path
 * that survives a restart (no sandbox hydration), and missing / deleted
 * payloads are reported as unavailable rather than left as dead `cat` paths.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, softDelete } from "@bound/core";
import type { LLMMessage } from "@bound/llm";
import { buildOffloadMessage, OFFLOAD_UNAVAILABLE_PREFIX } from "@bound/shared";
import { assembleContext } from "../context-assembly";
import { resolveOffloadPointer } from "../offload-recovery";
import { offloadToolResultPath } from "../tool-result-offload";
import { createQueryTool } from "../tools/query";
import type { ToolContext } from "../types";
import { compactStoredMessagesInPlace } from "../warm-compaction";

const THREAD = "thread-offload";
const SITE = "site-offload";
let db: Database;

function ts(i: number): string {
	return new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
}

function insertMessage(id: string, role: string, content: string, i: number, toolName?: string) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, toolName ?? null, ts(i), ts(i)],
	);
}

function insertFile(id: string, path: string, content: string, owner: string | null = "u1") {
	db.run(
		"INSERT INTO files (id, path, content, is_binary, size_bytes, created_at, modified_at, deleted, created_by, host_origin) VALUES (?, ?, ?, 0, ?, ?, ?, 0, ?, 'local')",
		[id, path, content, content.length, ts(0), ts(0), owner],
	);
}

/** A tool cycle whose result was offloaded; returns the pointer + payload. */
function seedOffloadedCycle(callId: string, payload: string): { path: string; pointer: string } {
	const path = offloadToolResultPath(THREAD, callId);
	const pointer = buildOffloadMessage(path, payload.length, "bash");
	insertMessage("u1", "user", "dump the logs", 1);
	insertMessage(
		`tc-${callId}`,
		"tool_call",
		JSON.stringify([{ type: "tool_use", id: callId, name: "bash", input: { command: "cat log" } }]),
		2,
	);
	insertMessage(`tr-${callId}`, "tool_result", pointer, 3, callId);
	insertMessage("a1", "assistant", "done", 4);
	return { path, pointer };
}

async function runQuery(sql: string): Promise<string> {
	const out = await createQueryTool({ db } as unknown as ToolContext, {
		authorization: "operator",
	}).execute?.({ sql });
	return typeof out === "string" ? out : String((out as { content?: unknown }).content);
}

function toolResultText(messages: LLMMessage[]): string {
	const tr = messages.find((m) => m.role === "tool_result");
	return String(tr?.content);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	const now = ts(0);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u1', 'Kara', NULL, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u1', 'web', 'local', 0, ?, ?, ?, 0)",
		[THREAD, now, now, now],
	);
});

describe("#482 offload pointer recovery (cold Stage 1.5)", () => {
	it("a live offload gains an exact SQL route that works after a restart (no sandbox)", async () => {
		const payload = `line1\tcol\nline2\r\n${"z\t".repeat(30_000)}tail\n`;
		const { path } = seedOffloadedCycle("call-live", payload);
		insertFile("f-live", path, payload);

		// Fresh assembly over the DB alone simulates a restarted daemon.
		const r = assembleContext({ db, threadId: THREAD, userId: "u1", contextWindow: 200_000 });
		const text = toolResultText(r.messages);
		expect(text).toContain(`saved to: ${path}`);
		const sql = text.match(/query "(SELECT length\(content\) AS chars, json_quote[^"]+)"/)?.[1];
		expect(sql).toBeDefined();

		// Page the payload back through the real query tool; it is byte-exact.
		let out = "";
		for (let start = 1; start <= payload.length; start += 4000) {
			const tsv = await runQuery(
				(sql as string).replace("substr(content, 1,", `substr(content, ${start},`),
			);
			const lines = tsv.split("\n");
			expect(lines.length).toBe(3);
			const cols = lines[0].split("\t");
			const row = lines[1].split("\t");
			expect(Number(row[cols.indexOf("chars")])).toBe(payload.length);
			out += JSON.parse(row[cols.indexOf("body_json")]);
		}
		expect(out).toBe(payload);
	});

	it("a deleted offload is reported unavailable, not left as a dead path", () => {
		const { path } = seedOffloadedCycle("call-del", "x".repeat(60_000));
		insertFile("f-del", path, "x".repeat(60_000));
		softDelete(db, "files", "f-del", SITE);

		const r = assembleContext({ db, threadId: THREAD, userId: "u1", contextWindow: 200_000 });
		const text = toolResultText(r.messages);
		expect(text.startsWith(OFFLOAD_UNAVAILABLE_PREFIX)).toBe(true);
		expect(text).toContain("has since been deleted");
		expect(text).not.toContain("cat ");
		expect(text).toContain("60000 characters");
	});

	it("a never-persisted offload (crash before FS_PERSIST) is reported missing", () => {
		seedOffloadedCycle("call-missing", "y".repeat(55_000));
		const r = assembleContext({ db, threadId: THREAD, userId: "u1", contextWindow: 200_000 });
		const text = toolResultText(r.messages);
		expect(text.startsWith(OFFLOAD_UNAVAILABLE_PREFIX)).toBe(true);
		expect(text).toContain("never persisted");
	});

	it("resolution is pure over the DB and ignores non-pointer bodies", () => {
		const { path, pointer } = seedOffloadedCycle("call-pure", "p".repeat(51_000));
		insertFile("f-pure", path, "p".repeat(51_000));
		const caller = { threadId: THREAD };
		expect(resolveOffloadPointer(db, "ordinary output", caller)).toBeNull();
		const a = resolveOffloadPointer(db, pointer, caller);
		const b = resolveOffloadPointer(db, pointer, caller);
		expect(a?.status).toBe("available");
		expect(a?.content).toBe(b?.content as string);
	});

	it.each(["u2", null])(
		"#865: a file owned by %p is not offered to a user whose query cannot read it",
		(owner) => {
			const { path, pointer } = seedOffloadedCycle("call-other", "s".repeat(51_000));
			const missing = resolveOffloadPointer(db, pointer, { threadId: THREAD });
			insertFile("f-other", path, "s".repeat(51_000), owner);
			const assemble = (operatorUserId?: string) =>
				toolResultText(
					assembleContext({
						db,
						threadId: THREAD,
						userId: "u1",
						contextWindow: 200_000,
						operatorUserId,
					}).messages,
				);
			const text = assemble();
			expect(text).toStartWith(OFFLOAD_UNAVAILABLE_PREFIX);
			expect(text).not.toContain("SELECT");
			// The same words as a missing file, live or deleted: the text confirms nothing.
			expect(resolveOffloadPointer(db, pointer, { threadId: THREAD })).toEqual(missing);
			// The operator's query reads every file, so the route is real there.
			expect(assemble("u1")).toContain("json_quote(substr(content, 1, 4000))");
			softDelete(db, "files", "f-other", SITE);
			expect(resolveOffloadPointer(db, pointer, { threadId: THREAD })).toEqual(missing);
		},
	);
});

describe("#482 warm compaction never stubs offload pointers", () => {
	it("pointer bodies (live or unavailable) are left as their own recovery path", () => {
		const path = offloadToolResultPath(THREAD, "call-w");
		const pointer = `${buildOffloadMessage(path, 90_000, "bash")}\n${"pad ".repeat(200)}`;
		const unavailable = `${OFFLOAD_UNAVAILABLE_PREFIX}90000 characters from "bash"]\n${"pad ".repeat(200)}`;
		const messages: LLMMessage[] = [
			{ role: "user", content: "go" },
			{ role: "tool_call", content: "[]" },
			{ role: "tool_result", content: pointer, tool_use_id: "call-w" },
			{ role: "tool_call", content: "[]" },
			{ role: "tool_result", content: unavailable, tool_use_id: "call-w2" },
			{ role: "tool_call", content: "[]" },
			{ role: "tool_result", content: "r".repeat(2_000), tool_use_id: "call-w3" },
			{ role: "user", content: "next" },
		];
		const res = compactStoredMessagesInPlace(messages, {
			truncationTargetTokens: 1,
			recentWindow: 1,
			threadId: THREAD,
		});
		expect(messages[2].content).toBe(pointer);
		expect(messages[4].content).toBe(unavailable);
		expect(String(messages[6].content)).toContain(
			"json_quote(substr(content, 1, 4000)) AS body_json",
		);
		expect(res.stubbedToolResults).toBe(1);
	});
});

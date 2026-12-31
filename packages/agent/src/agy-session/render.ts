/**
 * Render an agy session from the parts of an assembled context
 * (R-ET91 to R-ET95, R-ET103).
 *
 * agy 1.6.5 stores a session as one SQLite file in
 * `conversations/<session id>.db`, one row per step, each step a protobuf
 * payload. The layout below is the one agy resumed on two models when built
 * from scratch; field numbers have no published schema.
 */

import { Database } from "bun:sqlite";
import type { ContentBlock, LLMMessage } from "@bound/llm";
import { pbBytes, pbInt, pbMessage } from "./protobuf";
import { safeCut } from "./rules";

/** R-ET101: no prompt, and under R-ET103 no rendered message, exceeds this. */
export const AGY_MESSAGE_MAX_CHARS = 100_000;

/**
 * A tool call's input above this many characters of JSON is replaced by a
 * note (R-ET93). The input is repeated in each result step, so it also
 * shortens the result pieces that follow the call.
 */
const AGY_CALL_INPUT_MAX_CHARS = 20_000;

/**
 * agy cuts a tool result step to about 49,000 characters before the model
 * sees it, so result pieces stay below this, input included.
 */
export const AGY_TOOL_RESULT_MAX_CHARS = 40_000;

export const STEP_USER = 14;
export const STEP_PLANNER = 15;
export const STEP_TOOL_RESULT = 132;
const SOURCE_USER = 4;
const SOURCE_MODEL = 2;
const STATUS_DONE = 3;

/**
 * The parts of R-ET78 the renderer reads. The caller builds this from what
 * `assembleContext` returns with `withParts`; it is not that shape itself.
 */
export interface AgyRenderInput {
	stable: string;
	project?: { text: string; satellite?: string; directory?: string };
	/** Summary of older messages, when the caller keeps it apart from `history`. */
	summary?: string;
	history: readonly LLMMessage[];
	/** Identity text that did not fit the rules files (R-ET89); goes first. */
	identityOverflow?: string;
}

export interface AgyRenderOptions {
	/** Directory the session runs in; becomes the workspace URI. */
	cwd: string;
	sessionId?: string;
	/** Seconds since the epoch of the first step. */
	startSec?: number;
	randomId?: () => string;
}

export interface AgyRenderedSession {
	sessionId: string;
	/** The SQLite file, to write as `conversations/<sessionId>.db`. */
	bytes: Uint8Array;
	steps: number;
}

/** A neutral step before encoding. */
export type AgyTurn =
	| { kind: "user"; text: string }
	| { kind: "assistant"; text: string }
	| { kind: "tool_call"; callId: string; name: string; input: Record<string, unknown> }
	| {
			kind: "tool_result";
			callId: string;
			name: string;
			input: Record<string, unknown>;
			text: string;
	  };

/** Split text into pieces of at most `max` characters, never inside a surrogate pair. */
export function splitText(text: string, max = AGY_MESSAGE_MAX_CHARS): string[] {
	if (text.length <= max) return [text];
	const out: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const cut = safeCut(rest, max);
		out.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	if (rest.length > 0) out.push(rest);
	return out;
}

/** R-ET93: a note for content the session format cannot hold. */
export function omittedNote(block: ContentBlock): string | undefined {
	if (block.type === "image" || block.type === "document") {
		const what = block.type === "image" ? "An image" : "A document";
		const src = block.source;
		if (src.type === "file_ref") {
			return `[${what} was left out here. Read it from the files table, file ID ${src.file_id}.]`;
		}
		return `[${what} (${src.media_type}) was left out here. It is stored inline in this thread's message; read that message from the messages table to retrieve it.]`;
	}
	return undefined;
}

function blocksText(content: LLMMessage["content"]): string {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const b of content) {
		if (b.type === "text") parts.push(b.text);
		else if (b.type === "document" && b.text_representation) {
			parts.push(b.text_representation);
		} else if (b.type === "tool_use") {
			parts.push(droppedCallNote(b));
		} else {
			const note = omittedNote(b);
			if (note) parts.push(note);
		}
	}
	return parts.join("\n");
}

/** R-ET93: a tool call found where the format has no place for one. */
function droppedCallNote(b: Extract<ContentBlock, { type: "tool_use" }>): string {
	return `[A call to the tool ${b.name} (call ID ${b.id}) was left out here. Read it from this thread's message in the messages table.]`;
}

/** R-ET93: replace a call input too long to repeat with a note. */
function callInput(b: Extract<ContentBlock, { type: "tool_use" }>): Record<string, unknown> {
	const size = (JSON.stringify(b.input) ?? "").length;
	if (size <= AGY_CALL_INPUT_MAX_CHARS) return b.input;
	return {
		omitted: `[The input of this ${b.name} call (${size} characters) was left out here. Read it from the tool_use block with call ID ${b.id} in this thread's message in the messages table.]`,
	};
}

function label(title: string, body: string): string {
	return `<${title}>\n${body}\n</${title}>`;
}

/**
 * Turn the assembled parts into neutral steps: identity overflow, stable
 * context, project instructions, summary, then the messages (R-ET94, R-ET95),
 * each tool call followed by its result (R-ET92), no text over the limit
 * (R-ET103).
 */
export function planTurns(input: AgyRenderInput): AgyTurn[] {
	const turns: AgyTurn[] = [];
	const pushText = (kind: "user" | "assistant", text: string) => {
		if (text.length === 0) return;
		for (const piece of splitText(text)) turns.push({ kind, text: piece });
	};
	if (input.identityOverflow)
		pushText("user", label("operating-instructions-continued", input.identityOverflow));
	if (input.stable) pushText("user", input.stable);
	if (input.project) {
		const where = [
			input.project.satellite ? `satellite="${input.project.satellite}"` : "",
			input.project.directory ? `directory="${input.project.directory}"` : "",
		]
			.filter(Boolean)
			.join(" ");
		pushText(
			"user",
			`<project-instructions${where ? ` ${where}` : ""}>\n${input.project.text}\n</project-instructions>`,
		);
	}
	if (input.summary) pushText("user", label("summary-of-older-messages", input.summary));

	// Calls are paired with results by occurrence of their ID: the n-th result
	// for an ID answers the n-th unanswered call with it. Each call gets an ID
	// unique within the session made only of [A-Za-z0-9_-], which Anthropic
	// models behind agy require, since the history may repeat IDs or use others.
	// A call is written directly before its result: agy loses all but one of
	// several call steps written back to back.
	type Call = { id: string; name: string; input: Record<string, unknown>; answered: boolean };
	const open = new Map<string, Call[]>();
	const used = new Set<string>();
	const pendingCalls: Call[] = [];
	const uniqueId = (id: string): string => {
		const base = id.replace(/[^A-Za-z0-9_-]/g, "_") || "call";
		let key = base;
		for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
		used.add(key);
		return key;
	};
	const take = (id: string): Call | undefined => {
		const q = open.get(id);
		const call = q?.shift();
		if (q && q.length === 0) open.delete(id);
		return call;
	};
	/**
	 * Write a call and its result. agy shows the model only the start of a long
	 * result step, and reads one result per call, so a long result becomes
	 * several calls, each with one piece.
	 */
	const emit = (call: Call, text: string) => {
		call.answered = true;
		const room = AGY_TOOL_RESULT_MAX_CHARS - (JSON.stringify(call.input) ?? "").length - 64;
		const pieces = splitText(text, room);
		pieces.forEach((piece, i) => {
			const callId = uniqueId(i === 0 ? call.id : `${call.id}_part${i + 1}`);
			const body =
				pieces.length > 1 ? `[Part ${i + 1} of ${pieces.length} of this result.]\n${piece}` : piece;
			turns.push({ kind: "tool_call", callId, name: call.name, input: call.input });
			turns.push({ kind: "tool_result", callId, name: call.name, input: call.input, text: body });
		});
	};
	const closePending = () => {
		for (const call of pendingCalls.splice(0)) {
			if (call.answered) continue;
			for (const [id, q] of open) {
				const i = q.indexOf(call);
				if (i >= 0) q.splice(i, 1);
				if (q.length === 0) open.delete(id);
			}
			emit(call, "[No result was recorded for this tool call.]");
		}
	};
	const addCall = (b: Extract<ContentBlock, { type: "tool_use" }>) => {
		const call: Call = { id: b.id, name: b.name, input: callInput(b), answered: false };
		const q = open.get(b.id) ?? [];
		q.push(call);
		open.set(b.id, q);
		pendingCalls.push(call);
	};

	for (const m of input.history) {
		if (m.role === "system" || m.role === "cache") continue;
		if (m.role === "tool_result") {
			const call = take(m.tool_use_id ?? "");
			const text = blocksText(m.content);
			if (!call) {
				// A result whose call the history does not hold: keep the text as a note.
				closePending();
				pushText("user", label("tool-result", text));
				continue;
			}
			emit(call, text);
			continue;
		}
		if (m.role === "tool_call" || m.role === "assistant") {
			if (typeof m.content === "string") {
				closePending();
				pushText("assistant", m.content);
				continue;
			}
			const textParts: string[] = [];
			const flushText = () => {
				if (textParts.length) pushText("assistant", textParts.splice(0).join("\n"));
			};
			let opened = false;
			for (const b of m.content) {
				if (b.type === "tool_use") {
					if (!opened) {
						closePending();
						opened = true;
					}
					flushText();
					addCall(b);
				} else if (b.type === "text") textParts.push(b.text);
				else if (b.type === "thinking") continue;
				else if (b.type === "document" && b.text_representation)
					textParts.push(b.text_representation);
				else {
					const note = omittedNote(b);
					if (note) textParts.push(note);
				}
			}
			if (!opened) closePending();
			flushText();
			continue;
		}
		// user, developer
		closePending();
		pushText("user", blocksText(m.content));
	}
	closePending();
	return turns;
}

const SCHEMA = [
	"CREATE TABLE `trajectory_meta` (`trajectory_id` text,`cascade_id` text,`trajectory_type` integer,`source` integer,PRIMARY KEY (`trajectory_id`))",
	"CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`has_subtrajectory` numeric NOT NULL DEFAULT false,`metadata` blob,`error_details` blob,`permissions` blob,`task_details` blob,`render_info` blob,`step_payload` blob,`step_format` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
	"CREATE TABLE `gen_metadata` (`idx` integer,`data` blob,`size` integer NOT NULL DEFAULT 0,PRIMARY KEY (`idx`))",
	"CREATE TABLE `executor_metadata` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
	"CREATE TABLE `parent_references` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
	'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))',
	"CREATE TABLE `battle_mode_infos` (`idx` integer,`data` blob,PRIMARY KEY (`idx`))",
];

function argText(v: unknown): string {
	return typeof v === "string" ? v : (JSON.stringify(v) ?? "");
}

/** Encode planned turns into an agy session file. */
export function renderSession(
	input: AgyRenderInput,
	options: AgyRenderOptions,
): AgyRenderedSession {
	const rid = options.randomId ?? (() => crypto.randomUUID());
	const sessionId = options.sessionId ?? rid();
	const trajectory = rid();
	const turns = planTurns(input);
	// Steps are 5 seconds apart; by default the last one ends now, not later.
	const start = options.startSec ?? Math.floor(Date.now() / 1000) - turns.length * 5;
	const workspace = `file://${options.cwd}`;

	const db = new Database(":memory:");
	try {
		db.run("PRAGMA user_version = 1");
		for (const sql of SCHEMA) db.run(sql);
		// Raw read justification: writes an agy session file in memory, not a bound table.
		db.query("INSERT INTO trajectory_meta VALUES (?,?,4,17)").run(trajectory, sessionId);
		// Raw read justification: writes an agy session file in memory, not a bound table.
		db.query("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(
			Buffer.concat([
				pbMessage(1, pbBytes(1, workspace), pbBytes(3, "")),
				pbMessage(2, pbInt(1, start)),
				pbBytes(3, rid()),
				pbBytes(6, sessionId),
				pbBytes(7, workspace),
				pbBytes(18, "default-cli-project"),
				pbInt(25, 1),
			]),
		);
		// Raw read justification: writes an agy session file in memory, not a bound table.
		const insert = db.query(
			"INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?,?,?,?,?)",
		);
		let idx = 0;
		let execution = rid();
		const add = (type: number, source: number, body: Buffer, call?: Buffer) => {
			const ts = start + idx * 5;
			const meta = Buffer.concat([
				pbMessage(1, pbInt(1, ts)),
				pbInt(3, source),
				...(call ? [pbBytes(4, call)] : []),
				...(source === SOURCE_MODEL ? [pbMessage(8, pbInt(1, ts + 1))] : []),
				pbBytes(12, execution),
				pbMessage(
					20,
					pbBytes(1, trajectory),
					...(idx ? [pbInt(2, idx)] : []),
					pbBytes(4, sessionId),
				),
				pbBytes(35, rid().replaceAll("-", "")),
			]);
			insert.run(
				idx,
				type,
				STATUS_DONE,
				meta,
				Buffer.concat([pbInt(1, type), pbInt(4, STATUS_DONE), pbBytes(5, meta), body]),
			);
			idx++;
		};
		const callBytes = (t: { callId: string; name: string; input: Record<string, unknown> }) =>
			Buffer.concat([
				pbBytes(1, t.callId),
				pbBytes(2, t.name),
				pbBytes(3, JSON.stringify(t.input)),
			]);
		db.transaction(() => {
			for (const t of turns) {
				if (t.kind === "user") {
					execution = rid();
					add(
						STEP_USER,
						SOURCE_USER,
						pbMessage(19, pbBytes(2, t.text), pbMessage(3, pbBytes(1, t.text))),
					);
				} else if (t.kind === "assistant") {
					add(
						STEP_PLANNER,
						SOURCE_MODEL,
						pbMessage(20, pbBytes(1, t.text), pbBytes(8, t.text), pbInt(12, 2)),
					);
				} else if (t.kind === "tool_call") {
					add(STEP_PLANNER, SOURCE_MODEL, pbMessage(20, pbBytes(7, callBytes(t)), pbInt(12, 2)));
				} else {
					const args = Object.entries(t.input).map(([k, v]) =>
						pbMessage(1, pbBytes(1, k), pbBytes(2, argText(v))),
					);
					add(
						STEP_TOOL_RESULT,
						SOURCE_MODEL,
						pbMessage(140, ...args, pbMessage(2, pbBytes(1, t.text))),
						callBytes(t),
					);
				}
			}
		})();
		return { sessionId, bytes: db.serialize(), steps: idx };
	} finally {
		db.close();
	}
}

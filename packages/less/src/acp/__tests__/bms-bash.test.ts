/**
 * `bms_bash` in ACP (#655): the daemon runs the command, the editor gets the
 * same terminal card as for the boundless shell, ending with the full output.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk";
import type { ToolCallRequest } from "@bound/client";
import type { Message } from "@bound/shared";
import { appendToolDuration, buildOffloadMessage, offloadToolResultPath } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { AcpSession, type AcpSessionDeps } from "../session";

type Update = Record<string, unknown> & {
	sessionUpdate: string;
	_meta?: Record<string, { data?: string; exit_code?: number; cwd?: string }>;
};

function setup(opts?: {
	files?: Record<string, string>;
	/** `modified_at` of the daemon files. */
	fileTimes?: Record<string, string>;
	history?: Message[];
	toolHandlers?: AcpSessionDeps["toolHandlers"];
	fileGate?: Promise<void>;
	offloadReadTimeoutMs?: number;
	/** Awaited by every `session/update`, as a stalled editor would hold it. */
	write?: () => Promise<void>;
	/** Runs after a history read took its rows; the read returns once it does. */
	onList?: () => void | Promise<void>;
}) {
	const reads: string[] = [];
	const updates: Update[] = [];
	const cancelled: string[] = [];
	const history: Message[] = opts?.history ?? [];
	const session = new AcpSession({
		sessionId: "t1",
		cwd: "/work",
		hostname: "h",
		shell: { toolName: "boundless_shell", kind: "posix" } as AcpSessionDeps["shell"],
		conn: {
			async sessionUpdate(params: SessionNotification) {
				updates.push(params.update as SessionUpdate as unknown as Update);
				await opts?.write?.();
			},
			async requestPermission() {
				return { outcome: { outcome: "selected", optionId: "allow_once" } };
			},
		},
		client: {
			sendMessage: () => true,
			cancelThread: async (threadId: string) => {
				cancelled.push(threadId);
				return { cancelled: true as const, thread_id: threadId };
			},
			getFile: async (path: string) => {
				reads.push(path);
				await opts?.fileGate;
				const content = opts?.files?.[path];
				if (content === undefined) throw new Error("not found");
				return { content, modified_at: opts?.fileTimes?.[path] } as never;
			},
			listMessages: async (_threadId: string, options?: { limit?: number }) => {
				const rows = history.slice(-(options?.limit ?? history.length));
				await opts?.onList?.();
				return rows;
			},
		},
		toolHandlers: opts?.toolHandlers ?? new Map(),
		clientToolNames: new Set(["boundless_shell"]),
		modelId: null,
		logger: { info() {}, warn() {}, error() {} } as unknown as AcpSessionDeps["logger"],
		...(opts?.offloadReadTimeoutMs !== undefined
			? { offloadReadTimeoutMs: opts.offloadReadTimeoutMs }
			: {}),
	});
	return { session, updates, cancelled, history, reads };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const started = (callId = "c1", command = "seq 3", threadId = "t1") => ({
	thread_id: threadId,
	call_id: callId,
	tool: "bms_bash",
	args: { command },
});
const cards = (updates: Update[]) => updates.filter((u) => u.sessionUpdate === "tool_call");
const last = (updates: Update[]) => updates.at(-1) as Update;
const row = (content: string, exitCode = 0, callId = "c1") =>
	({ role: "tool_result", tool_name: callId, content, exit_code: exitCode }) as Message;

describe("ACP bms_bash card", () => {
	it("opens a running terminal card from tool:started", async () => {
		const { session, updates } = setup();
		session.handleToolStarted(started());
		await flush();
		const [card] = cards(updates);
		const id = card?.toolCallId as string;
		expect(card).toMatchObject({
			title: "seq 3",
			kind: "execute",
			status: "in_progress",
			content: [{ type: "terminal", terminalId: id }],
			_meta: { tool_name: "bms_bash", terminal_info: { terminal_id: id, cwd: "/home/user" } },
		});
	});

	it("keeps one card across the response stream, the start signal and the result", async () => {
		const { session, updates } = setup();
		void session.runPrompt("go");
		await session.handleStreamChunk({ type: "tool_use_start", id: "c1", name: "bms_bash" });
		await session.handleStreamChunk({
			type: "tool_use_args",
			id: "c1",
			partial_json: '{"command":"seq 3"}',
		});
		await session.handleStreamChunk({ type: "tool_use_end", id: "c1" });
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", "1\n2\n3\n\n\n[duration: 0.100s]", 0);
		session.handleThreadStatus(true);
		session.handleThreadStatus(false);
		await flush();
		expect(cards(updates)).toHaveLength(1);
		expect(cards(updates)[0]?.title).toBe("seq 3");
		const id = cards(updates)[0]?.toolCallId;
		const finals = updates.filter((u) => u.status === "completed");
		expect(finals).toHaveLength(1);
		expect(finals[0]).toMatchObject({
			toolCallId: id,
			_meta: {
				terminal_output: { data: "1\n2\n3" },
				terminal_exit: { terminal_id: id, exit_code: 0 },
			},
			rawOutput: { output: "1\n2\n3", exitCode: 0 },
		});
	});

	it("streams tool:output and replaces the preview with the full offloaded output", async () => {
		const path = "/home/user/.tool-results/t1/c1.txt";
		const full = `${"line\n".repeat(20)}end`;
		const { session, updates } = setup({ files: { [path]: full } });
		session.handleToolStarted(started());
		session.handleToolOutput({ thread_id: "t1", call_id: "c1", stream: "stdout", chunk: "line\n" });
		session.handleToolOutput({ thread_id: "aux", call_id: "c1", stream: "stdout", chunk: "leak" });
		await flush();
		expect(last(updates)._meta?.terminal_output?.data).toBe("line\n");
		expect(JSON.stringify(updates)).not.toContain("leak");

		session.handleToolResultMessage("c1", buildOffloadMessage(path, full.length, "bms_bash"), 1);
		await flush();
		expect(last(updates)).toMatchObject({
			status: "failed",
			_meta: { terminal_output: { data: `\x1bc${full}` }, terminal_exit: { exit_code: 1 } },
			rawOutput: { output: full, exitCode: 1 },
		});
	});

	it("says so when the offloaded output cannot be read", async () => {
		const { session, updates } = setup();
		session.handleToolStarted(started());
		const path = "/home/user/.tool-results/t1/c1.txt";
		session.handleToolResultMessage("c1", buildOffloadMessage(path, 60000, "bms_bash"), 0);
		await flush();
		expect(last(updates)._meta?.terminal_output?.data).toContain(
			"Offloaded output unavailable: offload file was pruned or is unreadable.",
		);
	});

	it("does not fetch a path that a command merely printed", async () => {
		const other = "/home/user/.tool-results/other-thread.txt";
		const { session, updates, reads } = setup({ files: { [other]: "secret" } });
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", buildOffloadMessage(other, 6, "bms_bash"), 0);
		await flush();
		expect(reads).toEqual([]);
		expect(JSON.stringify(updates)).not.toContain("secret");
	});

	it("rejects a saved file that another call with the same id overwrote", async () => {
		const path = "/home/user/.tool-results/t1/c1.txt";
		const { session, updates } = setup({ files: { [path]: "another thread's output" } });
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", buildOffloadMessage(path, 60000, "bms_bash"), 0);
		await flush();
		expect(JSON.stringify(updates)).not.toContain("another thread's");
		expect(last(updates)._meta?.terminal_output?.data).toContain("Offloaded output unavailable");
	});

	it("cuts an oversized daemon offload too", async () => {
		const path = "/home/user/.tool-results/t1/c1.txt";
		const full = `HEAD\n${"z".repeat(3 * 1024 * 1024)}\nTAIL`;
		const { session, updates } = setup({ files: { [path]: full } });
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", buildOffloadMessage(path, full.length, "bms_bash"), 0);
		await flush();
		const sent = JSON.stringify(last(updates));
		expect(sent.length).toBeLessThan(5 * 1024 * 1024);
		expect(sent).toContain("characters omitted");
		expect(sent).toContain("TAIL");
	});

	it("does not let a hung file read hold the prompt open", async () => {
		const { session, updates } = setup({
			fileGate: new Promise<void>(() => {}),
			offloadReadTimeoutMs: 1,
		});
		let stop: string | undefined;
		void session.runPrompt("go").then((r) => {
			stop = r.stopReason;
		});
		session.handleThreadStatus(true);
		session.handleToolStarted(started());
		const path = "/home/user/.tool-results/t1/c1.txt";
		session.handleToolResultMessage("c1", buildOffloadMessage(path, 60000, "bms_bash"), 0);
		session.handleThreadStatus(false);
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
		expect(stop).toBe("end_turn");
		expect(last(updates)._meta?.terminal_output?.data).toContain("Offloaded output unavailable");
	});

	it("a daemon call never aborts a local tool or asks for permission", async () => {
		let release = () => {};
		const running = new Promise<void>((resolve) => {
			release = resolve;
		});
		let local: AbortSignal | undefined;
		const { session, cancelled } = setup({
			toolHandlers: new Map([
				[
					"boundless_shell",
					async (_args: unknown, signal: AbortSignal) => {
						local = signal;
						await running;
						return { content: [{ type: "text" as const, text: "ok" }] };
					},
				],
			]),
		});
		const client = session.handleToolCall({
			call_id: "c2",
			thread_id: "t1",
			tool_name: "boundless_shell",
			arguments: { command: "true" },
		} as ToolCallRequest);
		await flush();
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", "boom", 1);
		session.handleToolStarted(started("c3"));
		session.handleThreadStatus(false);
		await flush();
		expect(local?.aborted).toBe(false);
		expect(cancelled).toEqual([]);
		release();
		await client;
	});

	it("resolves the prompt only after the full output has been sent", async () => {
		const path = "/home/user/.tool-results/t1/c1.txt";
		let release = () => {};
		const fileGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { session, updates } = setup({
			files: { [path]: "all of it" },
			fileGate,
		});
		let stop: string | undefined;
		void session.runPrompt("go").then((r) => {
			stop = r.stopReason;
		});
		session.handleThreadStatus(true);
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", buildOffloadMessage(path, 9, "bms_bash"), 0);
		session.handleThreadStatus(false);
		await flush();
		expect(stop).toBeUndefined();
		release();
		await flush();
		expect(stop).toBe("end_turn");
		expect(last(updates).status).toBe("completed");
	});

	it("sends output beyond Zed's 10,000-line scrollback as a text block", async () => {
		const { session, updates } = setup();
		const full = "x\n".repeat(10_001).trimEnd();
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", full, 0);
		await flush();
		expect(last(updates).content).toEqual([
			{ type: "content", content: { type: "text", text: full } },
		]);
		expect(last(updates)._meta?.terminal_output).toBeUndefined();
		expect(last(updates)._meta?.terminal_exit?.exit_code).toBe(0);
	});

	it("counts wrapped rows against the scrollback, not only newlines", async () => {
		const { session, updates } = setup();
		const full = `${"y".repeat(400)}\n`.repeat(3_000).trimEnd();
		session.handleToolStarted(started());
		session.handleToolResultMessage("c1", full, 0);
		await flush();
		expect(last(updates)._meta?.terminal_output).toBeUndefined();
		expect(last(updates).content).toHaveLength(1);
	});

	it("gives a reused call id to the new tool, not to a closed shell card", async () => {
		const { session, updates } = setup();
		session.handleToolStarted(started("call_1"));
		session.handleThreadStatus(false);
		void session.runPrompt("next");
		await session.handleStreamChunk({ type: "tool_use_start", id: "call_1", name: "memory" });
		session.handleToolResultMessage("call_1", "stored", 0);
		await flush();
		const memory = cards(updates).at(-1)?.toolCallId;
		expect(last(updates)).toMatchObject({ toolCallId: memory, status: "completed" });
		expect(last(updates).content).toEqual([
			{ type: "content", content: { type: "text", text: "stored" } },
		]);
	});

	it("cancel asks the daemon and fails a card that got no result", async () => {
		const { session, updates, cancelled } = setup();
		let stop: string | undefined;
		void session.runPrompt("go").then((r) => {
			stop = r.stopReason;
		});
		session.handleThreadStatus(true);
		session.handleToolStarted(started());
		await session.cancel();
		session.handleThreadStatus(false);
		await flush();
		expect(cancelled).toEqual(["t1"]);
		expect(stop).toBe("cancelled");
		expect(last(updates)).toMatchObject({ status: "failed", _meta: { terminal_exit: {} } });
	});

	it("close and eviction end open cards without a turn", async () => {
		for (const end of ["close", "evict"] as const) {
			const { session, updates } = setup();
			session.handleToolStarted(started());
			if (end === "close") await session.close();
			else session.handleEvicted();
			await flush();
			expect(updates.filter((u) => u.status === "failed")).toHaveLength(1);
		}
	});

	it("keeps the card open while the thread is only waiting on a client tool", async () => {
		let release = () => {};
		const running = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { session, updates } = setup({
			toolHandlers: new Map([
				[
					"boundless_shell",
					async () => {
						await running;
						return { content: [{ type: "text" as const, text: "ok" }] };
					},
				],
			]),
		});
		session.handleToolStarted(started());
		const client = session.handleToolCall({
			call_id: "c2",
			thread_id: "t1",
			tool_name: "boundless_shell",
			arguments: { command: "true" },
		} as ToolCallRequest);
		session.handleThreadStatus(false);
		await flush();
		expect(updates.filter((u) => u.status === "failed")).toHaveLength(0);
		release();
		await client;
	});

	it("recovers a result missed during a disconnect, on the same card", async () => {
		const { session, updates, history } = setup();
		session.handleToolStarted(started("c1"));
		session.handleToolStarted(started("c2", "sleep 9"));
		history.push(row("done while away"));
		await session.recoverShellCards();
		await flush();
		expect(cards(updates)).toHaveLength(2);
		const done = updates.filter((u) => u.status === "completed");
		expect(done).toHaveLength(1);
		expect(done[0]?.toolCallId).toBe(cards(updates)[0]?.toolCallId as string);
		expect(updates.filter((u) => u.status === "failed")).toHaveLength(0);
	});

	it("applies a late result to the card it already closed", async () => {
		const { session, updates } = setup();
		session.handleToolStarted(started());
		session.handleThreadStatus(false);
		await flush();
		session.handleToolResultMessage("c1", "late", 0);
		await flush();
		expect(cards(updates)).toHaveLength(1);
		expect(last(updates)).toMatchObject({
			status: "completed",
			toolCallId: cards(updates)[0]?.toolCallId,
		});
	});

	async function runHostShell(pointerFor: (dir: string) => string) {
		const dir = mkdtempSync(join(tmpdir(), "acp-offload-"));
		mkdirSync(join(tmpdir(), "bound-tool-results"), { recursive: true });
		try {
			const pointer = pointerFor(dir);
			const { session, updates, reads } = setup({
				toolHandlers: new Map([
					[
						"boundless_shell",
						async () => ({ content: [{ type: "text" as const, text: pointer }] }),
					],
				]),
			});
			const result = await session.handleToolCall({
				call_id: "c3",
				thread_id: "t1",
				tool_name: "boundless_shell",
				arguments: { command: "true" },
			} as ToolCallRequest);
			return { updates, reads, result };
		} finally {
			cleanupTmpDirSync(dir);
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const savedFiles: string[] = [];
	afterEach(() => {
		for (const path of savedFiles.splice(0)) rmSync(path, { force: true });
	});

	/** Save `body` where `boundless_shell` offloads it. */
	function saved(_dir: string, body: string): string {
		const path = join(tmpdir(), "bound-tool-results", `${randomUUID()}.txt`);
		writeFileSync(path, body);
		savedFiles.push(path);
		return buildOffloadMessage(path, body.length, "boundless_shell");
	}

	it("shows the full output of an offloaded boundless shell result too", async () => {
		const { updates, result } = await runHostShell((dir) =>
			saved(dir, "Exit code: 0\nstdout:\nwhole output\nstderr:\n"),
		);
		expect(last(updates)._meta?.terminal_output?.data).toBe("whole output");
		// The daemon still receives the pointer, not the body.
		expect(JSON.stringify(result.content)).toContain("Tool result offloaded");
	});

	it("does not read a host file outside the offload directory", async () => {
		const { updates, reads } = await runHostShell((dir) => {
			const path = join(dir, "private.txt");
			writeFileSync(path, "secret");
			return buildOffloadMessage(path, 6, "boundless_shell");
		});
		expect(JSON.stringify(updates)).not.toContain("secret");
		expect(reads).toEqual([]);
	});

	it("sends only the head and tail of a very large host output", async () => {
		const body = `Exit code: 3\nstdout:\nHEAD\n${"z".repeat(8 * 1024 * 1024)}\nTAIL\nstderr:\n`;
		const { updates } = await runHostShell((dir) => saved(dir, body));
		const sent = JSON.stringify(last(updates));
		expect(sent.length).toBeLessThan(5 * 1024 * 1024);
		expect(sent).toContain("HEAD");
		expect(sent).toContain("TAIL");
		expect(sent).toContain("bytes omitted");
		expect(last(updates)._meta?.terminal_exit?.exit_code).toBe(3);
	});

	it("keeps the exit code when the cut removes the stderr marker", async () => {
		const big = "z".repeat(2 * 1024 * 1024);
		const body = `Exit code: 3\nstdout:\n${big}\nstderr:\n${big}`;
		const { updates } = await runHostShell((dir) => saved(dir, body));
		expect(last(updates)._meta?.terminal_exit?.exit_code).toBe(3);
	});
});

const timedRow = (content: string, times: Partial<Message>) =>
	({ ...row(content), ...times }) as Message;
const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;

describe("ACP bms_bash card: result content", () => {
	for (const [label, output] of [
		["unknown item types", JSON.stringify([{ type: "a", v: 1 }])],
		["text-shaped items", JSON.stringify([{ type: "text", text: "x", id: 7 }])],
		["an image item with no source", JSON.stringify([{ type: "image", url: "u" }])],
		["a bare image item", JSON.stringify([{ type: "image" }])],
		["a document item with only a title", JSON.stringify([{ type: "document", title: "t" }])],
		[
			"an image item with another kind of source",
			JSON.stringify([{ type: "image", source: { type: "url", url: "u" } }]),
		],
	] as const) {
		it(`shows JSON output with ${label} as printed`, async () => {
			const { session, updates } = setup();
			session.handleToolStarted(started());
			session.handleToolResultMessage("c1", appendToolDuration(output, 100), 0);
			await flush();
			expect(last(updates).rawOutput).toEqual({ output, exitCode: 0 });
		});
	}

	it("still renders a command's image as content blocks", async () => {
		const { session, updates } = setup();
		session.handleToolStarted(started());
		const content = JSON.stringify([
			{ type: "text", text: "saw" },
			{ type: "image", source: { type: "file_ref", file_id: "f" } },
		]);
		session.handleToolResultMessage("c1", content, 0);
		await flush();
		expect(last(updates).content).toEqual([
			{ type: "content", content: { type: "text", text: "saw" } },
			{ type: "content", content: { type: "text", text: "[image content]" } },
		]);
	});
});

describe("ACP bms_bash card: per-thread saved files", () => {
	async function finish(path: string, callId = "c1") {
		const h = setup({ files: { [path]: "saved" } });
		h.session.handleToolStarted(started(callId));
		h.session.handleToolResultMessage(callId, buildOffloadMessage(path, 5, "bms_bash"), 0);
		await flush();
		return { ...h, raw: last(h.updates).rawOutput as unknown as { output: string } };
	}

	it("reads the file the daemon saved under this thread", async () => {
		const { raw } = await finish("/home/user/.tool-results/t1/c1.txt");
		expect(raw.output).toBe("saved");
	});

	it("refuses another thread's file", async () => {
		const { raw, reads } = await finish("/home/user/.tool-results/t2/c1.txt");
		expect(reads).toEqual([]);
		expect(raw.output).toStartWith("[Tool result offloaded");
	});

	it("refuses a call id that spells another thread's file as a flat path", async () => {
		const { reads } = await finish("/home/user/.tool-results/t2/c1.txt", "t2/c1");
		expect(reads).toEqual([]);
	});

	it("derives the daemon's file name for an unusual call id", async () => {
		const id = "../a b";
		const hash = createHash("sha256").update(id).digest("hex").slice(0, 32);
		const path = `/home/user/.tool-results/t1/___a_b-${hash}.txt`;
		expect(offloadToolResultPath("t1", id)).toBe(path);
		const { raw } = await finish(path, id);
		expect(raw.output).toBe("saved");
	});
});

describe("ACP bms_bash card: stale saved files", () => {
	const path = "/home/user/.tool-results/t1/c1.txt";
	const pointer = buildOffloadMessage(path, 5, "bms_bash");
	async function recover(fileDay: number, times: Partial<Message>) {
		const h = setup({ files: { [path]: "saved" }, fileTimes: { [path]: day(fileDay) } });
		h.session.handleToolStarted(started());
		h.history.push(timedRow(pointer, times));
		await h.session.recoverShellCards();
		await flush();
		return last(h.updates).rawOutput as unknown as { output: string };
	}

	it("rejects a file modified after the result row", async () => {
		const raw = await recover(2, { created_at: day(1), modified_at: day(1) });
		expect(raw.output).toContain("Offloaded output unavailable");
	});

	it("does not let a later edit of a foreground row hide the overwrite", async () => {
		const raw = await recover(2, { created_at: day(1), modified_at: day(3) });
		expect(raw.output).toContain("Offloaded output unavailable");
	});

	it("measures a background result from its delivery", async () => {
		const metadata = JSON.stringify({ background_delivered: true });
		const raw = await recover(2, { created_at: day(1), modified_at: day(3), metadata });
		expect(raw.output).toBe("saved");
	});
});

describe("ACP bms_bash card: flat saved-file path", () => {
	const path = "/home/user/.tool-results/c1.txt";
	/** The call starts after a row from day 2; its result row is from day 4. */
	async function finish(fileTime: string | undefined, lastRow: string | undefined = day(2)) {
		const h = setup({
			files: { [path]: "saved" },
			...(fileTime ? { fileTimes: { [path]: fileTime } } : {}),
		});
		h.session.noteMessage(lastRow);
		h.session.handleToolStarted(started());
		const result = timedRow(buildOffloadMessage(path, 5, "bms_bash"), { created_at: day(4) });
		h.session.handleToolResultMessage("c1", result.content, 0, result);
		await flush();
		return (last(h.updates).rawOutput as unknown as { output: string }).output;
	}

	it("reads a file written during the call", async () => {
		expect(await finish(day(3))).toBe("saved");
	});

	it("refuses a file from before the call, which another thread may have saved", async () => {
		expect(await finish(day(1))).toContain("Offloaded output unavailable");
	});

	it("refuses the file when either time is unknown", async () => {
		expect(await finish(undefined)).toContain("Offloaded output unavailable");
		expect(await finish(day(3), "")).toContain("Offloaded output unavailable");
	});
});

describe("ACP bms_bash card: preview for a stalled editor", () => {
	const CHUNK = 4_000;
	const CHUNKS = 24_000;
	/** The most preview text held per card, besides the chunk being written. */
	const HELD = 64 * 1024;
	const previews = (updates: Update[]) =>
		updates.filter((u) => u._meta?.terminal_output && u.status === undefined);
	const size = (updates: Update[]) =>
		previews(updates).reduce((n, u) => n + (u._meta?.terminal_output?.data?.length ?? 0), 0);

	function flood(write: () => Promise<void>) {
		const h = setup({ write });
		h.session.handleToolStarted(started());
		for (let i = 0; i < CHUNKS; i++) {
			const chunk = `${i}:`.padEnd(CHUNK - 1, "x");
			h.session.handleToolOutput({
				thread_id: "t1",
				call_id: "c1",
				stream: "stdout",
				chunk: `${chunk}\n`,
			});
		}
		return h;
	}

	it("hands a writer that never drains one preview, then the whole result", async () => {
		const { session, updates } = flood(() => new Promise<void>(() => {}));
		await flush();
		expect(previews(updates)).toHaveLength(1);
		expect(size(updates)).toBe(CHUNK);
		const full = "r".repeat(40_000);
		session.handleToolResultMessage("c1", full, 0);
		await flush();
		expect(previews(updates)).toHaveLength(1);
		expect(last(updates)).toMatchObject({ status: "completed", rawOutput: { output: full } });
	});

	it("sends a late-draining writer the newest output once, within the bound", async () => {
		let drain = () => {};
		const gate = new Promise<void>((resolve) => {
			drain = resolve;
		});
		const { session, updates } = flood(() => gate);
		drain();
		await flush();
		expect(previews(updates)).toHaveLength(2);
		const merged = previews(updates)[1]?._meta?.terminal_output?.data ?? "";
		expect(merged.length).toBeLessThanOrEqual(HELD);
		expect(merged).toContain(`\n${CHUNKS - 1}:`);
		session.handleToolResultMessage("c1", "whole result", 0);
		await flush();
		expect(last(updates)).toMatchObject({
			status: "completed",
			rawOutput: { output: "whole result" },
		});
	});

	for (const end of ["the result", "the end of the turn"] as const) {
		it(`sends no held preview after ${end}`, async () => {
			let drain = () => {};
			const gate = new Promise<void>((resolve) => {
				drain = resolve;
			});
			const { session, updates } = flood(() => gate);
			if (end === "the result") session.handleToolResultMessage("c1", "whole result", 0);
			else session.handleThreadStatus(false);
			drain();
			await flush();
			expect(previews(updates)).toHaveLength(1);
			expect(last(updates).status).toBe(end === "the result" ? "completed" : "failed");
		});
	}

	it("does not cut a surrogate pair in half", async () => {
		let drain = () => {};
		const gate = new Promise<void>((resolve) => {
			drain = resolve;
		});
		const { session, updates } = setup({ write: () => gate });
		session.handleToolStarted(started());
		for (const chunk of ["first", `${"😀".repeat(HELD)}x`]) {
			session.handleToolOutput({ thread_id: "t1", call_id: "c1", stream: "stdout", chunk });
		}
		drain();
		await flush();
		const merged = previews(updates)[1]?._meta?.terminal_output?.data ?? "";
		expect(merged.isWellFormed()).toBe(true);
		expect(merged).toEndWith("😀x");
	});
});

describe("ACP bms_bash card: background calls", () => {
	const placeholder = () =>
		timedRow("[Background: bms_bash running]", {
			id: "r1",
			created_at: day(1),
			metadata: JSON.stringify({ background: true }),
		});
	const delivered = () =>
		timedRow("all done", {
			id: "r1",
			created_at: day(1),
			modified_at: day(2),
			metadata: JSON.stringify({ background_delivered: true }),
		});
	async function launch(opts?: Parameters<typeof setup>[0]) {
		const h = setup(opts);
		// The daemon sends no `tool:started` for a background call; the card opens from the stream.
		await h.session.handleStreamChunk({ type: "tool_use_start", id: "c1", name: "bms_bash" });
		await h.session.handleStreamChunk({
			type: "tool_use_args",
			id: "c1",
			partial_json: '{"command":"seq 3","background":true}',
		});
		await h.session.handleStreamChunk({ type: "tool_use_end", id: "c1" });
		h.session.handleToolResultMessage("c1", placeholder().content, 0, placeholder());
		h.session.handleThreadStatus(false);
		return h;
	}

	it("stays running after the turn and ends with the delivered result", async () => {
		const { session, updates, history } = await launch();
		await flush();
		expect(updates.filter((u) => u.status === "completed" || u.status === "failed")).toEqual([]);
		history.push(delivered());
		await session.handleBackgroundCount();
		await flush();
		expect(last(updates)).toMatchObject({
			status: "completed",
			toolCallId: cards(updates)[0]?.toolCallId,
			rawOutput: { output: "all done" },
		});
	});

	it("gives a reused id its own card while the old one is still running", async () => {
		const { session, updates } = await launch();
		session.handleToolStarted(started("c1", "next"));
		await flush();
		expect(cards(updates).map((c) => c.title)).toEqual(["seq 3", "next"]);
	});

	const ended = (updates: Update[]) =>
		updates.filter((u) => u.status === "completed" || u.status === "failed");
	const newer = (count: number) =>
		Array.from({ length: count }, () => ({ role: "user", content: "later" }) as Message);

	it("stays running while its row is still the placeholder", async () => {
		const { session, updates, history } = await launch();
		history.push(placeholder());
		await session.handleBackgroundCount();
		await flush();
		expect(ended(updates)).toEqual([]);
	});

	for (const count of [199, 200, 9_999]) {
		it(`ends when ${count} newer rows follow the delivered result`, async () => {
			const { session, updates, history } = await launch();
			history.push(delivered(), ...newer(count));
			await session.handleBackgroundCount();
			await flush();
			expect(ended(updates)).toHaveLength(1);
			expect(last(updates)).toMatchObject({
				status: "completed",
				rawOutput: { output: "all done" },
			});
		});
	}

	it("stays running when an old row is still the placeholder", async () => {
		const { session, updates, history } = await launch();
		history.push(placeholder(), ...newer(200));
		await session.handleBackgroundCount();
		await flush();
		expect(ended(updates)).toEqual([]);
	});

	for (const [label, rows] of [
		["no longer exists", 3],
		["no longer exists in a long thread", 300],
		["is past the 10,000-row limit", 10_000],
	] as const) {
		it(`fails once when its row ${label}`, async () => {
			const { session, updates, history } = await launch();
			if (rows === 10_000) history.push(delivered());
			history.push(...newer(rows));
			await session.handleBackgroundCount();
			await session.handleBackgroundCount();
			await flush();
			expect(ended(updates)).toHaveLength(1);
			expect(last(updates).status).toBe("failed");
			expect(last(updates)._meta?.terminal_output?.data).toContain("could not be found");
		});
	}

	it("does not fail a card opened while the history was being read", async () => {
		let open = () => {};
		const { session, updates, history } = await launch({ onList: () => open() });
		history.push(placeholder());
		open = () => {
			session.handleToolStarted(started("c2", "second"));
			session.handleToolResultMessage("c2", "[Background]", 0, { ...placeholder(), id: "r2" });
		};
		await session.handleBackgroundCount();
		await flush();
		expect(cards(updates)).toHaveLength(2);
		expect(ended(updates)).toEqual([]);
	});

	it("tells the editor a card ended before its placeholder is still running", async () => {
		const { session, updates } = setup();
		await session.handleStreamChunk({ type: "tool_use_start", id: "c1", name: "bms_bash" });
		await session.handleStreamChunk({ type: "tool_use_end", id: "c1" });
		session.handleThreadStatus(false);
		session.handleToolResultMessage("c1", placeholder().content, 0, placeholder());
		await flush();
		expect(last(updates)).toMatchObject({
			toolCallId: cards(updates)[0]?.toolCallId,
			status: "in_progress",
		});
	});

	it("retries when a newer history read failed while an older one succeeded", async () => {
		let next: (() => Promise<void>) | undefined;
		const { session, updates, history } = await launch({ onList: () => next?.() });
		history.push(placeholder());
		let release = () => {};
		next = () =>
			new Promise<void>((resolve) => {
				release = resolve;
			});
		const older = session.handleBackgroundCount();
		next = async () => {
			throw new Error("daemon busy");
		};
		await session.handleBackgroundCount();
		release();
		await older;
		next = undefined;
		history.splice(0, history.length, delivered());
		session.handleThreadStatus(true);
		await flush();
		expect(last(updates)).toMatchObject({ status: "completed" });
	});

	it("retries a failed history read when the thread's status next changes", async () => {
		let failing = true;
		const { session, updates, history } = await launch({
			onList: () => {
				if (failing) throw new Error("daemon busy");
			},
		});
		history.push(delivered());
		await session.handleBackgroundCount();
		expect(ended(updates)).toEqual([]);
		failing = false;
		session.handleThreadStatus(true);
		await flush();
		expect(last(updates)).toMatchObject({
			status: "completed",
			rawOutput: { output: "all done" },
		});
	});
});

describe("ACP bms_bash card: recovery and reused ids", () => {
	it("ignores a row from before the call when recovering", async () => {
		const { session, updates, history } = setup();
		session.noteMessage(day(2));
		session.handleToolStarted(started());
		history.push(timedRow("an earlier call's", { created_at: day(1) }));
		await session.recoverShellCards();
		await flush();
		expect(updates.filter((u) => u.status === "completed")).toHaveLength(0);
	});

	for (const via of ["a client tool", "a non-shell tool:started"] as const) {
		it(`forgets an ended card when ${via} reuses its id`, async () => {
			const { session, updates } = setup();
			session.handleToolStarted(started("call_1"));
			session.handleThreadStatus(false);
			const old = cards(updates)[0]?.toolCallId;
			if (via === "a client tool") {
				await session.handleToolCall({
					call_id: "call_1",
					thread_id: "t1",
					tool_name: "boundless_read",
					arguments: {},
				} as ToolCallRequest);
			} else {
				session.handleToolStarted({ ...started("call_1"), tool: "memory" });
			}
			session.handleToolResultMessage("call_1", "the new call's", 0);
			await flush();
			const onOld = updates.filter((u) => u.toolCallId === old && u.status === "completed");
			expect(onOld).toHaveLength(0);
		});
	}
});

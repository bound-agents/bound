import { describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import {
	type TerminalBackend,
	type TerminalEnd,
	TerminalSessionManager,
} from "../terminal-sessions";
import { createWebSocketHandler } from "../websocket";

type Sent = Record<string, unknown>;

function mockSocket() {
	const messages: Sent[] = [];
	const ws = {
		readyState: 1,
		send(data: string) {
			messages.push(JSON.parse(data));
		},
	} as unknown as WebSocket;
	return { ws, messages, of: (type: string) => messages.filter((m) => m.type === type) };
}

function fakeBackend() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let endIt!: (e: TerminalEnd) => void;
	const writes: string[] = [];
	const resizes: Array<[number, number]> = [];
	const backend: TerminalBackend = {
		output: new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		}),
		write: async (d) => {
			writes.push(d);
		},
		resize: (c, r) => {
			resizes.push([c, r]);
		},
		close: async () => {
			try {
				controller.close();
			} catch {}
			endIt({ kind: "closed", exitCode: null });
		},
		ended: new Promise<TerminalEnd>((r) => {
			endIt = r;
		}),
	};
	return {
		backend,
		writes,
		resizes,
		emit: (s: string) => controller.enqueue(new TextEncoder().encode(s)),
		exit: (code: number) => {
			controller.close();
			endIt({ kind: "exit", exitCode: code });
		},
	};
}

function setup() {
	const backends: Array<ReturnType<typeof fakeBackend>> = [];
	let n = 0;
	const notices: Array<(message: string) => void> = [];
	const terminalSessions = new TerminalSessionManager({
		spawn: async (_size, reportNotice) => {
			const b = fakeBackend();
			backends.push(b);
			notices.push(reportNotice);
			return b.backend;
		},
		newId: () => `term-${++n}`,
	});
	const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter(), terminalSessions });
	const send = (ws: WebSocket, msg: Sent) => handler.message(ws as never, JSON.stringify(msg));
	return { handler, backends, terminalSessions, send, notices };
}

const tick = () => Bun.sleep(10);

describe("WebSocket terminal frames (#613)", () => {
	it("creates, attaches, streams input/output, resizes, and closes a session", async () => {
		const { handler, backends, send } = setup();
		const a = mockSocket();
		handler.open(a.ws as never);

		send(a.ws, { type: "terminal:create", cols: 100, rows: 30, request_id: "r1" });
		await tick();
		const created = a.of("terminal:created")[0] as { session: { id: string }; request_id: string };
		expect(created.request_id).toBe("r1");
		expect(created.session.id).toBe("term-1");
		expect(a.of("terminal:sessions").at(-1)).toMatchObject({ sessions: [{ id: "term-1" }] });

		backends[0]!.emit("$ ");
		await tick();
		send(a.ws, { type: "terminal:attach", session_id: "term-1", cols: 120, rows: 40 });
		expect(a.of("terminal:attached")[0]).toMatchObject({ replay: "$ ", session: { cols: 120 } });
		expect(backends[0]!.resizes).toEqual([[120, 40]]);

		backends[0]!.emit("hi");
		await tick();
		expect(a.of("terminal:output")).toEqual([
			{ type: "terminal:output", session_id: "term-1", data: "hi" },
		]);

		send(a.ws, { type: "terminal:input", session_id: "term-1", data: "ls\r" });
		send(a.ws, { type: "terminal:resize", session_id: "term-1", cols: 90, rows: 20 });
		await tick();
		expect(backends[0]!.writes).toEqual(["ls\r"]);
		expect(backends[0]!.resizes.at(-1)).toEqual([90, 20]);

		send(a.ws, { type: "terminal:list" });
		expect(a.of("terminal:sessions").at(-1)).toMatchObject({
			sessions: [{ id: "term-1", cols: 90 }],
		});

		send(a.ws, { type: "terminal:close", session_id: "term-1" });
		await tick();
		expect(a.of("terminal:closed")).toEqual([{ type: "terminal:closed", session_id: "term-1" }]);
		expect(a.of("terminal:sessions").at(-1)).toMatchObject({ sessions: [] });
	});

	it("sends notices outside the PTY byte stream and does not replay delivered notices", async () => {
		const { handler, send, notices, backends } = setup();
		const a = mockSocket();
		handler.open(a.ws as never);
		send(a.ws, { type: "terminal:create", cols: 80, rows: 24 });
		await tick();
		const [reportNotice] = notices;
		const [backend] = backends;
		if (!reportNotice || !backend) throw new Error("expected a spawned terminal");
		reportNotice("Overwrote a concurrent edit while detached");
		send(a.ws, { type: "terminal:attach", session_id: "term-1" });
		backend.emit("\x1b[?1049h");
		reportNotice("Overwrote another concurrent edit");
		await tick();
		expect(a.of("terminal:output")).toEqual([
			{ type: "terminal:output", session_id: "term-1", data: "\x1b[?1049h" },
		]);
		expect(a.of("terminal:notice")).toEqual([
			{
				type: "terminal:notice",
				session_id: "term-1",
				message: "Overwrote a concurrent edit while detached",
			},
			{
				type: "terminal:notice",
				session_id: "term-1",
				message: "Overwrote another concurrent edit",
			},
		]);
		send(a.ws, { type: "terminal:attach", session_id: "term-1" });
		expect(a.of("terminal:attached").at(-1)).toMatchObject({ replay: "\x1b[?1049h" });
		expect(a.of("terminal:notice")).toHaveLength(2);
		const close = backend.backend.close;
		backend.backend.close = async () => {
			reportNotice("Overwrote a concurrent edit during the final flush");
			await close();
		};
		send(a.ws, { type: "terminal:close", session_id: "term-1" });
		await tick();
		expect(a.of("terminal:notice").at(-1)).toMatchObject({
			message: "Overwrote a concurrent edit during the final flush",
		});
		handler.cleanup();
	});

	it("keeps sessions across socket close and replays on reattach from a new socket", async () => {
		const { handler, backends, send, terminalSessions } = setup();
		const a = mockSocket();
		handler.open(a.ws as never);
		send(a.ws, { type: "terminal:create", cols: 80, rows: 24 });
		await tick();
		send(a.ws, { type: "terminal:attach", session_id: "term-1" });
		handler.close(a.ws as never);
		backends[0]!.emit("while away");
		await tick();
		expect(a.of("terminal:output")).toEqual([]);
		expect(terminalSessions.list()).toHaveLength(1);

		const b = mockSocket();
		handler.open(b.ws as never);
		send(b.ws, { type: "terminal:attach", session_id: "term-1" });
		expect(b.of("terminal:attached")[0]).toMatchObject({ replay: "while away" });

		backends[0]!.exit(7);
		await tick();
		expect(b.of("terminal:exit")[0]).toMatchObject({
			session_id: "term-1",
			session: { status: "exited", exit_code: 7 },
		});
		send(b.ws, { type: "terminal:input", session_id: "term-1", data: "x" });
		expect(b.of("terminal:error").at(-1)).toMatchObject({ code: "not_running" });
	});

	it("detach stops streaming; unknown sessions and invalid frames error", async () => {
		const { handler, backends, send } = setup();
		const a = mockSocket();
		handler.open(a.ws as never);
		send(a.ws, { type: "terminal:create", cols: 80, rows: 24 });
		await tick();
		send(a.ws, { type: "terminal:attach", session_id: "term-1" });
		send(a.ws, { type: "terminal:detach", session_id: "term-1" });
		backends[0]!.emit("quiet");
		await tick();
		expect(a.of("terminal:output")).toEqual([]);

		send(a.ws, { type: "terminal:attach", session_id: "missing" });
		expect(a.of("terminal:error").at(-1)).toMatchObject({
			code: "not_found",
			session_id: "missing",
		});
		send(a.ws, { type: "terminal:resize", session_id: "missing", cols: 80, rows: 24 });
		expect(a.of("terminal:error").at(-1)).toMatchObject({ code: "not_found" });
		send(a.ws, { type: "terminal:create", cols: 0, rows: 24 });
		expect(a.of("error").at(-1)).toMatchObject({ code: "invalid_message" });
	});

	it("answers unavailable when the host has no terminal manager", () => {
		const handler = createWebSocketHandler({ eventBus: new TypedEventEmitter() });
		const a = mockSocket();
		handler.open(a.ws as never);
		handler.message(
			a.ws as never,
			JSON.stringify({ type: "terminal:create", cols: 80, rows: 24, request_id: "q" }),
		);
		expect(a.of("terminal:error")).toEqual([
			{
				type: "terminal:error",
				code: "unavailable",
				message: "terminal sessions are not available on this host",
				request_id: "q",
			},
		]);
	});

	it("broadcasts session-list changes to every connection", async () => {
		const { handler, send } = setup();
		const a = mockSocket();
		const b = mockSocket();
		handler.open(a.ws as never);
		handler.open(b.ws as never);
		send(a.ws, { type: "terminal:create", cols: 80, rows: 24 });
		await tick();
		expect(b.of("terminal:sessions").at(-1)).toMatchObject({ sessions: [{ id: "term-1" }] });
		handler.cleanup();
	});
});

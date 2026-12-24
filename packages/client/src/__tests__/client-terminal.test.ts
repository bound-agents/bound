import { describe, expect, test } from "bun:test";
import { BoundClient } from "../client";

function withFakeSocket(client: BoundClient) {
	const sent: Array<Record<string, unknown>> = [];
	(client as unknown as { ws: unknown }).ws = {
		readyState: WebSocket.OPEN,
		send: (data: string) => sent.push(JSON.parse(data)),
		close: () => {},
	};
	return sent;
}

describe("BoundClient terminal frames (#613)", () => {
	test("sends create, list, attach, input, resize, detach, and close frames", () => {
		const client = new BoundClient("http://localhost:3001");
		const sent = withFakeSocket(client);
		client.createTerminal({ cols: 80, rows: 24, title: "build", requestId: "r1" });
		client.listTerminals();
		client.attachTerminal("t1", { cols: 100, rows: 30 });
		client.sendTerminalInput("t1", "ls\r");
		client.sendTerminalInput("t1", "");
		client.resizeTerminal("t1", 120, 40);
		client.detachTerminal("t1");
		client.closeTerminal("t2");
		expect(sent).toEqual([
			{ type: "terminal:create", cols: 80, rows: 24, title: "build", request_id: "r1" },
			{ type: "terminal:list" },
			{ type: "terminal:attach", session_id: "t1", cols: 100, rows: 30 },
			{ type: "terminal:input", session_id: "t1", data: "ls\r" },
			{ type: "terminal:resize", session_id: "t1", cols: 120, rows: 40 },
			{ type: "terminal:detach", session_id: "t1" },
			{ type: "terminal:close", session_id: "t2" },
		]);
	});

	test("reattaches live terminal sessions with their latest size after reconnect", () => {
		const client = new BoundClient("http://localhost:3001");
		withFakeSocket(client);
		client.attachTerminal("a", { cols: 80, rows: 24 });
		client.attachTerminal("b");
		client.resizeTerminal("a", 132, 50);
		client.attachTerminal("c");
		client.closeTerminal("c");
		const sent = withFakeSocket(client);
		(client as unknown as { resendSubscriptions(): void }).resendSubscriptions();
		expect(sent).toEqual([
			{ type: "terminal:attach", session_id: "a", cols: 132, rows: 50 },
			{ type: "terminal:attach", session_id: "b" },
		]);
	});

	test("emits terminal events from daemon frames", () => {
		const client = new BoundClient("http://localhost:3001");
		const output: string[] = [];
		const notices: string[] = [];
		const sessions: number[] = [];
		const errors: string[] = [];
		client.on("terminal:output", (e) => output.push(`${e.session_id}:${e.data}`));
		client.on("terminal:notice", (e) => notices.push(`${e.session_id}:${e.message}`));
		client.on("terminal:sessions", (e) => sessions.push(e.sessions.length));
		client.on("terminal:error", (e) => errors.push(e.code));
		client.handleWsMessage(
			JSON.stringify({ type: "terminal:output", session_id: "t1", data: "hi" }),
		);
		client.handleWsMessage(
			JSON.stringify({
				type: "terminal:notice",
				session_id: "t1",
				message: "Concurrent edit replaced",
			}),
		);
		client.handleWsMessage(
			JSON.stringify({
				type: "terminal:sessions",
				sessions: [
					{
						id: "t1",
						title: "shell 1",
						cols: 80,
						rows: 24,
						created_at: "x",
						status: "running",
						exit_code: null,
					},
				],
			}),
		);
		client.handleWsMessage(
			JSON.stringify({ type: "terminal:error", code: "unavailable", message: "m" }),
		);
		expect(output).toEqual(["t1:hi"]);
		expect(notices).toEqual(["t1:Concurrent edit replaced"]);
		expect(sessions).toEqual([1]);
		expect(errors).toEqual(["unavailable"]);
	});
});

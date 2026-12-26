/** Event routing and history replay for `bms_bash` cards over the ACP wire (#655). */

import { describe, expect, it } from "bun:test";
import type { Message } from "@bound/shared";
import { buildOffloadMessage } from "@bound/shared";
import { makeAcpHarness, mockBoundClient } from "./harness";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

async function start() {
	const mock = mockBoundClient();
	const harness = makeAcpHarness(mock);
	await harness.agentProxy.initialize({ protocolVersion: 1 });
	const { sessionId } = await harness.agentProxy.newSession({ cwd: "/work", mcpServers: [] });
	return { mock, ...harness, sessionId };
}

const updatesOf = (recording: { notifications: Array<{ update: unknown }> }) =>
	recording.notifications.map((n) => n.update as Record<string, unknown>);

describe("ACP server bms_bash routing", () => {
	it("routes start, output and reconnect recovery, and drops other threads", async () => {
		const { mock, recording, sessionId } = await start();
		const event = {
			thread_id: sessionId,
			call_id: "c1",
			tool: "bms_bash",
			args: { command: "ls" },
		};
		mock.emitToolStarted({ ...event, thread_id: "aux-thread", call_id: "aux-call" });
		mock.emitToolStarted(event);
		mock.emitToolOutput({ thread_id: sessionId, call_id: "c1", stream: "stdout", chunk: "a\n" });
		mock.emitToolOutput({
			thread_id: "aux-thread",
			call_id: "c1",
			stream: "stdout",
			chunk: "leak",
		});
		mock.setMessages([
			{ role: "tool_result", tool_name: "c1", content: "a\nb", exit_code: 0 } as Message,
		]);
		mock.emitConnectionState("connected");
		await settle();
		const updates = updatesOf(recording);
		expect(updates.filter((u) => u.sessionUpdate === "tool_call")).toHaveLength(1);
		expect(JSON.stringify(updates)).not.toContain("leak");
		expect(updates.at(-1)).toMatchObject({ status: "completed", rawOutput: { output: "a\nb" } });
	});

	it("replays an offloaded bms_bash result in full", async () => {
		const { mock, recording, agentProxy } = await start();
		const path = "/home/user/.tool-results/old-thread/c1.txt";
		mock.setFiles({ [path]: "every replayed line" });
		mock.setMessages([
			{
				id: "m1",
				role: "tool_call",
				content: JSON.stringify([
					{ type: "tool_use", id: "c1", name: "bms_bash", input: { command: "ls -R" } },
				]),
			} as Message,
			{
				id: "m2",
				role: "tool_result",
				tool_name: "c1",
				content: buildOffloadMessage(path, "every replayed line".length, "bms_bash"),
			} as Message,
		]);
		await agentProxy.loadSession({ sessionId: "old-thread", cwd: "/work", mcpServers: [] });
		await settle();
		const updates = updatesOf(recording);
		expect(updates.find((u) => u.sessionUpdate === "tool_call")).toMatchObject({
			title: "ls -R",
			kind: "execute",
		});
		expect(updates.find((u) => u.sessionUpdate === "tool_call_update")?.content).toEqual([
			{ type: "content", content: { type: "text", text: "every replayed line" } },
		]);
	});
});

describe("ACP server bms_bash background routing", () => {
	it("finishes a background card when the thread's background count changes", async () => {
		const { mock, recording, sessionId } = await start();
		const row = {
			id: "r1",
			thread_id: sessionId,
			role: "tool_result",
			tool_name: "c1",
			exit_code: 0,
		} as const;
		mock.emitToolStarted({
			thread_id: sessionId,
			call_id: "c1",
			tool: "bms_bash",
			args: { command: "ls" },
		});
		mock.emitMessageCreated({
			...row,
			content: "[Background]",
			metadata: JSON.stringify({ background: true }),
		});
		mock.setMessages([
			{
				...row,
				content: "done",
				metadata: JSON.stringify({ background_delivered: true }),
			} as Message,
		]);
		mock.emitBackgroundCount(sessionId);
		await settle();
		expect(updatesOf(recording).at(-1)).toMatchObject({
			status: "completed",
			rawOutput: { output: "done" },
		});
	});
});

describe("ACP history replay of bms_bash results", () => {
	const path = (id: string) => `/home/user/.tool-results/old/${id}.txt`;
	const call = (id: string) =>
		({
			id: `m-${id}`,
			role: "tool_call",
			content: JSON.stringify([
				{ type: "tool_use", id, name: "bms_bash", input: { command: "ls" } },
			]),
		}) as Message;
	const result = (id: string, content: string) =>
		({
			id: `r-${id}`,
			role: "tool_result",
			tool_name: id,
			content,
			created_at: "2026-01-01T00:00:00.000Z",
		}) as Message;
	const textContent = (text: string) => [{ type: "content", content: { type: "text", text } }];
	const results = (recording: { notifications: Array<{ update: unknown }> }) =>
		updatesOf(recording).filter((u) => u.sessionUpdate === "tool_call_update");

	async function load(
		messages: Message[],
		files: Record<string, string>,
		overrides?: Parameters<typeof makeAcpHarness>[1],
		wrap?: (mock: ReturnType<typeof mockBoundClient>) => void,
	) {
		const mock = mockBoundClient();
		mock.setFiles(files);
		mock.setMessages(messages);
		wrap?.(mock);
		const harness = makeAcpHarness(mock, overrides);
		await harness.agentProxy.initialize({ protocolVersion: 1 });
		await harness.agentProxy.loadSession({ sessionId: "old", cwd: "/work", mcpServers: [] });
		await settle();
		return harness;
	}

	it("reads only the loaded thread's own saved files", async () => {
		const own = "/home/user/.tool-results/old/c1.txt";
		const foreign = "/home/user/.tool-results/other/c2.txt";
		const { recording } = await load(
			[
				call("c1"),
				result("c1", buildOffloadMessage(own, 3, "bms_bash")),
				call("c2"),
				result("c2", buildOffloadMessage(foreign, 6, "bms_bash")),
			],
			{ [own]: "own", [foreign]: "secret" },
		);
		expect(results(recording)[0]?.content).toEqual(textContent("own"));
		expect(JSON.stringify(results(recording)[1])).not.toContain("secret");
	});

	it("replays JSON output as text, stored inline or offloaded", async () => {
		const json = JSON.stringify([{ type: "a", v: 1 }]);
		const { recording } = await load(
			[
				call("c1"),
				result("c1", json),
				call("c2"),
				result("c2", buildOffloadMessage(path("c2"), json.length, "bms_bash")),
			],
			{ [path("c2")]: json },
		);
		expect(results(recording).map((u) => u.content)).toEqual([
			textContent(json),
			textContent(json),
		]);
	});

	it("rejects a saved file modified after the replayed row", async () => {
		const { recording } = await load(
			[call("c1"), result("c1", buildOffloadMessage(path("c1"), 5, "bms_bash"))],
			{},
			undefined,
			(mock) => {
				mock.client.getFile = async () =>
					({ content: "saved", modified_at: "2026-01-02T00:00:00.000Z" }) as never;
			},
		);
		expect(JSON.stringify(results(recording))).toContain("Offloaded output unavailable");
	});

	// The flat path is shared by every thread, so its file must date from this call.
	for (const [label, before, fileDay, shown] of [
		["shows a flat file written during the call", "assistant", 3, true],
		["refuses a flat file from before the call", "assistant", 1, false],
		["does not count a message queued during the call as its start", "user", 3, true],
		["refuses a flat file when no earlier row dates the call", null, 3, false],
	] as const) {
		it(label, async () => {
			const at = (n: number) => `2026-01-0${n}T00:00:00.000Z`;
			const flat = "/home/user/.tool-results/c1.txt";
			const text = (role: string, n: number) =>
				({ id: `x-${n}`, role, content: "text", created_at: at(n) }) as Message;
			const earlier =
				before === null
					? []
					: before === "user"
						? [text("assistant", 2), text("user", 4)]
						: [text("assistant", 2)];
			const { recording } = await load(
				[
					...earlier,
					{ ...call("c1"), created_at: at(5) },
					{ ...result("c1", buildOffloadMessage(flat, 5, "bms_bash")), created_at: at(5) },
				],
				{},
				undefined,
				(mock) => {
					mock.client.getFile = async () =>
						({ content: "saved", modified_at: at(fileDay) }) as never;
				},
			);
			if (shown) expect(results(recording)[0]?.content).toEqual(textContent("saved"));
			else expect(JSON.stringify(results(recording))).toContain("Offloaded output unavailable");
		});
	}

	it("stops reading once a load has spent its wait on stalled reads", async () => {
		let clock = 0;
		const reads: string[] = [];
		const ids = ["c1", "c2", "c3"];
		const { recording } = await load(
			ids.flatMap((id) => [call(id), result(id, buildOffloadMessage(path(id), 5, "bms_bash"))]),
			{},
			{ now: () => clock },
			(mock) => {
				mock.client.getFile = async (file: string) => {
					reads.push(file);
					clock += 20_000;
					throw new Error("stalled");
				};
			},
		);
		expect(reads).toEqual([path("c1"), path("c2")]);
		const replayed = results(recording);
		expect(replayed).toHaveLength(3);
		expect(JSON.stringify(replayed[2])).toContain("Offloaded output unavailable");
	});
});

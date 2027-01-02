/**
 * The external turn's harness over ACP in the thread's namespace
 * (2026-12-29-antigravity-external-turns.md R-ET111, R-ET116 to R-ET118,
 * R-ET147, R-ET160, R-ET161, R-ET164).
 *
 * The fake harness speaks newline-delimited JSON-RPC on crossed pipes, so the
 * real `AgyAcpClient` runs against it.
 */
import { describe, expect, test } from "bun:test";
import { AGY_BINARY_PATH, type ToolDefinition } from "@bound/llm";
import type { UnkernelExecResult, UnkernelSubprocess, UnkernelSubprocessEnd } from "@bound/sandbox";
import type { AgyStartHarness } from "../../agy-guest/guest";
import {
	AGY_PERSISTENT_LAYER_ROOT,
	type AgyLayerPaths,
	agyLayerPaths,
} from "../../agy-guest/namespace";
import { AGY_CONFIG_DIR, AGY_SETTINGS_PATH, buildAgyHarnessConfig } from "../config";
import {
	type AgyTurnHarnessGuest,
	createAgyTurnHarness,
	startAgyTurnHarness,
} from "../harness-adapter";
import type { AgyTurnEvent } from "../runner";
import { FakeTimers, flush } from "./fake-timers";

const RUN = "thread-1";
const CWD = `/run/bound/external/${RUN}`;
const OPTIONS = [
	{ optionId: "allow", name: "Allow", kind: "allow_once" },
	{ optionId: "deny", name: "Deny", kind: "reject_once" },
];

type Json = Record<string, unknown>;
type Handler = (params: Json) => unknown;

/** A fake `agy acp`: answers the client's requests and sends its own. */
class FakeAgy {
	private readonly toAgent = new TransformStream<Uint8Array, Uint8Array>();
	private readonly toClient = new TransformStream<Uint8Array, Uint8Array>();
	private readonly out = this.toClient.writable.getWriter();
	private readonly waiting = new Map<number, (result: unknown) => void>();
	private nextId = 1;
	private closed = false;
	readonly received: Array<{ method: string; params: Json }> = [];
	readonly config: Record<string, string> = { model: "m0", thought_level: "low" };
	readonly handlers: Record<string, Handler> = {
		initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
		"session/new": () => ({ sessionId: "s-new" }),
		"session/resume": () => ({}),
		"session/set_config_option": (p) => {
			this.config[String(p.configId)] = String(p.value);
			return this.configOptions();
		},
		"session/prompt": () => ({ stopReason: "end_turn" }),
	};

	constructor() {
		void this.read();
	}

	get stdin(): WritableStream<Uint8Array> {
		return this.toAgent.writable;
	}

	get stdout(): ReadableStream<Uint8Array> {
		return this.toClient.readable;
	}

	methods(): string[] {
		return this.received.map((r) => r.method);
	}

	configOptions() {
		return {
			configOptions: Object.entries(this.config).map(([id, value]) => ({
				id,
				name: id,
				type: "select",
				currentValue: value,
				options: [{ value, name: value }],
			})),
		};
	}

	notify(method: string, params: Json): Promise<void> {
		return this.send({ jsonrpc: "2.0", method, params });
	}

	request(method: string, params: Json): Promise<unknown> {
		const id = this.nextId++;
		const answer = new Promise((resolve) => this.waiting.set(id, resolve));
		void this.send({ jsonrpc: "2.0", id, method, params });
		return answer;
	}

	end(): void {
		if (this.closed) return;
		this.closed = true;
		void this.out.close().catch(() => {});
	}

	private send(message: Json): Promise<void> {
		if (this.closed) return Promise.resolve();
		return this.out.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`)).catch(() => {});
	}

	private async read(): Promise<void> {
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const chunk of this.toAgent.readable) {
				buffer += decoder.decode(chunk, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline !== -1) {
					const line = buffer.slice(0, newline).trim();
					buffer = buffer.slice(newline + 1);
					if (line) void this.dispatch(JSON.parse(line) as Json);
					newline = buffer.indexOf("\n");
				}
			}
		} catch {
			// The client side closed.
		}
	}

	private async dispatch(message: Json): Promise<void> {
		if (typeof message.method !== "string") {
			const id = message.id as number;
			this.waiting.get(id)?.(message.result ?? message.error);
			this.waiting.delete(id);
			return;
		}
		const params = (message.params ?? {}) as Json;
		this.received.push({ method: message.method, params });
		if (message.id === undefined) return;
		try {
			const handler = this.handlers[message.method];
			if (!handler) throw new Error(`no handler for ${message.method}`);
			const result = await handler(params);
			await this.send({ jsonrpc: "2.0", id: message.id, result });
		} catch (error) {
			await this.send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: -32603, message: (error as Error).message },
			});
		}
	}
}

interface FakeProcess {
	dead: boolean;
	endSettled: boolean;
	process: UnkernelSubprocess;
}

function fakeProcess(agy: FakeAgy, log: string[]): FakeProcess {
	let settle: (end: UnkernelSubprocessEnd) => void = () => {};
	let stderr: ReadableStreamDefaultController<Uint8Array> | null = null;
	const state: FakeProcess = { dead: false, endSettled: false, process: null as never };
	const ended = new Promise<UnkernelSubprocessEnd>((resolve) => {
		settle = (end) => {
			state.endSettled = true;
			resolve(end);
		};
	});
	state.process = {
		pid: 500,
		stdin: agy.stdin as WritableStream<Uint8Array | string>,
		stdout: agy.stdout,
		stderr: new ReadableStream<Uint8Array>({
			start(controller) {
				stderr = controller;
			},
		}),
		kill(signal = "SIGTERM") {
			log.push(`kill:${signal}`);
			if (state.dead) return;
			state.dead = true;
			agy.end();
			stderr?.close();
			settle({ kind: "signal", exitCode: null, signal: 9 });
		},
		close: async () => {},
		ended,
	};
	return state;
}

class FakeGuest implements AgyTurnHarnessGuest {
	readonly agy = new FakeAgy();
	readonly log: string[] = [];
	readonly starts: AgyStartHarness[] = [];
	readonly proc = fakeProcess(this.agy, this.log);
	nsPid: number | undefined = 77;
	goneExit = 0;

	async startHarness(request: AgyStartHarness): Promise<UnkernelSubprocess> {
		this.starts.push(request);
		this.log.push("start");
		return this.proc.process;
	}

	layerPaths(runId: string): AgyLayerPaths {
		return agyLayerPaths(AGY_PERSISTENT_LAYER_ROOT, runId);
	}

	namespacePid(): number | undefined {
		return this.nsPid;
	}

	async exec(command: string): Promise<UnkernelExecResult> {
		this.log.push(`exec:${command}`);
		return { stdout: "", stderr: "", exitCode: this.goneExit };
	}

	async endNamespace(runId: string, opts: { deleteLayer: boolean }): Promise<void> {
		this.log.push(`end:${runId}:${opts.deleteLayer}`);
	}

	promptOpened(runId: string): void {
		this.log.push(`open:${runId}`);
	}

	promptClosed(runId: string): void {
		this.log.push(`close:${runId}`);
	}
}

const tool = (name: string): ToolDefinition => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object", properties: {} } },
});

const config = (names: string[] = ["bms_bash", "memory"]) =>
	buildAgyHarnessConfig({ tools: names.map(tool), randomToken: () => "token" });

function start(
	guest: FakeGuest,
	over: Partial<Parameters<typeof startAgyTurnHarness>[0]> = {},
	tools?: string[],
) {
	return startAgyTurnHarness({ guest, runId: RUN, agentsMd: "# rules", ...over }, config(tools));
}

async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(1);
	expect(check()).toBe(true);
}

describe("startAgyTurnHarness", () => {
	test("starts `agy acp` with Bound's settings in the thread's namespace and initializes it", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		expect(guest.starts).toHaveLength(1);
		const request = guest.starts[0] as AgyStartHarness;
		expect(request).toMatchObject({ runId: RUN, ephemeral: false, agentsMd: "# rules" });
		expect(request.command).toEqual([
			AGY_BINARY_PATH,
			"acp",
			"--disable-telemetry",
			"--log-file",
			"/dev/null",
			"--settings",
			AGY_SETTINGS_PATH,
		]);
		expect(AGY_SETTINGS_PATH).toBe("/run/bound/config/settings.json");
		expect(request.env).toMatchObject({ HOME: "/root", AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
		expect(guest.agy.methods()).toEqual(["initialize"]);
		expect(harness.cwd).toBe(CWD);
		expect(guest.proc.dead).toBe(false);
		await harness.kill();
	});

	test("createAgyTurnHarness gives the runner's startHarness", async () => {
		const guest = new FakeGuest();
		const startHarness = createAgyTurnHarness({ guest, runId: RUN, agentsMd: "" });
		const harness = await startHarness(config());
		expect(guest.agy.methods()).toEqual(["initialize"]);
		await harness.kill();
	});

	test("an initialize that fails kills the started harness before rejecting (M3)", async () => {
		const guest = new FakeGuest();
		guest.agy.handlers.initialize = () => {
			throw new Error("no");
		};
		const error = await start(guest).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(Error);
		expect(guest.log).toEqual(["start", "kill:SIGKILL"]);
		expect(guest.proc.dead).toBe(true);
		expect(guest.proc.endSettled).toBe(true);
	});

	test("an initialize that never answers times out and kills the harness", async () => {
		const guest = new FakeGuest();
		const timers = new FakeTimers();
		guest.agy.handlers.initialize = () => new Promise(() => {});
		const result = start(guest, { timers, initializeTimeoutMs: 1_000 }).then(
			() => null,
			(e: unknown) => e as Error,
		);
		await until(() => guest.agy.methods().includes("initialize"));
		await timers.advance(999);
		expect(guest.proc.dead).toBe(false);
		await timers.advance(1);
		const error = await result;
		expect(error?.message).toMatch(/initialize/);
		expect(guest.proc.dead).toBe(true);
		expect(timers.count).toBe(0);
	});

	test("a harness process whose pipes fail to connect is killed too", async () => {
		const guest = new FakeGuest();
		Object.defineProperty(guest.proc.process, "stdout", {
			get() {
				throw new Error("no pipe");
			},
		});
		await expect(start(guest)).rejects.toThrow("no pipe");
		expect(guest.proc.dead).toBe(true);
	});
});

describe("openSession", () => {
	test("a new session opens in the run's directory, then model and thinking level are set (R-ET111)", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		const opened = await harness.openSession({
			resumeSessionId: null,
			model: "gemini-x",
			thinkingLevel: "high",
		});
		expect(opened).toEqual({
			sessionId: "s-new",
			applied: { model: "gemini-x", thoughtLevel: "high" },
			models: [],
		});
		expect(guest.agy.methods()).toEqual([
			"initialize",
			"session/new",
			"session/set_config_option",
			"session/set_config_option",
		]);
		expect(guest.agy.received[1]?.params.cwd).toBe(CWD);
		expect(guest.agy.received.slice(2).map((r) => r.params.configId)).toEqual([
			"model",
			"thought_level",
		]);
		await harness.kill();
	});

	test("a saved session is resumed, never replaced by a new one", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		const opened = await harness.openSession({
			resumeSessionId: "s-old",
			model: "gemini-x",
			thinkingLevel: "high",
		});
		expect(opened.sessionId).toBe("s-old");
		expect(opened.models).toEqual([]);
		expect(guest.agy.methods()).not.toContain("session/new");
		const resume = guest.agy.received.find((r) => r.method === "session/resume");
		expect(resume?.params).toMatchObject({ sessionId: "s-old", cwd: CWD });
		expect(guest.agy.received.at(-2)?.params).toMatchObject({
			sessionId: "s-old",
			configId: "model",
		});
		await harness.kill();
	});

	test("a model the harness does not confirm fails the session", async () => {
		const guest = new FakeGuest();
		guest.agy.handlers["session/set_config_option"] = () => guest.agy.configOptions();
		const harness = await start(guest);
		const error = await harness
			.openSession({ resumeSessionId: null, model: "gemini-x", thinkingLevel: "high" })
			.catch((e: Error) => e);
		expect((error as Error).name).toBe("AgyConfigNotConfirmedError");
		await harness.kill();
	});
});

describe("prompt", () => {
	test("text, thinking, and tool events reach the sink; the final usage is returned (R-ET147)", async () => {
		const guest = new FakeGuest();
		const agy = guest.agy;
		agy.handlers["session/prompt"] = async (p) => {
			const sessionId = p.sessionId as string;
			const update = (u: Json) => agy.notify("session/update", { sessionId, update: u });
			await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } });
			await update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
			await update({
				sessionUpdate: "tool_call",
				toolCallId: "t1",
				title: "Run ls",
				name: "run_command",
				kind: "execute",
				status: "in_progress",
				rawInput: { CommandLine: "ls" },
			});
			await update({
				sessionUpdate: "tool_call_update",
				toolCallId: "t1",
				status: "completed",
				rawOutput: { exit_code: 0 },
			});
			await update({ sessionUpdate: "usage_update", used: 999, size: 1000 });
			return {
				stopReason: "end_turn",
				usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13, cachedReadTokens: 4 },
			};
		};
		const harness = await start(guest);
		const events: AgyTurnEvent[] = [];
		harness.setEventSink("s-1", (event) => events.push(event));
		const result = await harness.prompt("s-1", "go");
		expect(result).toEqual({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13, cachedReadTokens: 4 },
		});
		expect(events.map((e) => e.type)).toEqual([
			"thinking",
			"text",
			"tool_call",
			"tool_call_update",
		]);
		expect(events[2]).toMatchObject({
			toolCallId: "t1",
			name: "run_command",
			kind: "execute",
			input: { CommandLine: "ls" },
		});
		expect(events[3]).toMatchObject({ status: "completed", exitCode: 0 });
		const prompted = agy.received.find((r) => r.method === "session/prompt");
		expect(prompted?.params).toEqual({ sessionId: "s-1", prompt: [{ type: "text", text: "go" }] });
		expect(guest.log.filter((l) => l.startsWith("open") || l.startsWith("close"))).toEqual([
			`open:${RUN}`,
			`close:${RUN}`,
		]);
		harness.setEventSink("s-1", null);
		await harness.kill();
	});

	test("a prompt without usage resolves with null usage", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		await expect(harness.prompt("s-1", "go")).resolves.toEqual({
			stopReason: "end_turn",
			usage: null,
		});
		await harness.kill();
	});
});

describe("permission requests (R-ET116 to R-ET118)", () => {
	async function answers(tools: string[], toolCalls: Json[]): Promise<string[]> {
		const guest = new FakeGuest();
		const picked: string[] = [];
		guest.agy.handlers["session/prompt"] = async (p) => {
			for (const toolCall of toolCalls) {
				const answer = (await guest.agy.request("session/request_permission", {
					sessionId: p.sessionId,
					toolCall,
					options: OPTIONS,
				})) as { outcome: { optionId: string } };
				picked.push(answer.outcome.optionId);
			}
			return { stopReason: "end_turn" };
		};
		const harness = await start(guest, {}, tools);
		await harness.prompt("s-1", "go");
		await harness.kill();
		return picked;
	}

	const command = { toolCallId: "a", name: "run_command", kind: "execute" };
	const skillRead = {
		toolCallId: "b",
		name: "view_file",
		kind: "read",
		locations: [{ path: `${AGY_CONFIG_DIR}/skills/x/SKILL.md` }],
	};
	const otherRead = {
		toolCallId: "c",
		name: "view_file",
		kind: "read",
		locations: [{ path: "/etc/passwd" }],
	};
	const web = { toolCallId: "d", name: "read_url", kind: "fetch" };

	test("with bms_bash, command tools are allowed; web access never is", async () => {
		expect(await answers(["bms_bash"], [command, otherRead, web])).toEqual([
			"allow",
			"allow",
			"deny",
		]);
	});

	test("without bms_bash, commands are denied and reads only inside the harness's directories", async () => {
		expect(await answers(["memory"], [command, skillRead, otherRead, web])).toEqual([
			"deny",
			"allow",
			"deny",
			"deny",
		]);
	});
});

describe("cancel and kill", () => {
	test("cancel sends session/cancel; kill ends the process and rejects the open prompt", async () => {
		const guest = new FakeGuest();
		guest.agy.handlers["session/prompt"] = () => new Promise(() => {});
		const harness = await start(guest);
		const prompt = harness.prompt("s-1", "go");
		await until(() => guest.agy.methods().includes("session/prompt"));
		await harness.cancel("s-1");
		await until(() => guest.agy.methods().includes("session/cancel"));
		expect(guest.agy.received.at(-1)?.params).toEqual({ sessionId: "s-1" });
		await harness.kill();
		await expect(prompt).rejects.toThrow();
		expect(guest.proc.dead).toBe(true);
		expect(guest.proc.endSettled).toBe(true);
		expect(guest.log).toContain(`close:${RUN}`);
		await harness.kill();
		expect(guest.log.filter((l) => l.startsWith("kill"))).toEqual(["kill:SIGKILL"]);
		await harness.cancel("s-1");
	});

	test("kill rejects the open prompt even when the process never ends", async () => {
		const guest = new FakeGuest();
		const timers = new FakeTimers();
		guest.agy.handlers["session/prompt"] = () => new Promise(() => {});
		guest.proc.process.kill = (signal = "SIGTERM") => {
			guest.log.push(`kill:${signal}`);
		};
		const harness = await start(guest, { timers, killWaitMs: 1_000 });
		const prompt = harness.prompt("s-1", "go").catch((e: unknown) => e);
		await until(() => guest.agy.methods().includes("session/prompt"));
		const killed = harness.kill();
		expect(await prompt).toBeInstanceOf(Error);
		expect(guest.proc.endSettled).toBe(false);
		await timers.advance(1_000);
		await killed;
		expect(guest.log.filter((l) => l.startsWith("kill"))).toEqual(["kill:SIGKILL"]);
		expect(timers.count).toBe(0);
		guest.agy.end();
	});

	test("a harness that exits on its own rejects the open prompt", async () => {
		const guest = new FakeGuest();
		guest.agy.handlers["session/prompt"] = () => new Promise(() => {});
		const harness = await start(guest);
		const prompt = harness.prompt("s-1", "go");
		await until(() => guest.agy.methods().includes("session/prompt"));
		guest.agy.end();
		const error = await prompt.catch((e: Error) => e);
		expect((error as Error).name).toBe("AgyProcessExitError");
		await harness.kill();
		await flush();
	});
});

describe("processes (R-ET161, R-ET164)", () => {
	test("kill ends the thread's namespace and keeps its layer", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		await harness.processes.kill();
		expect(guest.log).toContain(`end:${RUN}:false`);
		await harness.kill();
	});

	test("gone is confirmed only when the namespace init is gone", async () => {
		const guest = new FakeGuest();
		const harness = await start(guest);
		expect(await harness.processes.confirmGone()).toBe(true);
		expect(guest.log).toContain("exec:[ ! -e /proc/77 ]");
		guest.goneExit = 1;
		expect(await harness.processes.confirmGone()).toBe(false);
		await harness.kill();
	});

	test("a namespace whose init was never known is never confirmed gone", async () => {
		const guest = new FakeGuest();
		guest.nsPid = undefined;
		const harness = await start(guest);
		expect(await harness.processes.confirmGone()).toBe(false);
		expect(guest.log.some((l) => l.startsWith("exec:"))).toBe(false);
		await harness.kill();
	});
});

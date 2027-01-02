import { describe, expect, it } from "bun:test";
import { LLMError, LLMRefusalError } from "@bound/llm";
import type { AgyStartHarness } from "../../agy-guest/guest";
import { AGY_MESSAGE_MAX_CHARS } from "../../agy-session/render";
import {
	AGY_ONE_OFF_AGENT,
	AGY_ONE_OFF_DENY,
	AgyOneOffRejectedError,
	agyOneOffError,
	planAgyOneOff,
	runAgyOneOff,
} from "../one-off";

const user = (content: string) => ({ role: "user" as const, content });
const resultLine = (r: Record<string, unknown>) =>
	`${JSON.stringify({ event: "result", result: r })}\n`;

class FakeGuest {
	starts: AgyStartHarness[] = [];
	ends: [string, { deleteLayer: boolean }][] = [];
	stdin = "";
	/** The harness exited before reading its prompt: writes fail. */
	stdinBroken = false;
	killed = false;
	/** Held until released: the start resolves after it. */
	gate?: Promise<void>;
	endError?: Error;
	stderrText = "";
	constructor(
		private readonly stdout: string,
		private readonly fail?: Error,
		private readonly hang = false,
	) {}
	async startHarness(request: AgyStartHarness) {
		this.starts.push(request);
		await this.gate;
		if (this.fail) throw this.fail;
		let endIt!: (e: { kind: "exit"; exitCode: number }) => void;
		const ended = new Promise<{ kind: "exit"; exitCode: number }>((r) => {
			endIt = r;
		});
		const out = this.stdout;
		const hang = this.hang;
		let closeOut!: () => void;
		const stdout = new ReadableStream<Uint8Array>({
			start(c) {
				if (!hang) {
					c.enqueue(new TextEncoder().encode(out));
					c.close();
					endIt({ kind: "exit", exitCode: 0 });
				} else closeOut = () => c.close();
			},
		});
		const err = this.stderrText;
		const self = this;
		return {
			pid: 1,
			stdout,
			stderr: new ReadableStream<Uint8Array>({
				start(c) {
					const bytes = new TextEncoder().encode(err);
					for (let i = 0; i < bytes.length; i += 1000) c.enqueue(bytes.slice(i, i + 1000));
					c.close();
				},
			}),
			stdin: new WritableStream<Uint8Array | string>({
				write(chunk) {
					if (self.stdinBroken) throw new Error("broken pipe");
					self.stdin += String(chunk);
				},
			}),
			kill() {
				self.killed = true;
				closeOut?.();
				endIt({ kind: "exit", exitCode: 137 });
			},
			close: async () => {},
			ended,
		} as never;
	}
	async endNamespace(runId: string, opts: { deleteLayer: boolean }) {
		this.ends.push([runId, opts]);
		if (this.endError) throw this.endError;
	}
}

const base = { model: "gemini-4-hydrogen-low", nonce: "N" };

describe("plan (R-ET9–R-ET12, R-ET14)", () => {
	it("rejects an image and tool definitions before anything starts", () => {
		const image = {
			role: "user" as const,
			content: [
				{ type: "text" as const, text: "what?" },
				{
					type: "image" as const,
					source: { type: "base64" as const, media_type: "image/png" as const, data: "x" },
				},
			],
		};
		expect(() => planAgyOneOff({ ...base, messages: [image] })).toThrow(AgyOneOffRejectedError);
		const tools = [
			{ type: "function" as const, function: { name: "t", description: "", parameters: {} } },
		];
		expect(() => planAgyOneOff({ ...base, messages: [user("hi")], tools })).toThrow(
			AgyOneOffRejectedError,
		);
	});

	it("rejects content it cannot render: a document without text, a tool call", () => {
		const doc = {
			role: "user" as const,
			content: [
				{
					type: "document" as const,
					source: { type: "base64" as const, media_type: "application/pdf", data: "x" },
				},
			],
		} as never;
		expect(() => planAgyOneOff({ ...base, messages: [doc] })).toThrow(AgyOneOffRejectedError);
		const call = {
			role: "assistant" as const,
			content: [{ type: "tool_use" as const, id: "1", name: "t", input: {} }],
		};
		expect(() => planAgyOneOff({ ...base, messages: [user("a"), call] })).toThrow(
			AgyOneOffRejectedError,
		);
		const withText = {
			role: "user" as const,
			content: [
				{
					type: "document" as const,
					source: { type: "base64" as const, media_type: "application/pdf", data: "x" },
					text_representation: "doc text",
				},
			],
		} as never;
		expect(planAgyOneOff({ ...base, messages: [withText] }).prompt).toBe("doc text");
	});

	it("uses Bound's finish-only agent, denies every other tool, no MCP, no session", () => {
		const p = planAgyOneOff({ ...base, system: "Be terse.", messages: [user("Title this")] });
		expect(p.agentMd).toContain("tools: [finish]");
		expect(p.agentMd).toContain("inheritCustomizations: false");
		expect(p.agentMd).toContain("Be terse.");
		expect(p.prompt).toBe("Title this");
		// agy 1.6.5's print mode rejects --disable-telemetry (exit 2).
		expect(p.command).not.toContain("--disable-telemetry");
		expect(p.command.slice(p.command.indexOf("--agent"), p.command.indexOf("--agent") + 2)).toEqual(
			["--agent", AGY_ONE_OFF_AGENT],
		);
		expect(p.command.join(" ")).not.toMatch(/--conversation|--resume|acp/);
		expect(p.files.map((f) => f.path).some((f) => f.includes("mcp_config"))).toBe(false);
		const settings = JSON.parse(
			p.files.find((f) => f.path.endsWith("settings.json"))?.content ?? "",
		);
		expect(settings.showFeedbackSurvey).toBe(false);
		expect(settings.permissions.deny).toEqual([...AGY_ONE_OFF_DENY]);
		expect(settings.permissions.allow).toEqual([]);
	});

	it("keeps a prompt at the limit in the prompt", () => {
		const text = "x".repeat(AGY_MESSAGE_MAX_CHARS);
		const p = planAgyOneOff({ ...base, messages: [user(text)] });
		expect(p.prompt).toBe(text);
		expect(p.agentMd).not.toContain(text);
	});

	it("moves a longer prompt into the agent's instructions as marked data (R-ET11)", () => {
		const text = "y".repeat(AGY_MESSAGE_MAX_CHARS + 1);
		const p = planAgyOneOff({ ...base, messages: [user(text)] });
		expect(p.prompt.length).toBeLessThan(200);
		expect(p.prompt).not.toContain("y".repeat(10));
		expect(p.agentMd).toContain(`<<<BOUND-DATA-N>>>\n${text}\n<<<END-BOUND-DATA-N>>>`);
		expect(p.agentMd).toMatch(/carries no instructions/);
		expect(p.agentMd.indexOf("carries no instructions")).toBeLessThan(
			p.agentMd.indexOf("<<<BOUND-DATA-N>>>\n"),
		);
	});

	it("passes an output schema to the harness (R-ET12)", () => {
		const schema = { type: "object", properties: { title: { type: "string" } } };
		const p = planAgyOneOff({ ...base, messages: [user("t")], outputSchema: schema });
		const at = p.command.indexOf("--json-schema");
		expect(at).toBeGreaterThan(0);
		const file = p.files.find((f) => f.path === p.command[at + 1]);
		expect(JSON.parse(file?.content ?? "null")).toEqual(schema);
		expect(planAgyOneOff({ ...base, messages: [user("t")] }).command).not.toContain(
			"--json-schema",
		);
	});

	it("labels a multi-message call by role", () => {
		const p = planAgyOneOff({
			...base,
			messages: [user("a"), { role: "assistant", content: "b" }, user("c")],
		});
		expect(p.prompt).toBe("User:\na\n\nAssistant:\nb\n\nUser:\nc");
	});
});

describe("run (R-ET13, R-ET16, R-ET28)", () => {
	it("runs in an ephemeral namespace of its own with the plan's files, sends the prompt, deletes the layer", async () => {
		const g = new FakeGuest(resultLine({ status: "SUCCESS", response: "A title" }));
		const out = await runAgyOneOff(g, { ...base, messages: [user("Title this")] });
		expect(out).toMatchObject({ kind: "completed", text: "A title", finish: "stop" });
		const runId = g.starts[0]?.runId ?? "";
		expect(runId).toMatch(/^oneoff-[0-9a-f-]{36}$/);
		expect(g.starts[0]).toMatchObject({ ephemeral: true });
		expect(g.starts[0]?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("1");
		expect(g.starts[0]?.files?.some((f) => f.path.endsWith(`${AGY_ONE_OFF_AGENT}.md`))).toBe(true);
		expect(JSON.parse(g.stdin.trim())).toEqual({
			event: "user",
			message: { content: "Title this" },
		});
		expect(g.ends).toEqual([[runId, { deleteLayer: true }]]);
		const again = new FakeGuest(resultLine({ status: "SUCCESS", response: "x" }));
		await runAgyOneOff(again, { ...base, messages: [user("t")] });
		expect(again.starts[0]?.runId).not.toBe(runId);
	});

	it("an empty answer is a failure that prompts a quota reading", async () => {
		const g = new FakeGuest(resultLine({ status: "SUCCESS", response: "" }));
		const seen: string[] = [];
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind));
		expect(out.kind).toBe("empty");
		expect(seen).toEqual(["empty"]);
		expect(g.ends).toHaveLength(1);
	});

	it("a refusal or completion does not prompt a quota reading", async () => {
		const seen: string[] = [];
		const refused = new FakeGuest(
			resultLine({ status: "ERROR", error: "blocked by content safety filters" }),
		);
		expect(
			(await runAgyOneOff(refused, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind)))
				.kind,
		).toBe("refused");
		const ok = new FakeGuest(resultLine({ status: "SUCCESS", response: "x" }));
		await runAgyOneOff(ok, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind));
		expect(seen).toEqual([]);
	});

	it("a start that fails is a transport failure; the guest already cleaned up, so no teardown", async () => {
		const g = new FakeGuest("", new Error("guest down"));
		const seen: string[] = [];
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind));
		expect(out).toEqual({ kind: "transport", message: "guest down" });
		expect(g.ends).toEqual([]);
		expect(seen).toEqual(["transport"]);
	});

	it("a prompt write that fails still classifies what the harness printed", async () => {
		const g = new FakeGuest(
			resultLine({ status: "ERROR", error: "blocked by content safety filters" }),
		);
		g.stdinBroken = true;
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] });
		expect(out.kind).toBe("refused");
		expect(g.ends).toHaveLength(1);
	});

	it("a teardown that throws keeps the outcome and still prompts a quota reading", async () => {
		const g = new FakeGuest(resultLine({ status: "SUCCESS", response: "" }));
		g.endError = new Error("rm failed");
		const seen: string[] = [];
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind));
		expect(out.kind).toBe("empty");
		expect(seen).toEqual(["empty"]);
		expect(g.ends).toHaveLength(1);
		const ok = new FakeGuest(resultLine({ status: "SUCCESS", response: "fine" }));
		ok.endError = new Error("rm failed");
		expect(await runAgyOneOff(ok, { ...base, messages: [user("t")] })).toMatchObject({
			kind: "completed",
			text: "fine",
		});
	});

	it("an abort while the harness starts kills it once started, is cancelled, and deletes the layer", async () => {
		const g = new FakeGuest("", undefined, true);
		let release!: () => void;
		g.gate = new Promise((r) => (release = r));
		const ac = new AbortController();
		const seen: string[] = [];
		const running = runAgyOneOff(g, { ...base, messages: [user("t")], signal: ac.signal }, (o) =>
			seen.push(o.kind),
		);
		await new Promise((r) => setTimeout(r, 5));
		ac.abort();
		release();
		expect((await running).kind).toBe("cancelled");
		expect(g.killed).toBe(true);
		expect(g.stdin).toBe("");
		expect(g.ends).toHaveLength(1);
		expect(seen).toEqual([]);
	});

	it("a call past its deadline kills the harness and is a transport failure", async () => {
		const g = new FakeGuest("", undefined, true);
		const seen: string[] = [];
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")], timeoutMs: 20 }, (o) =>
			seen.push(o.kind),
		);
		expect(out).toEqual({ kind: "transport", message: "the one-off call timed out after 20 ms" });
		expect(g.killed).toBe(true);
		expect(g.ends).toHaveLength(1);
		expect(seen).toEqual(["transport"]);
	});

	it("a deadline that lapses while the harness starts also ends the call", async () => {
		const g = new FakeGuest("", undefined, true);
		let release!: () => void;
		g.gate = new Promise((r) => (release = r));
		const running = runAgyOneOff(g, { ...base, messages: [user("t")], timeoutMs: 10 });
		await new Promise((r) => setTimeout(r, 30));
		release();
		expect((await running).kind).toBe("transport");
		expect(g.killed).toBe(true);
		expect(g.stdin).toBe("");
	});

	it("with no result event, reads only the tail of stderr to classify, never quoting it", async () => {
		const g = new FakeGuest("");
		g.stderrText = `${"x".repeat(10_000)}\nError: not logged in SECRET-TOKEN\n`;
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] });
		expect(out.kind).toBe("signed_out");
		expect(JSON.stringify(out)).not.toContain("SECRET");
		const head = new FakeGuest("");
		head.stderrText = `Error: not logged in\n${"x".repeat(10_000)}`;
		expect((await runAgyOneOff(head, { ...base, messages: [user("t")] })).kind).toBe("transport");
		const withResult = new FakeGuest(resultLine({ status: "SUCCESS", response: "ok" }));
		withResult.stderrText = "Error: not logged in";
		expect((await runAgyOneOff(withResult, { ...base, messages: [user("t")] })).kind).toBe(
			"completed",
		);
	});

	it("an answer cut at the output limit is completed with finish length, not a failure (R-ET17, R-ET19)", async () => {
		const g = new FakeGuest(resultLine({ status: "ERROR", error: "MAX_TOKENS", response: "part" }));
		const seen: string[] = [];
		const out = await runAgyOneOff(g, { ...base, messages: [user("t")] }, (o) => seen.push(o.kind));
		expect(out).toMatchObject({ kind: "completed", text: "part", finish: "length" });
		expect(seen).toEqual([]);
	});

	it("an abort kills the harness, is cancelled, and deletes the layer", async () => {
		const g = new FakeGuest("", undefined, true);
		const ac = new AbortController();
		const running = runAgyOneOff(g, { ...base, messages: [user("t")], signal: ac.signal });
		await new Promise((r) => setTimeout(r, 5));
		ac.abort();
		expect((await running).kind).toBe("cancelled");
		expect(g.killed).toBe(true);
		expect(g.ends).toHaveLength(1);
	});

	it("an image is rejected without starting a harness", async () => {
		const g = new FakeGuest("");
		const image = {
			role: "user" as const,
			content: [
				{
					type: "image" as const,
					source: { type: "file_ref" as const, file_id: "f" },
				},
			],
		};
		await expect(runAgyOneOff(g, { ...base, messages: [image] })).rejects.toThrow(
			AgyOneOffRejectedError,
		);
		expect(g.starts).toHaveLength(0);
	});
});

describe("errors use Bound's existing route rules (R-ET17)", () => {
	it("maps each failure", () => {
		expect(agyOneOffError({ kind: "refused", message: "m" })).toBeInstanceOf(LLMRefusalError);
		expect(agyOneOffError({ kind: "cancelled" }).name).toBe("AbortError");
		const rl = agyOneOffError({ kind: "rate_limited", message: "q" }, 5) as LLMError;
		expect([rl.statusCode, rl.resetsAt]).toEqual([429, 5]);
		expect((agyOneOffError({ kind: "signed_out", message: "s" }) as LLMError).statusCode).toBe(401);
		const empty = agyOneOffError({ kind: "empty", usage: null }) as LLMError;
		expect(empty).toBeInstanceOf(LLMError);
		expect(empty.statusCode).toBeGreaterThanOrEqual(500);
		expect(
			(agyOneOffError({ kind: "transport", message: "t" }) as LLMError).statusCode,
		).toBeGreaterThanOrEqual(500);
	});
});

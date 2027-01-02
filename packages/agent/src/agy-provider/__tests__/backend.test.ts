import { describe, expect, it } from "bun:test";
import { type ChatParams, LLMError, LLMRefusalError, type StreamChunk } from "@bound/llm";
import type { AgyLayerFile, AgyStartHarness } from "../../agy-guest/guest";
import { AgyGuestMemoryError } from "../../agy-guest/memory";
import { AgyLoginController, AgySignedOutError, encodeAgyLogin } from "../../agy-login/login";
import type { AgyAvailability } from "../availability";
import { AGY_ANTIGRAVITY_PROVIDER, AgyOneOffBackend, agyBackendConfig } from "../backend";
import { AgyOneOffRejectedError } from "../one-off";

const resultLine = (r: Record<string, unknown>) =>
	`${JSON.stringify({ event: "result", result: r })}\n`;

class FakeGuest {
	starts: AgyStartHarness[] = [];
	ends: string[] = [];
	stdin = "";
	killed = false;
	/** Runs inside the start, before it resolves (e.g. a sign-out during the memory wait). */
	duringStart?: () => Promise<void>;
	constructor(
		private readonly stdout: string,
		private readonly fail?: Error,
	) {}
	async startHarness(request: AgyStartHarness) {
		this.starts.push(request);
		await this.duringStart?.();
		if (this.fail) throw this.fail;
		const out = this.stdout;
		const self = this;
		return {
			pid: 1,
			stdout: new ReadableStream<Uint8Array>({
				start(c) {
					c.enqueue(new TextEncoder().encode(out));
					c.close();
				},
			}),
			stderr: new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
			stdin: new WritableStream<Uint8Array | string>({
				write(chunk) {
					self.stdin += String(chunk);
				},
			}),
			kill() {
				self.killed = true;
			},
			close: async () => {},
			ended: Promise.resolve({ kind: "exit", exitCode: 0 }),
		} as never;
	}
	async endNamespace(runId: string) {
		this.ends.push(runId);
	}
}

const LOGIN: AgyLayerFile[] = [
	{
		path: "/root/.gemini/antigravity-cli/antigravity-oauth-token-unified",
		content: "t",
		mode: "0600",
	},
];

type LoginFiles = { files: AgyLayerFile[]; verify: () => void };

function setup(
	stdout: string,
	opts: {
		fail?: Error;
		login?: () => LoginFiles;
		digest?: AgyAvailability;
		verify?: () => Promise<AgyAvailability>;
	} = {},
) {
	const guest = new FakeGuest(stdout, opts.fail);
	let failures = 0;
	let checks = 0;
	const backend = new AgyOneOffBackend({
		model: "gemini-neon-low",
		guest,
		login: { oneOffLoginFiles: opts.login ?? (() => ({ files: LOGIN, verify: () => {} })) },
		quota: { onFailure: () => failures++ },
		verify: async () => {
			checks++;
			if (opts.verify) return opts.verify();
			return opts.digest ?? { available: true };
		},
		contextWindow: 1_000_000,
	});
	return { guest, backend, failures: () => failures, checks: () => checks };
}

async function drain(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
	const out: StreamChunk[] = [];
	for await (const chunk of stream) out.push(chunk);
	return out;
}

async function failure(stream: AsyncIterable<StreamChunk>): Promise<unknown> {
	try {
		await drain(stream);
	} catch (error) {
		return error;
	}
	throw new Error("the call did not fail");
}

const ask = (extra: Partial<ChatParams> = {}): ChatParams => ({
	messages: [{ role: "user", content: "hi" }],
	...extra,
});

const USAGE = { input_tokens: 100, output_tokens: 7, cache_read_tokens: 60 };

describe("Antigravity one-off backend (§4.5, R-ET14, R-ET17)", () => {
	it("advertises an external chat route without vision or tools", () => {
		const { backend } = setup("");
		expect(backend.turnMode).toBe("external");
		expect(backend.capabilities()).toEqual({
			streaming: true,
			tool_use: false,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			extended_thinking: false,
			max_context: 1_000_000,
			modality: "chat",
		});
		expect(agyBackendConfig("agy-neon", "gemini-neon-low")).toEqual({
			id: "agy-neon",
			provider: AGY_ANTIGRAVITY_PROVIDER,
			model: "gemini-neon-low",
			turnMode: "external",
		});
	});

	it("streams a completed answer with Bound's usage convention and a stop finish", async () => {
		const { backend, guest, failures } = setup(
			resultLine({ status: "SUCCESS", response: "hello", usage: USAGE }),
		);
		const chunks = await drain(backend.chat(ask({ system: "Be brief." })));
		expect(chunks).toEqual([
			{ type: "text", content: "hello" },
			{
				type: "done",
				usage: {
					input_tokens: 100,
					output_tokens: 7,
					cache_read_tokens: 60,
					cache_write_tokens: null,
					estimated: false,
				},
				finish_reason: "stop",
			},
		]);
		expect(failures()).toBe(0);
		// The login copy rides in the ephemeral layer's files, owner-only.
		const files = guest.starts[0]?.files ?? [];
		expect(files).toContainEqual(LOGIN[0]);
		expect(guest.starts[0]?.command).toContain("gemini-neon-low");
	});

	it("keeps an answer cut at the output limit as a length finish", async () => {
		const { backend, failures } = setup(
			resultLine({ status: "ERROR", error: "MAX_TOKENS", response: "partial", usage: USAGE }),
		);
		const chunks = await drain(backend.chat(ask()));
		expect(chunks[0]).toEqual({ type: "text", content: "partial" });
		expect(chunks[1]).toMatchObject({ type: "done", finish_reason: "length" });
		expect(failures()).toBe(0);
	});

	it("reports no usage as an estimated zero", async () => {
		const { backend } = setup(resultLine({ status: "SUCCESS", response: "x" }));
		const chunks = await drain(backend.chat(ask()));
		expect(chunks[1]).toMatchObject({
			type: "done",
			usage: { input_tokens: 0, output_tokens: 0, estimated: true },
		});
	});

	it("gives the harness the output schema and answers with its structured output (R-ET12)", async () => {
		const schema = { type: "object", required: ["label"] };
		const { backend, guest } = setup(
			resultLine({ status: "SUCCESS", response: "", structured_output: { label: "bug" } }),
		);
		const chunks = await drain(backend.chat(ask({ outputSchema: schema })));
		expect(chunks[0]).toEqual({ type: "text", content: '{"label":"bug"}' });
		const start = guest.starts[0];
		expect(start?.command).toContain("--json-schema");
		expect(start?.files?.find((f) => f.path.endsWith("schema.json"))?.content).toBe(
			JSON.stringify(schema),
		);
	});

	it("runs no --json-schema without a schema", async () => {
		const { backend, guest } = setup(resultLine({ status: "SUCCESS", response: "x" }));
		await drain(backend.chat(ask()));
		expect(guest.starts[0]?.command).not.toContain("--json-schema");
	});

	it("keeps a refusal a model refusal, with no quota reading", async () => {
		const { backend, failures } = setup(
			resultLine({ status: "ERROR", error: "blocked by content safety" }),
		);
		const error = await failure(backend.chat(ask()));
		expect(error).toBeInstanceOf(LLMRefusalError);
		expect((error as LLMRefusalError).outcome.kind).toBe("model-declined");
		expect(failures()).toBe(0);
	});

	it("reports a cancellation as an abort, with no quota reading", async () => {
		const { backend, guest, failures } = setup(resultLine({ status: "CANCELLED" }));
		const stop = new AbortController();
		stop.abort();
		const error = await failure(backend.chat(ask({ signal: stop.signal })));
		expect((error as Error).name).toBe("AbortError");
		expect(guest.starts).toHaveLength(0);
		expect(failures()).toBe(0);
	});

	it("keeps a guest-memory wait a no-backoff failure, with no quota reading (R-ET56)", async () => {
		const { backend, failures } = setup("", { fail: new AgyGuestMemoryError(60_000) });
		const error = await failure(backend.chat(ask()));
		expect(error).toBeInstanceOf(AgyGuestMemoryError);
		expect((error as AgyGuestMemoryError).backoff).toBe(false);
		expect(failures()).toBe(0);
	});

	it("maps a spent quota to a 429 and reads quota (R-ET28)", async () => {
		const { backend, failures } = setup(
			resultLine({ status: "ERROR", error: "RESOURCE_EXHAUSTED" }),
		);
		const error = await failure(backend.chat(ask()));
		expect(error).toBeInstanceOf(LLMError);
		expect((error as LLMError).statusCode).toBe(429);
		expect(failures()).toBe(1);
	});

	it("maps a harness that is not signed in to a 401 and reads quota", async () => {
		const { backend, failures } = setup(resultLine({ status: "ERROR", error: "UNAUTHENTICATED" }));
		const error = await failure(backend.chat(ask()));
		expect((error as LLMError).statusCode).toBe(401);
		expect(failures()).toBe(1);
	});

	it("maps a signed-out login to a 401 before anything starts", async () => {
		const { backend, guest } = setup("", {
			login: () => {
				throw new AgySignedOutError();
			},
		});
		const error = await failure(backend.chat(ask()));
		expect((error as LLMError).statusCode).toBe(401);
		expect(guest.starts).toHaveLength(0);
	});

	it("a sign-out while the start waits for memory sends no prompt, kills the harness, and deletes the layer (R-ET61, R-ET69)", async () => {
		let signedOut = false;
		const { backend, guest, failures } = setup(resultLine({ status: "SUCCESS", response: "x" }), {
			login: () => ({
				files: LOGIN,
				verify: () => {
					if (signedOut) throw new AgySignedOutError();
				},
			}),
		});
		guest.duringStart = async () => {
			signedOut = true;
		};
		const error = await failure(backend.chat(ask()));
		expect(error).toBeInstanceOf(LLMError);
		expect((error as LLMError).statusCode).toBe(401);
		expect(guest.stdin).toBe("");
		expect(guest.killed).toBe(true);
		expect(guest.ends).toHaveLength(1);
		expect(failures()).toBe(0);
	});

	it("a sign-out through the real controller during the memory wait ends the call the same way", async () => {
		const controller = new AgyLoginController({
			exec: {
				exec: async () => ({
					stdout: "",
					stderr: "",
					exitCode: 0,
					timedOut: false,
					aborted: false,
				}),
			},
			harnesses: { waitForOpenTurns: async () => {}, stopAll: async () => {} },
			readLogin: () =>
				encodeAgyLogin({
					"antigravity-cli/antigravity-oauth-token-unified": Buffer.from("A").toString("base64"),
					"antigravity-cli/antigravity-oauth-token-unified-session":
						Buffer.from("B").toString("base64"),
				}),
			deleteCredential: () => {},
		});
		controller.becameLeader();
		const { backend, guest } = setup(resultLine({ status: "SUCCESS", response: "x" }), {
			login: () => controller.oneOffLoginFiles(),
		});
		guest.duringStart = () => controller.signOut();
		const error = await failure(backend.chat(ask()));
		expect((error as LLMError).statusCode).toBe(401);
		expect(guest.stdin).toBe("");
		expect(guest.killed).toBe(true);
		expect(guest.ends).toHaveLength(1);
	});

	it("replaces a login value in the answer with [REDACTED] (R-ET170)", async () => {
		const secret = "ya29.SECRET-ACCESS-TOKEN-0123456789";
		const files: AgyLayerFile[] = [
			{
				path: "/root/.gemini/antigravity-cli/antigravity-oauth-token-unified",
				content: Buffer.from(JSON.stringify({ access_token: secret })).toString("base64"),
				encoding: "base64",
				mode: "0600",
			},
		];
		const { backend } = setup(
			resultLine({ status: "SUCCESS", response: `the token is ${secret}.` }),
			{ login: () => ({ files, verify: () => {} }) },
		);
		const chunks = await drain(backend.chat(ask()));
		expect(chunks[0]).toEqual({ type: "text", content: "the token is [REDACTED]." });
	});

	it("treats an empty answer as a route failure (R-ET16)", async () => {
		const { backend, failures } = setup(resultLine({ status: "SUCCESS", response: "  " }));
		const error = await failure(backend.chat(ask()));
		expect((error as LLMError).statusCode).toBe(502);
		expect(failures()).toBe(1);
	});

	it("rejects an image and tool definitions before it reads the login or starts", async () => {
		let reads = 0;
		const { backend, guest } = setup("", {
			login: () => {
				reads++;
				return LOGIN;
			},
		});
		const image = ask({
			messages: [
				{
					role: "user",
					content: [
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } },
					],
				},
			],
		});
		expect(await failure(backend.chat(image))).toBeInstanceOf(AgyOneOffRejectedError);
		const tools = ask({
			tools: [{ type: "function", function: { name: "t", description: "", parameters: {} } }],
		});
		expect(await failure(backend.chat(tools))).toBeInstanceOf(AgyOneOffRejectedError);
		expect(reads).toBe(0);
		expect(guest.starts).toHaveLength(0);
	});

	it("runs the digest check again after a transient failure (R-ET26)", async () => {
		let call = 0;
		const { backend, guest, checks } = setup(resultLine({ status: "SUCCESS", response: "ok" }), {
			verify: async () =>
				++call === 1
					? { available: false, reason: "could not check the agy binary: gone", transient: true }
					: { available: true },
		});
		const first = await failure(backend.chat(ask()));
		expect((first as LLMError).statusCode).toBe(503);
		const chunks = await drain(backend.chat(ask()));
		expect(chunks[0]).toEqual({ type: "text", content: "ok" });
		expect(checks()).toBe(2);
		await drain(backend.chat(ask()));
		expect(checks()).toBe(2);
		expect(guest.starts).toHaveLength(2);
	});

	it("runs the digest check again after it threw", async () => {
		let call = 0;
		const { backend, checks } = setup(resultLine({ status: "SUCCESS", response: "ok" }), {
			verify: async () => {
				if (++call === 1) throw new Error("exec down");
				return { available: true };
			},
		});
		expect(((await failure(backend.chat(ask()))) as LLMError).statusCode).toBe(503);
		await drain(backend.chat(ask()));
		expect(checks()).toBe(2);
	});

	it("is unavailable when the binary digest does not match (R-ET26), checked once", async () => {
		const { backend, guest, checks } = setup(resultLine({ status: "SUCCESS", response: "x" }), {
			digest: { available: false, reason: "digest mismatch" },
		});
		for (let i = 0; i < 2; i++) {
			const error = await failure(backend.chat(ask()));
			expect((error as LLMError).statusCode).toBe(503);
			expect((error as Error).message).toContain("digest mismatch");
		}
		expect(guest.starts).toHaveLength(0);
		expect(checks()).toBe(1);
	});
});

/** #1085 cutover slice 3: `antigravity` backend entries build the one-off backend (R-ET1, R-ET9, R-ET14). */
import { describe, expect, it } from "bun:test";
import { AgyOneOffBackend } from "@bound/agent";
import { createModelRouter, LLMError } from "@bound/llm";
import type { ModelBackendsConfig as SharedModelBackendsConfig } from "@bound/shared";
import { createAntigravityBackendFactory } from "../antigravity-runtime";
import { antigravityBackendHook, toRouterConfig } from "../inference";

const shared = (backends: Array<Record<string, unknown>>, def: string) =>
	({ backends, default: def }) as unknown as SharedModelBackendsConfig;

const ANTHROPIC = { id: "opus", provider: "anthropic", model: "claude-opus", api_key: "k" };

describe("antigravity backends in inference", () => {
	it("an `antigravity` entry builds an external, text-only AgyOneOffBackend", () => {
		const seen: unknown[] = [];
		const factory = createAntigravityBackendFactory(() => null);
		const config = toRouterConfig(
			shared(
				[
					ANTHROPIC,
					{
						id: "agy-pro",
						provider: "antigravity",
						model: "gemini-pro",
						logical_model: "gemini-pro",
						context_window: 1_000_000,
					},
				],
				"opus",
			),
		);
		expect(config.backends[1]?.turnMode).toBe("external");
		const createBackend = antigravityBackendHook((entry) => {
			seen.push(entry);
			return factory(entry);
		});
		const router = createModelRouter(config, { ...(createBackend && { createBackend }) });
		const backend = router.getBackend("agy-pro");
		expect(backend).toBeInstanceOf(AgyOneOffBackend);
		expect((backend as AgyOneOffBackend).turnMode).toBe("external");
		expect(backend.capabilities().vision).toBe(false);
		expect(router.getTurnMode("agy-pro")).toBe("external");
		expect(seen).toEqual([
			{ id: "agy-pro", model: "gemini-pro", logicalModel: "gemini-pro", contextWindow: 1_000_000 },
		]);
		expect(router.getBackend("opus")).not.toBeInstanceOf(AgyOneOffBackend);
	});

	it("leaves every other entry, and a config without `antigravity`, unchanged", () => {
		const rows = [
			ANTHROPIC,
			{
				id: "gpt",
				provider: "openai-compatible",
				model: "gpt",
				base_url: "http://x",
				api_key: "k",
			},
		];
		const config = toRouterConfig(shared(rows, "opus"));
		for (const b of config.backends) expect(Object.hasOwn(b, "turnMode")).toBe(false);
		const hook = antigravityBackendHook(() => {
			throw new Error("never called");
		});
		for (const b of config.backends) expect(hook?.(b)).toBeNull();
		expect(antigravityBackendHook(undefined)).toBeUndefined();
		const withHook = createModelRouter(config, { ...(hook && { createBackend: hook }) });
		const without = createModelRouter(config);
		expect(withHook.listAllBackendIds()).toEqual(without.listAllBackendIds());
		for (const id of without.listAllBackendIds()) {
			expect(withHook.getBackend(id).constructor).toBe(without.getBackend(id).constructor);
			expect(withHook.getTurnMode(id)).toBe(without.getTurnMode(id));
		}
	});

	it("a call before the runtime runs fails as unavailable and starts nothing", async () => {
		const backend = createAntigravityBackendFactory(() => null)({ id: "a", model: "m" });
		const run = async () => {
			for await (const _ of backend.chat({ messages: [{ role: "user", content: "hi" }] })) {
			}
		};
		const error = await run().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(LLMError);
		expect((error as LLMError).statusCode).toBe(503);
	});
});

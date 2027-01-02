import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, insertRow, softDelete, updateRow } from "@bound/core";
import { ModelRouter } from "@bound/llm";
import { ROUTING_MODEL_EFFORTS_KEY } from "@bound/shared";
import { resolveRuntimeEffort } from "../effort-resolution";
import { resolveModel } from "../model-resolution";

const SITE = "local-site";

function mockBackend() {
	return {
		chat: async function* () {
			yield { type: "text", content: "ok" } as const;
		},
		capabilities: () => ({
			streaming: true,
			tool_use: true,
			system_prompt: true,
			prompt_caching: false,
			vision: false,
			max_context: 200000,
		}),
	};
}

let db: Database;
let router: ModelRouter;

function setRow(key: string, value: unknown): void {
	const existing = db.query("SELECT key FROM cluster_config WHERE key = ?").get(key);
	if (existing) {
		updateRow(db, "cluster_config", key, { value: JSON.stringify(value), deleted: 0 }, SITE);
	} else {
		insertRow(
			db,
			"cluster_config",
			{ key, value: JSON.stringify(value), modified_at: new Date().toISOString(), deleted: 0 },
			SITE,
		);
	}
}

function localEffort(model: string, explicit?: string): string | undefined {
	const resolution = resolveModel(
		model,
		router,
		db,
		SITE,
		undefined,
		explicit !== undefined ? { effort: { explicit } } : undefined,
	);
	if (resolution.kind !== "local") throw new Error(`expected local, got ${resolution.kind}`);
	return resolution.effort;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	router = new ModelRouter(
		new Map([
			["opus", mockBackend()],
			["sonnet", mockBackend()],
		]),
		"opus",
		undefined,
		new Map([
			["opus", { id: "opus", provider: "bedrock", model: "opus", effort: "medium" }],
			["sonnet", { id: "sonnet", provider: "bedrock", model: "sonnet" }],
		] as never),
	);
});

describe("runtime effort precedence (§5.6)", () => {
	it("uses the static model_backends effort when no cluster row is set", () => {
		expect(localEffort("opus")).toBe("medium");
		expect(localEffort("sonnet")).toBeUndefined();
	});

	it("a stored routing.default_effort row has no effect", () => {
		setRow("routing.default_effort", "low");
		expect(localEffort("opus")).toBe("medium");
		expect(localEffort("sonnet")).toBeUndefined();
		expect(resolveRuntimeEffort(db, router, "sonnet")).toBeUndefined();
	});

	it("per-logical-model beats static config and leaves other models alone", () => {
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: "high" });
		expect(localEffort("opus")).toBe("high");
		expect(localEffort("sonnet")).toBeUndefined();
	});

	it("explicit invocation beats the per-model row", () => {
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: "high" });
		expect(localEffort("opus", "max")).toBe("max");
		expect(localEffort("sonnet", "low")).toBe("low");
	});

	it("picks up a live config change on the next resolution without a restart", () => {
		expect(localEffort("opus")).toBe("medium");
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: "xhigh" });
		expect(localEffort("opus")).toBe("xhigh");
		setRow(ROUTING_MODEL_EFFORTS_KEY, {});
		expect(localEffort("opus")).toBe("medium");
	});

	it("a cleared (soft-deleted) per-model row falls back to the static config", () => {
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: "low" });
		expect(localEffort("opus")).toBe("low");
		softDelete(db, "cluster_config", ROUTING_MODEL_EFFORTS_KEY, SITE);
		expect(localEffort("opus")).toBe("medium");
	});

	it("ignores invalid stored values and falls through", () => {
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: 7 });
		expect(localEffort("opus")).toBe("medium");
		updateRow(db, "cluster_config", ROUTING_MODEL_EFFORTS_KEY, { value: "{not json" }, SITE);
		expect(localEffort("opus")).toBe("medium");
		expect(localEffort("sonnet")).toBeUndefined();
	});

	it("resolveRuntimeEffort serves the relay executor with the payload as explicit", () => {
		setRow(ROUTING_MODEL_EFFORTS_KEY, { opus: "high" });
		expect(resolveRuntimeEffort(db, router, "opus")).toBe("high");
		expect(resolveRuntimeEffort(db, router, "opus", { explicit: "low" })).toBe("low");
	});
});

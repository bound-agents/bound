import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema, createDatabase } from "@bound/core";
import type { StatusForwardPayload } from "@bound/shared";
import type { Hono } from "hono";
import { createThreadsRoutes } from "../routes/threads";

describe("/api/threads/{id}/status with status_forward cache (AC6.3)", () => {
	let db: Database;
	let app: Hono;
	let statusForwardCache: Map<string, StatusForwardPayload>;
	const threadId = "test-thread-1";
	const defaultModel = "claude-3-5-sonnet";

	beforeEach(async () => {
		db = createDatabase(":memory:");
		applySchema(db);
		statusForwardCache = new Map<string, StatusForwardPayload>();

		// Create app with statusForwardCache
		app = createThreadsRoutes(db, "test-operator", defaultModel, statusForwardCache);

		// Insert a test thread
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
		).run(threadId, "default_web_user", "web", "localhost:3000", 0, "", now, now, now);
	});

	describe("AC6.3: Status forwarding with delegated loops", () => {
		it("returns idle status when no forwarded status and no running tasks", async () => {
			const res = await app.fetch(new Request(`http://localhost/${threadId}/status`));

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				active: boolean;
				state: string | null;
				detail: string | null;
				tokens: number;
				model: string | null;
			};

			expect(body.active).toBe(false);
			expect(body.state).toBe(null);
			expect(body.detail).toBe(null);
			expect(body.tokens).toBe(0);
			expect(body.model).toBe(defaultModel);
		});

		it("returns thinking status when forwarded status is thinking", async () => {
			const forwardedPayload: StatusForwardPayload = {
				thread_id: threadId,
				status: "thinking",
				detail: null,
				tokens: 150,
			};
			statusForwardCache.set(threadId, forwardedPayload);

			const res = await app.fetch(new Request(`http://localhost/${threadId}/status`));

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				active: boolean;
				state: string | null;
				detail: string | null;
				tokens: number;
				model: string | null;
			};

			expect(body.active).toBe(true);
			expect(body.state).toBe("thinking");
			expect(body.detail).toBeNull();
			expect(body.tokens).toBe(150);
		});

		it("returns tool_call status when forwarded status is tool_call", async () => {
			const forwardedPayload: StatusForwardPayload = {
				thread_id: threadId,
				status: "tool_call",
				detail: "bash",
				tokens: 300,
			};
			statusForwardCache.set(threadId, forwardedPayload);

			const res = await app.fetch(new Request(`http://localhost/${threadId}/status`));

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				active: boolean;
				state: string | null;
				detail: string | null;
				tokens: number;
				model: string | null;
			};

			expect(body.active).toBe(true);
			expect(body.state).toBe("tool_call");
			expect(body.detail).toBe("bash");
			expect(body.tokens).toBe(300);
		});

		it("returns idle status when forwarded status is idle", async () => {
			const forwardedPayload: StatusForwardPayload = {
				thread_id: threadId,
				status: "idle",
				detail: null,
				tokens: 0,
			};
			statusForwardCache.set(threadId, forwardedPayload);

			const res = await app.fetch(new Request(`http://localhost/${threadId}/status`));

			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				active: boolean;
				state: string | null;
				detail: string | null;
				tokens: number;
				model: string | null;
			};

			expect(body.active).toBe(false);
			expect(body.state).toBe("idle");
			expect(body.detail).toBeNull();
			expect(body.tokens).toBe(0);
		});

		it("returns 404 for non-existent thread", async () => {
			const res = await app.fetch(new Request("http://localhost/non-existent-thread/status"));

			expect(res.status).toBe(404);
			const body = (await res.json()) as { error: string };
			expect(body.error).toBe("Thread not found");
		});

		it("clears forwarded status when no longer in cache", async () => {
			// First add forwarded status
			const forwardedPayload: StatusForwardPayload = {
				thread_id: threadId,
				status: "thinking",
				detail: null,
				tokens: 100,
			};
			statusForwardCache.set(threadId, forwardedPayload);

			let res = await app.fetch(new Request(`http://localhost/${threadId}/status`));
			let body = (await res.json()) as { active: boolean; state: string | null };
			expect(body.active).toBe(true);
			expect(body.state).toBe("thinking");

			// Remove forwarded status
			statusForwardCache.delete(threadId);

			res = await app.fetch(new Request(`http://localhost/${threadId}/status`));
			body = (await res.json()) as { active: boolean; state: string | null };
			expect(body.active).toBe(false);
			expect(body.state).toBeNull();
		});
	});
});

// The "/api/status/cancel with delegation (AC6.4)" suite was removed: whole-loop
// `process` delegation no longer exists (single delegation path, R-UD1), so the
// cancel endpoint never propagates a relay `cancel` to a delegated host. The
// local `agent:cancel` event reaches the locally-running loop directly, and
// in-flight relayed inference is cancelled by the loop's own relay cancel path.

describe("/api/threads/{id}/status requested vs serving model (#391)", () => {
	let db: Database;
	let app: Hono;
	const threadId = "thread-391";

	beforeEach(() => {
		db = createDatabase(":memory:");
		applySchema(db);
		applyMetricsSchema(db);
		app = createThreadsRoutes(db, "test-operator", "default-model", new Map());
		const now = new Date().toISOString();
		db.prepare(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, title, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
		).run(threadId, "default_web_user", "web", "localhost:3000", 0, "", now, now, now);
	});

	function seedTurn(
		id: string,
		at: string,
		modelId: string,
		opts: { status?: string; substitutedFrom?: string | null; routeId?: string | null } = {},
	): void {
		db.prepare(
			`INSERT INTO turns (id, thread_id, created_at, model_id, tokens_in, tokens_out, status, route_id, substituted_from)
			VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
		).run(
			id,
			threadId,
			at,
			modelId,
			opts.status ?? "ok",
			opts.routeId ?? null,
			opts.substitutedFrom ?? null,
		);
	}

	async function status(): Promise<Record<string, unknown>> {
		const res = await app.fetch(new Request(`http://localhost/${threadId}/status`));
		expect(res.status).toBe(200);
		return (await res.json()) as Record<string, unknown>;
	}

	it("reports the original as requested and the substitute as serving", async () => {
		seedTurn("t1", "2026-01-01T00:00:00Z", "zai-glm-5.4", {
			substitutedFrom: "claude-opus-5-5",
			routeId: "msi:zai:glm-5.4",
		});
		const body = await status();
		expect(body.model).toBe("default-model");
		expect(body.requested_model).toBe("claude-opus-5-5");
		expect(body.serving_model).toBe("zai-glm-5.4");
		expect(body.serving_route).toBe("msi:zai:glm-5.4");
		expect(body.substituted_from).toBe("claude-opus-5-5");
	});

	it("ignores a failed latest turn when picking the serving model", async () => {
		seedTurn("t1", "2026-01-01T00:00:00Z", "kimi-k3");
		seedTurn("t2", "2026-01-01T00:01:00Z", "gpt-6-sol", { status: "error" });
		const body = await status();
		expect(body.serving_model).toBe("kimi-k3");
		expect(body.requested_model).toBe("kimi-k3");
	});

	it("falls back to the default model with no turns", async () => {
		const body = await status();
		expect(body.requested_model).toBe("default-model");
		expect(body.serving_model).toBeNull();
	});
});

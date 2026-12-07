import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { applySchema, readDurableResponseByRefId } from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import {
	type OAuthCallbackConsumer,
	type OAuthProviderRequestConsumer,
	RelayProcessor,
} from "../relay-processor";

// Spoke-relayed ChatGPT OAuth callback capture (#329): `oauth_callback_listen`
// answers {listening, error?} over the response awaiter; `oauth_callback_deliver`
// hands a caught callback to the session owner's consumer.

const SITE = "capture-site";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const eventBus = (): TypedEventEmitter => new (require("@bound/shared").TypedEventEmitter)();

let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO hosts (site_id, host_name, version, modified_at, deleted) VALUES (?, ?, ?, ?, 0)",
		[SITE, "capture", "1.0.0", new Date().toISOString()],
	);
});

function insertWork(kind: string, payload: unknown): string {
	const id = randomUUID();
	const now = new Date();
	db.run(
		`INSERT INTO durable_work (id, target_site_id, kind, payload, idempotency_key, ref_id, claim_state, attempt_count, created_at, expires_at, source_site, received_at)
		 VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
		[
			id,
			SITE,
			kind,
			JSON.stringify(payload),
			id,
			id,
			now.toISOString(),
			new Date(now.getTime() + 60_000).toISOString(),
			SITE,
			now.toISOString(),
		],
	);
	return id;
}

const processor = (consumer?: OAuthCallbackConsumer) => {
	const p = new RelayProcessor(db, SITE, new Map<string, MCPClient>(), null, logger, eventBus());
	if (consumer) p.setOAuthCallbackConsumer(consumer);
	return p;
};

async function run(p: RelayProcessor) {
	const handle = p.start(10);
	await Bun.sleep(150);
	handle.stop();
}

const answerOf = (id: string) => {
	const response = readDurableResponseByRefId(db, id, SITE);
	expect(response?.kind).toBe("result");
	return JSON.parse((JSON.parse(response?.payload ?? "{}") as { stdout: string }).stdout);
};

describe("RelayProcessor oauth_callback_listen / oauth_callback_deliver", () => {
	it("passes a listen request to the consumer and answers its result", async () => {
		const seen: unknown[] = [];
		const id = insertWork("oauth_callback_listen", {
			action: "start",
			session_id: "s1",
			state: "st",
			ttl_ms: 60_000,
		});
		await run(
			processor({
				listen: (payload, source) => {
					seen.push({ payload, source });
					return { listening: true };
				},
				deliver: () => {},
			}),
		);
		expect(seen).toEqual([
			{
				payload: { action: "start", session_id: "s1", state: "st", ttl_ms: 60_000 },
				source: SITE,
			},
		]);
		expect(answerOf(id)).toEqual({ listening: true });
	});

	it("answers listening:false when no consumer is wired or the consumer throws", async () => {
		const a = insertWork("oauth_callback_listen", { action: "stop", session_id: "s1" });
		await run(processor());
		expect(answerOf(a).listening).toBe(false);
		expect(answerOf(a).error).toContain("not available");

		const b = insertWork("oauth_callback_listen", { action: "stop", session_id: "s2" });
		await run(
			processor({
				listen: () => {
					throw new Error("EADDRINUSE");
				},
				deliver: () => {},
			}),
		);
		expect(answerOf(b)).toEqual({ listening: false, error: "EADDRINUSE" });
	});

	it("rejects a listen payload with unknown fields", async () => {
		const id = insertWork("oauth_callback_listen", {
			action: "start",
			session_id: "s1",
			state: "st",
			ttl_ms: 1,
			verifier: "leak",
		});
		await run(processor({ listen: () => ({ listening: true }), deliver: () => {} }));
		expect(readDurableResponseByRefId(db, id, SITE)?.kind).toBe("error");
	});

	it("hands a delivered callback to the consumer with the sending peer", async () => {
		const seen: unknown[] = [];
		insertWork("oauth_callback_deliver", { session_id: "s1", state: "st", code: "c" });
		await run(
			processor({
				listen: () => ({ listening: false }),
				deliver: (payload, source) => {
					seen.push({ payload, source });
				},
			}),
		);
		expect(seen).toEqual([{ payload: { session_id: "s1", state: "st", code: "c" }, source: SITE }]);
	});

	it("drops a deliver carrying both code and error", async () => {
		const seen: unknown[] = [];
		insertWork("oauth_callback_deliver", { session_id: "s1", state: "st", code: "c", error: "e" });
		await run(
			processor({
				listen: () => ({ listening: false }),
				deliver: (payload) => {
					seen.push(payload);
				},
			}),
		);
		expect(seen).toEqual([]);
	});
});

describe("RelayProcessor oauth_provider_request (#448)", () => {
	const providerProcessor = (consumer?: OAuthProviderRequestConsumer) => {
		const p = new RelayProcessor(db, SITE, new Map<string, MCPClient>(), null, logger, eventBus());
		if (consumer) p.setOAuthProviderRequestConsumer(consumer);
		return p;
	};

	it("runs the action through the consumer and answers its status and body", async () => {
		const seen: unknown[] = [];
		const id = insertWork("oauth_provider_request", {
			action: "start",
			backend_id: "copilot",
			capture_host: "site-a",
		});
		await run(
			providerProcessor({
				request: (payload, source) => {
					seen.push({ payload, source });
					return { status: 200, body: { flow: "device_code", sessionId: "s1" } };
				},
			}),
		);
		expect(seen).toEqual([
			{
				payload: { action: "start", backend_id: "copilot", capture_host: "site-a" },
				source: SITE,
			},
		]);
		expect(answerOf(id)).toEqual({ status: 200, body: { flow: "device_code", sessionId: "s1" } });
	});

	it("answers 503 without a consumer and 502 when the consumer throws", async () => {
		const a = insertWork("oauth_provider_request", { action: "list" });
		await run(providerProcessor());
		expect(answerOf(a).status).toBe(503);
		expect(answerOf(a).body.error).toContain("not available");

		const b = insertWork("oauth_provider_request", {
			action: "status",
			backend_id: "codex",
			session_id: "s1",
		});
		await run(
			providerProcessor({
				request: () => {
					throw new Error("boom");
				},
			}),
		);
		expect(answerOf(b)).toEqual({ status: 502, body: { error: "boom" } });
	});

	it("rejects a payload with unknown fields or a missing backend id", async () => {
		const extra = insertWork("oauth_provider_request", { action: "list", token: "leak" });
		const missing = insertWork("oauth_provider_request", { action: "start" });
		const seen: unknown[] = [];
		await run(
			providerProcessor({
				request: (payload) => {
					seen.push(payload);
					return { status: 200, body: {} };
				},
			}),
		);
		expect(readDurableResponseByRefId(db, extra, SITE)?.kind).toBe("error");
		expect(readDurableResponseByRefId(db, missing, SITE)?.kind).toBe("error");
		expect(seen).toEqual([]);
	});
});

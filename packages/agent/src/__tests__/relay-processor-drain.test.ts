import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getDurableWork, insertDurableWork, LOCAL_WORK_TARGET } from "@bound/core";
import { type Logger, TypedEventEmitter } from "@bound/shared";
import type { MCPClient } from "../mcp-client";
import { RelayProcessor } from "../relay-processor";

/**
 * Graceful-restart drain (#530): a draining relay processor stops claiming
 * peer-addressed requests (they stay pending for the respawned daemon) but
 * keeps serving LOCAL_WORK_TARGET loopback rows, which the host's own
 * in-flight turns depend on to finish.
 */
const SITE = "drain-site";

const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

let db: Database;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

afterEach(() => {
	db.close();
});

function seedHandoff(id: string, target: string): void {
	insertDurableWork(db, {
		id,
		target_site_id: target,
		kind: "mcp_auth_handoff",
		payload: JSON.stringify({
			challenge_id: id,
			server_name: "sentry",
			state: "s",
			code: "c",
			code_verifier: "v",
			redirect_uri: "http://localhost:3001/oauth/mcp/callback",
		}),
		idempotency_key: `drain:${id}`,
		source_site: "peer-site",
		ref_id: id,
		expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
	});
}

function processPass(processor: RelayProcessor): Promise<void> {
	return (
		processor as unknown as { processPendingDurableWork: () => Promise<void> }
	).processPendingDurableWork();
}

describe("RelayProcessor.pauseRemoteClaims (#530)", () => {
	it("holds peer-addressed rows pending while still draining loopback rows", async () => {
		seedHandoff("peer-row", SITE);
		seedHandoff("local-row", LOCAL_WORK_TARGET);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			null,
			logger,
			new TypedEventEmitter(),
		);
		const seen: string[] = [];
		processor.setMcpAuthHandoffConsumer(async (payload) => {
			seen.push(payload.challenge_id as string);
		});

		processor.pauseRemoteClaims();
		expect(processor.isRemoteClaimsPaused).toBe(true);
		await processPass(processor);
		await processPass(processor);

		expect(seen).toEqual(["local-row"]);
		expect(getDurableWork(db, "local-row")?.claim_state).toBe("consumed");
		expect(getDurableWork(db, "peer-row")?.claim_state).toBe("pending");
	});

	it("claims peer-addressed rows normally when not paused", async () => {
		seedHandoff("peer-row", SITE);
		const processor = new RelayProcessor(
			db,
			SITE,
			new Map<string, MCPClient>(),
			null,
			logger,
			new TypedEventEmitter(),
		);
		processor.setMcpAuthHandoffConsumer(async () => {});
		await processPass(processor);
		expect(getDurableWork(db, "peer-row")?.claim_state).toBe("consumed");
		expect(processor.activeInferenceCount).toBe(0);
	});
});

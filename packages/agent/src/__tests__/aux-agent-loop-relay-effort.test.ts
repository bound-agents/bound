/**
 * Requester-side effort gating on the aux loop's relay path (§5.6). The aux
 * loop carries the ORIGINAL requested effort (`config.effort`) into the shared
 * relay send path, which gates it against each destination host right before
 * serializing that attempt's outbox payload. These tests read the durable
 * `inference` rows the loop writes: that payload is exactly what an older
 * executor (which forwards `payload.effort` to its driver ungated) would send.
 */
import Database from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import type { LoopModelStream } from "@bound/loop";
import { relaySchema, TypedEventEmitter } from "@bound/shared";
import { AuxAgentLoop } from "../aux-agent-loop";
import type { BoundPreparedFrame } from "../bound-agent-loop";
import type { EligibleHost } from "../relay-router";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

type Advertisement = Pick<EligibleHost, "thinkingMode" | "reasoning">;

/** Opens the aux loop's remote model stream against a fixed host list. */
class RelayEffortProbeLoop extends AuxAgentLoop {
	openRemote(hosts: EligibleHost[]): Promise<LoopModelStream> {
		this.lastModelResolution = {
			kind: "remote",
			hosts,
			modelId: "opus",
			thinkingTool: hosts[0]?.thinkingMode === "tool",
			reasoning: hosts[0]?.reasoning,
			max_context: 200_000,
		};
		const frame = {
			messages: [{ role: "user", content: "hi" }],
			assembled: { assemblyNowMs: Date.now(), systemPrompt: "" },
			mergedTools: [],
		} as unknown as BoundPreparedFrame;
		return this.openModelStream(frame, 0);
	}
}

describe("aux loop relay effort gating (per destination host)", () => {
	let db: Database;

	beforeEach(() => {
		db = new Database(":memory:");
		applySchema(db);
		const now = new Date().toISOString();
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, created_at, last_message_at, modified_at, deleted, agent_id, parent_thread_id) VALUES ('aux', 'u', 'aux', 'local', ?, ?, ?, 0, 'agent', 'parent')",
			[now, now, now],
		);
	});

	afterEach(() => db.close());

	function host(siteId: string, advertisement: Advertisement): EligibleHost {
		const now = new Date().toISOString();
		db.run(
			"INSERT OR IGNORE INTO hosts (site_id, host_name, online_at, modified_at, deleted, work_spool_capable) VALUES (?, ?, ?, ?, 0, 1)",
			[siteId, siteId, now, now],
		);
		return {
			site_id: siteId,
			host_name: siteId,
			sync_url: null,
			online_at: now,
			modified_at: now,
			...advertisement,
		};
	}

	function makeLoop(): RelayEffortProbeLoop {
		// No hub configured → hub topology role, so each attempt targets the peer
		// directly. A short first-token deadline makes a silent host fail over.
		const relay = relaySchema.parse({ first_token_timeout_ms: 100 });
		return new RelayEffortProbeLoop(
			{
				db,
				siteId: "local",
				hostName: "local",
				logger,
				eventBus: new TypedEventEmitter(),
				optionalConfig: { sync: { ok: true, value: { relay } } },
			} as never,
			{} as never,
			{} as never,
			{ threadId: "aux", userId: "u", effort: "max" } as never,
		);
	}

	/**
	 * Drive the stream until every host has timed out (no host ever answers),
	 * then return each attempt's outbound payload keyed by target site.
	 */
	async function outboundPayloads(
		hosts: EligibleHost[],
	): Promise<Map<string, Record<string, unknown>>> {
		const stream = await makeLoop().openRemote(hosts);
		try {
			for await (const _chunk of stream.chunks) {
				/* no host answers */
			}
		} catch {
			/* every host timed out */
		}
		const rows = db
			.prepare(
				"SELECT target_site_id, payload FROM durable_work WHERE kind = 'inference' ORDER BY created_at, rowid",
			)
			.all() as Array<{ target_site_id: string; payload: string }>;
		return new Map(
			rows.map((row) => [row.target_site_id, JSON.parse(row.payload) as Record<string, unknown>]),
		);
	}

	it("omits effort for a think-tool route", async () => {
		const payloads = await outboundPayloads([
			host("think", { thinkingMode: "tool", reasoning: { supported: true } }),
		]);
		expect(payloads.size).toBe(1);
		expect("effort" in (payloads.get("think") ?? {})).toBe(false);
	});

	it("omits effort for a route without a reasoning advertisement", async () => {
		const payloads = await outboundPayloads([host("legacy", {})]);
		expect(payloads.size).toBe(1);
		expect("effort" in (payloads.get("legacy") ?? {})).toBe(false);
	});

	it('clamps max to "high" for a route advertising ["low","medium","high"]', async () => {
		const payloads = await outboundPayloads([
			host("ladder", { reasoning: { supported: true, effort_values: ["low", "medium", "high"] } }),
		]);
		expect(payloads.get("ladder")?.effort).toBe("high");
	});

	describe("failover after a first-token timeout re-gates for the next host", () => {
		const reasoningFirst: Advertisement = {
			reasoning: { supported: true, effort_values: ["low", "medium", "high"] },
		};

		it("omits effort on a second host with no reasoning advertisement", async () => {
			const payloads = await outboundPayloads([host("first", reasoningFirst), host("second", {})]);
			expect([...payloads.keys()]).toEqual(["first", "second"]);
			expect(payloads.get("first")?.effort).toBe("high");
			expect("effort" in (payloads.get("second") ?? {})).toBe(false);
		});

		it("omits effort on a second host using think-tool mode", async () => {
			const payloads = await outboundPayloads([
				host("first", reasoningFirst),
				host("second", { thinkingMode: "tool", reasoning: { supported: true } }),
			]);
			expect([...payloads.keys()]).toEqual(["first", "second"]);
			expect(payloads.get("first")?.effort).toBe("high");
			expect("effort" in (payloads.get("second") ?? {})).toBe(false);
		});
	});
});

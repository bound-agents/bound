import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, getDurableWork, insertDurableWork, readExternalWakeSend } from "@bound/core";
import type { Logger, TypedEventEmitter } from "@bound/shared";
import { RelayProcessor } from "../relay-processor";
import { waitFor } from "./helpers";

const SITE = "start-host";
const ROUTE = "route-host";
const logger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const eventBus = (): TypedEventEmitter => new (require("@bound/shared").TypedEventEmitter)();
let db: Database;

beforeEach(() => {
	db = new (require("bun:sqlite").Database)(":memory:");
	applySchema(db);
	db.run(
		"INSERT INTO external_wake_sends (wake_id, thread_id, turn_kind, owner_id, state, left_host, route_site_id, created_at, modified_at) VALUES ('wake-1', 't-1', 'message', NULL, 'accepted', 0, ?, 'x', 'x')",
		[ROUTE],
	);
});

const store = (id: string, refId: string) =>
	insertDurableWork(db, {
		id,
		target_site_id: SITE,
		kind: "result",
		payload: JSON.stringify({ wake_id: refId, turn_id: "turn-1", status: "ok" }),
		idempotency_key: `response:${id}`,
		ref_id: refId,
		source_site: ROUTE,
	});

describe("step 6: relay processor consumes answers to sent wakes", () => {
	it("at start, for an answer stored while no process listened; a native response stays pending", async () => {
		store("a-1", "wake-1");
		store("n-1", "outbox-1");
		const handle = new RelayProcessor(db, SITE, new Map(), null, logger, eventBus()).start(60_000);
		try {
			expect(readExternalWakeSend(db, "wake-1")?.state).toBe("result_received");
			expect(getDurableWork(db, "n-1")?.claim_state).toBe("pending");
		} finally {
			handle.stop();
		}
	});

	it("at start, interrupts an uncertain message turn once with one alert", () => {
		db.run("UPDATE external_wake_sends SET state = 'uncertain' WHERE wake_id = 'wake-1'");
		db.run(
			"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES ('t-1', 'u', 'web', ?, 0, 'x', 'x', 'x', 0)",
			[SITE],
		);
		const handle = new RelayProcessor(db, SITE, new Map(), null, logger, eventBus()).start(60_000);
		try {
			expect(readExternalWakeSend(db, "wake-1")?.state).toBe("interrupted");
			expect(
				db
					.query("SELECT COUNT(*) AS c FROM messages WHERE thread_id = 't-1' AND role = 'alert'")
					.get(),
			).toEqual({ c: 1 });
		} finally {
			handle.stop();
		}
	});

	it("on relay:inbox for a result", async () => {
		const bus = eventBus();
		const handle = new RelayProcessor(db, SITE, new Map(), null, logger, bus).start(60_000);
		try {
			store("a-2", "wake-1");
			bus.emit("relay:inbox", { ref_id: "wake-1", kind: "result" });
			await waitFor(() => readExternalWakeSend(db, "wake-1")?.state === "result_received", {
				message: "answer not consumed",
			});
			expect(getDurableWork(db, "a-2")?.claim_state).toBe("consumed");
		} finally {
			handle.stop();
		}
	});
});

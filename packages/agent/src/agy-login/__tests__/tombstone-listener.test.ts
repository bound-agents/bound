/**
 * Every host sweeps its login copies when the credential is tombstoned
 * (2026-12-29-antigravity-external-turns.md R-ET69).
 */
import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { TypedEventEmitter } from "@bound/shared";
import { AGY_LOGIN_CREDENTIAL_ID, subscribeAgyLoginTombstone } from "../tombstone-listener";

let db: Database;
let bus: TypedEventEmitter;
let fired: number;
let unsubscribe: () => void;

function upsert(id: string, deleted: 0 | 1) {
	const now = new Date().toISOString();
	db.run(
		`INSERT INTO credentials (id, kind, scope_type, scope_id, ciphertext, nonce, key_id, updated_by, created_at, modified_at, deleted)
		 VALUES (?, 'secret', 'provider', 'antigravity', 'c', 'n', 'k', 'site', ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET deleted = excluded.deleted`,
		[id, now, now, deleted],
	);
}

const written = (tableName = "credentials") =>
	bus.emit("changelog:written", { hlc: "h", tableName, siteId: "peer" });

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	bus = new TypedEventEmitter();
	fired = 0;
	unsubscribe = subscribeAgyLoginTombstone({
		db,
		eventBus: bus,
		controller: {
			onCredentialDeleted: async () => {
				fired++;
			},
		},
	});
});

describe("subscribeAgyLoginTombstone", () => {
	it("fires once when the login credential is tombstoned", () => {
		upsert(AGY_LOGIN_CREDENTIAL_ID, 0);
		written();
		expect(fired).toBe(0);
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		expect(fired).toBe(1);
	});

	it("does not fire again on repeat credential writes", () => {
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		written();
		upsert("mcp:linear:oauth", 0);
		written();
		expect(fired).toBe(1);
	});

	it("fires again after a fresh sign-in is tombstoned", () => {
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		upsert(AGY_LOGIN_CREDENTIAL_ID, 0);
		written();
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		expect(fired).toBe(2);
	});

	it("ignores other tables and other credentials", () => {
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written("cluster_config");
		upsert("mcp:linear:oauth", 1);
		expect(fired).toBe(0);
		upsert(AGY_LOGIN_CREDENTIAL_ID, 0);
		upsert("mcp:linear:oauth", 1);
		written();
		expect(fired).toBe(0);
	});

	it("ignores a missing credential", () => {
		written();
		expect(fired).toBe(0);
	});

	it("stops listening after unsubscribe", () => {
		unsubscribe();
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		expect(fired).toBe(0);
	});

	it("reports a failed sweep instead of throwing it", async () => {
		unsubscribe();
		const errors: unknown[] = [];
		subscribeAgyLoginTombstone({
			db,
			eventBus: bus,
			controller: { onCredentialDeleted: () => Promise.reject(new Error("sweep failed")) },
			onError: (e) => errors.push(e),
		});
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		await Promise.resolve();
		await Promise.resolve();
		expect(errors).toHaveLength(1);
	});

	it("sweeps at once when the login was tombstoned before subscribing", () => {
		unsubscribe();
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		let swept = 0;
		subscribeAgyLoginTombstone({
			db,
			eventBus: bus,
			controller: {
				onCredentialDeleted: async () => {
					swept++;
				},
			},
		});
		expect(swept).toBe(1);
		written();
		expect(swept).toBe(1);
	});

	it("retries a failed sweep on the next credentials write", async () => {
		unsubscribe();
		const errors: unknown[] = [];
		let calls = 0;
		subscribeAgyLoginTombstone({
			db,
			eventBus: bus,
			controller: {
				onCredentialDeleted: async () => {
					calls++;
					if (calls === 1) throw new Error("sweep failed");
				},
			},
			onError: (e) => errors.push(e),
		});
		upsert(AGY_LOGIN_CREDENTIAL_ID, 1);
		written();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(errors).toHaveLength(1);
		written();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(calls).toBe(2);
		expect(errors).toHaveLength(1);
		written();
		expect(calls).toBe(2);
	});
});

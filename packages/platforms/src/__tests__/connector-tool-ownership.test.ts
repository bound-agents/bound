import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, softDelete, withTx } from "@bound/core";
import { SYSTEM_TASK_OWNER } from "@bound/shared";
import { connectorHandleId } from "../connector-handle-id.js";
import {
	type ConnectorCaller,
	type ConnectorTaskCancel,
	createConnectorTool,
} from "../connector-tool.js";
import type { PlatformMcpRegistry } from "../mcp-registry.js";

const SITE = "site-a";
const ALICE = "user-alice";
const BOB = "user-bob";
const OPERATOR = "user-operator";

// No local client: attach lists events through the relay stub and skips
// local activation, so the test exercises only the ownership decisions.
const registry = {
	getClient: () => undefined,
	stopSubscription: () => {},
} as unknown as PlatformMcpRegistry;
const remotePlatformRequest = async () => ({
	events: [{ name: "message.received", delivery: ["push"] }],
});

function caller(userId: string, ...extra: string[]): ConnectorCaller {
	return { resolveActing: () => ({ userId, identities: new Set([userId, ...extra]) }) };
}
const alice = caller(ALICE);
const bob = caller(BOB);
const operator = caller(OPERATOR, SYSTEM_TASK_OWNER);
const unresolved: ConnectorCaller = { resolveActing: () => null };

let db: Database;

function run(who: ConnectorCaller | undefined, input: Record<string, unknown>): Promise<string> {
	const base = { registry, db, siteId: SITE, remotePlatformRequest };
	// An agent-facing tool must carry a cancel (#1055); this stub cancels by delete.
	const cancelTask: ConnectorTaskCancel = (taskId, { along }) =>
		withTx(db, () => {
			along();
			softDelete(db, "tasks", taskId, SITE);
		});
	return createConnectorTool(who ? { ...base, caller: who, cancelTask } : base).execute?.(
		input,
	) as Promise<string>;
}

function attach(who: ConnectorCaller | undefined, channel: string): Promise<string> {
	return run(who, {
		action: "attach",
		server_name: "discord",
		event_name: "message.received",
		event_args: { channel_id: channel },
	});
}

function handleIdOf(out: string): string {
	const id = /handle (\S+),/.exec(out)?.[1];
	if (!id) throw new Error(`no handle id in: ${out}`);
	return id;
}

function ownerOf(handleId: string): { owner: string; created: string; threadUser: string } {
	return db
		.query(
			`SELECT t.owner_user_id AS owner, t.created_by AS created, th.user_id AS threadUser
			 FROM connector_handles h JOIN tasks t ON t.id = h.task_id JOIN threads th ON th.id = t.thread_id
			 WHERE h.id = ?`,
		)
		.get(handleId) as { owner: string; created: string; threadUser: string };
}

function liveCount(table: string): number {
	return (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted = 0`).get() as { n: number })
		.n;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

describe("connector attach ownership", () => {
	it("gives a non-operator's subscription that user's identity, never system", async () => {
		const out = await attach(alice, "1");
		expect(out).toStartWith("Attached:");
		const row = ownerOf(handleIdOf(out));
		expect(row.owner).toBe(ALICE);
		expect(row.threadUser).toBe(ALICE);
	});

	it("refuses the attach when the caller's identity cannot be established", async () => {
		const out = await attach(unresolved, "1");
		expect(out).toStartWith("Error:");
		expect(liveCount("tasks")).toBe(0);
		expect(liveCount("threads")).toBe(0);
		expect(liveCount("connector_handles")).toBe(0);
	});

	it("keeps system ownership for operator/system callers and in-process callers", async () => {
		const op = ownerOf(handleIdOf(await attach(operator, "1")));
		expect(op.owner).toBe(SYSTEM_TASK_OWNER);
		expect(op.threadUser).toBe(SYSTEM_TASK_OWNER);
		const internal = ownerOf(handleIdOf(await attach(undefined, "2")));
		expect(internal.owner).toBe(SYSTEM_TASK_OWNER);
	});

	it("lets two users hold the same subscription under distinct handles", async () => {
		const a = handleIdOf(await attach(alice, "1"));
		const bobOut = await attach(bob, "1");
		expect(bobOut).toStartWith("Attached:");
		const b = handleIdOf(bobOut);
		expect(b).not.toBe(a);
		expect(bobOut).not.toContain(a);
		expect(ownerOf(a).owner).toBe(ALICE);
		expect(ownerOf(b).owner).toBe(BOB);
		// A repeat attach by the same user reports only that user's own handle.
		const again = await attach(bob, "1");
		expect(again).toContain(b);
		expect(again).not.toContain(a);
	});

	it("keeps the system handle id unchanged and separate from user handles", async () => {
		const sys = handleIdOf(await attach(operator, "1"));
		expect(sys).toBe(connectorHandleId("discord", "message.received", { channel_id: "1" }));
		const own = await attach(alice, "1");
		expect(own).toStartWith("Attached:");
		expect(own).not.toContain(sys);
	});
});

describe("connector detach and channels ownership", () => {
	it("answers detach of another user's or a system handle exactly like a missing one", async () => {
		const sysHandle = handleIdOf(await attach(operator, "1"));
		const bobHandle = handleIdOf(await attach(bob, "2"));
		const missing = "00000000-0000-0000-0000-000000000000";
		const notFound = (id: string) => `Error: handle '${id}' not found`;
		expect(await run(alice, { action: "detach", handle_id: missing })).toBe(notFound(missing));
		expect(await run(alice, { action: "detach", handle_id: sysHandle })).toBe(notFound(sysHandle));
		expect(await run(alice, { action: "detach", handle_id: bobHandle })).toBe(notFound(bobHandle));
		expect(liveCount("connector_handles")).toBe(2);
	});

	it("lets a user detach their own subscription and the operator detach a system one", async () => {
		const own = handleIdOf(await attach(alice, "1"));
		const sysHandle = handleIdOf(await attach(operator, "2"));
		expect(await run(alice, { action: "detach", handle_id: own })).toStartWith("Detached:");
		expect(await run(operator, { action: "detach", handle_id: sysHandle })).toStartWith(
			"Detached:",
		);
		expect(liveCount("connector_handles")).toBe(0);
	});

	it("refuses an operator's detach of another user's handle the way cancel refuses its task (#891)", async () => {
		const bobHandle = handleIdOf(await attach(bob, "2"));
		expect(await run(operator, { action: "detach", handle_id: bobHandle })).toBe(
			`Error: handle '${bobHandle}' not found`,
		);
		expect(liveCount("connector_handles")).toBe(1);
		expect(liveCount("tasks")).toBe(1);
		// The operator still sees the binding, as before.
		expect(await run(operator, { action: "channels", server_name: "discord" })).toContain(
			bobHandle,
		);
	});

	it("shows a non-operator only their own bindings", async () => {
		const own = handleIdOf(await attach(alice, "1"));
		const other = handleIdOf(await attach(bob, "2"));
		const seen = await run(alice, { action: "channels", server_name: "discord" });
		expect(seen).toContain(own);
		expect(seen).not.toContain(other);
		const all = await run(operator, { action: "channels", server_name: "discord" });
		expect(all).toContain(own);
		expect(all).toContain(other);
	});

	it("refuses to build an agent-facing tool without a cancel (#1055)", () => {
		const ctx = { registry, db, siteId: SITE, caller: alice } as never;
		expect(() => createConnectorTool(ctx)).toThrow(/cancelTask/);
	});

	it("refuses detach when the caller's identity cannot be established", async () => {
		const own = handleIdOf(await attach(alice, "1"));
		expect(await run(unresolved, { action: "detach", handle_id: own })).toStartWith("Error:");
		expect(liveCount("connector_handles")).toBe(1);
	});
});

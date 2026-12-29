import Database from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema, insertRow } from "@bound/core";
import type { PlatformMcpRegistry } from "@bound/platforms";
import { SYSTEM_TASK_OWNER } from "@bound/shared";
import { createThreadConnectorTools } from "../platform-tools";

const SITE = "site-a";
const OPERATOR = "user-operator";
const ALICE = "user-alice";

const registry = {
	getClient: () => undefined,
	stopSubscription: () => {},
} as unknown as PlatformMcpRegistry;
const remotePlatformRequest = async () => ({
	events: [{ name: "message.received", delivery: ["push"] }],
});

let db: Database;

function seedThread(id: string, userId: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: userId,
			interface: "web",
			host_origin: SITE,
			color: 0,
			title: id,
			created_at: now,
			last_message_at: now,
			modified_at: now,
			deleted: 0,
		},
		SITE,
	);
}

async function attachFrom(threadId: string, channel: string): Promise<string> {
	const tools = createThreadConnectorTools(
		{ registry, db, siteId: SITE, remotePlatformRequest, cancelTask: () => {} },
		OPERATOR,
	);
	return (await tools(threadId).execute?.({
		action: "attach",
		server_name: "discord",
		event_name: "message.received",
		event_args: { channel_id: channel },
	})) as string;
}

function latestTaskOwner(): string | undefined {
	return (
		db.query("SELECT owner_user_id FROM tasks ORDER BY rowid DESC LIMIT 1").get() as {
			owner_user_id: string;
		} | null
	)?.owner_user_id;
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
});

describe("createThreadConnectorTools", () => {
	it("binds a non-operator thread's attach to that user", async () => {
		seedThread("t-alice", ALICE);
		expect(await attachFrom("t-alice", "1")).toStartWith("Attached:");
		expect(latestTaskOwner()).toBe(ALICE);
	});

	it("keeps system ownership for operator and system threads", async () => {
		seedThread("t-op", OPERATOR);
		seedThread("t-sys", SYSTEM_TASK_OWNER);
		await attachFrom("t-op", "1");
		expect(latestTaskOwner()).toBe(SYSTEM_TASK_OWNER);
		await attachFrom("t-sys", "2");
		expect(latestTaskOwner()).toBe(SYSTEM_TASK_OWNER);
	});

	it("refuses attach from a thread with no live owner", async () => {
		expect(await attachFrom("t-missing", "1")).toStartWith("Error:");
		expect(latestTaskOwner()).toBeUndefined();
	});
});

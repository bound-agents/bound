import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import {
	applySchema,
	findAuxSeedSatellitePrincipal,
	insertDurableWork,
	insertRow,
} from "@bound/core";
import type { Task } from "@bound/shared";
import { listThreadSatellites } from "../delegation";
import { foldEventWakeup } from "../event-payload";
import { routeClientToolCall } from "../satellite-routing";
import { taskWakeupAttributes } from "../task-wakeup";
import { createAuxTool } from "../tools/auxiliary";
import type { ToolContext } from "../types";

/**
 * #1110: a connector thread attached by the operator is owned by `system`.
 * Its satellites follow the platform-verified sender of the batch being
 * handled, mapped through `users.platform_ids`, never the thread owner.
 */

const LOCAL = "site-hub";
const MSI = "site-msi";
const KARA = "user-kara";
const BOB = "user-bob";
const OPERATOR = "user-operator";
const THREAD = "discord-thread";
let db: Database;
let seq = 0;

function at(offsetMs = 0): string {
	return new Date(Date.UTC(2027, 0, 1, 4, 50, 0) + offsetMs).toISOString();
}

function seedUser(id: string, platforms: Record<string, string> | null): void {
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, ?, ?, ?, ?, 0)",
		[id, id, platforms ? JSON.stringify(platforms) : null, at(), at()],
	);
}

function seedThread(id: string, userId: string, parent: string | null = null): void {
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted, parent_thread_id) VALUES (?, ?, ?, ?, 0, ?, ?, ?, 0, ?)",
		[id, userId, parent ? "aux" : "web", LOCAL, at(), at(), at(), parent],
	);
}

function seedConnectorThread(): void {
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'system', 'platform', ?, 0, ?, ?, ?, 0)",
		[THREAD, LOCAL, at(), at(), at()],
	);
	db.run(
		"INSERT INTO tasks (id, type, status, trigger_spec, created_at, modified_at, deleted, thread_id, owner_user_id, allow_fallback) VALUES ('task-1', 'event', 'pending', 'connector:event:h1', ?, ?, 0, ?, 'system', 0)",
		[at(), at(), THREAD],
	);
	db.run(
		"INSERT INTO connector_handles (id, server_name, event_name, event_args, delivery_mode, task_id, created_at, deleted, modified_at) VALUES ('h1', 'discord', 'message.received', '{}', 'push', 'task-1', ?, 0, ?)",
		[at(), at()],
	);
}

function seedSatellite(threadId: string, ref: string): void {
	const now = new Date().toISOString();
	insertRow(
		db,
		"client_sessions",
		{
			id: `${ref}::${threadId}`,
			connection_id: `${ref}-conn`,
			thread_id: threadId,
			site_id: MSI,
			client_tools: "[]",
			satellite_ref: ref,
			satellite_meta: null,
			created_at: now,
			modified_at: now,
			deleted: 0,
		},
		MSI,
	);
}

function message(role: string, metadata: object | null, threadId = THREAD): void {
	seq++;
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata) VALUES (?, ?, ?, 'x', ?, ?, ?, 0, ?)",
		[
			`m${seq}`,
			threadId,
			role,
			at(seq * 1000),
			at(seq * 1000),
			LOCAL,
			metadata ? JSON.stringify(metadata) : null,
		],
	);
}

/** The scheduler's wakeup for a folded batch from `senders`. */
function wakeup(...senders: string[]): void {
	message("developer", {
		source: "scheduler",
		task_id: "task-1",
		connector_senders: senders.map((id) => ({ platform: "discord", id })),
	});
}

function pendingEvent(authorId: string | null): void {
	seq++;
	insertDurableWork(db, {
		id: `intake-${seq}`,
		target_site_id: LOCAL,
		kind: "connector_intake",
		payload: JSON.stringify([
			authorId ? { author: { id: authorId }, content: "hi" } : { content: "?" },
		]),
		idempotency_key: `connector_intake:h1:evt-${seq}`,
		ref_id: THREAD,
		source_site: LOCAL,
		received_at: at(seq * 1000),
	});
}

const refs = (threadIds: string[]) => listThreadSatellites(db, threadIds, LOCAL).map((s) => s.ref);
const route = (threadIds: string[], target: string) =>
	routeClientToolCall(db, {
		threadIds,
		localSiteId: LOCAL,
		toolName: "boundless_read",
		args: { target, path: "a" },
	}).kind;

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	seq = 0;
	const now = new Date().toISOString();
	insertRow(
		db,
		"hosts",
		{
			site_id: MSI,
			host_name: "MSI",
			online_at: now,
			modified_at: now,
			deleted: 0,
			work_spool_capable: 1,
		} as never,
		MSI,
	);
	seedUser(KARA, { discord: "kara-discord" });
	seedUser(BOB, { discord: "bob-discord" });
	// The executing host's operator is yet another user with no satellites here.
	seedUser(OPERATOR, null);
	seedThread("kara-tui", KARA);
	seedThread("bob-tui", BOB);
	seedThread("system-sched", "system");
	seedConnectorThread();
	seedSatellite("kara-tui", "GitHub@MSI");
	seedSatellite("kara-tui", "projects@MSI");
	seedSatellite("bob-tui", "bobs@MSI");
	seedSatellite("system-sched", "bound@MSI");
});

describe("connector thread satellites follow the batch sender (#1110)", () => {
	it("a mapped DM sender reaches their own satellites from a system-owned thread", () => {
		wakeup("kara-discord");
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(route([THREAD], "GitHub@MSI")).toBe("remote");
		// A system-owned satellite is not the sender's.
		expect(route([THREAD], "bound@MSI")).toBe("error");
	});

	it("an aux thread uses its parent connector thread's sender", () => {
		wakeup("kara-discord");
		seedThread("aux-1", "system", THREAD);
		expect(refs(["aux-1", THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(refs(["aux-1"])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(route(["aux-1", THREAD], "projects@MSI")).toBe("remote");
	});

	/** Background-invoke an errand from `parent` through the aux tool; returns the aux thread id. */
	async function invokeBackground(parent: string): Promise<string> {
		const ctx = {
			db,
			siteId: LOCAL,
			threadId: parent,
			eventBus: { on: () => {}, off: () => {}, emit: () => {}, once: () => {} },
			logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
		} as unknown as ToolContext;
		const execute = createAuxTool(ctx).execute;
		if (!execute) throw new Error("aux tool has no execute");
		if (!db.query("SELECT 1 FROM agents WHERE name = 'helper'").get()) {
			await execute({ action: "define", name: "helper", persona: "test" });
		}
		const before = new Set(
			(
				db.query("SELECT id FROM threads WHERE parent_thread_id = ?").all(parent) as Array<{
					id: string;
				}>
			).map((r) => r.id),
		);
		await execute(
			{ action: "invoke", name: "helper", instructions: "go", background: true },
			`call-${++seq}`,
		);
		const rows = db
			.query("SELECT id FROM threads WHERE parent_thread_id = ?")
			.all(parent) as Array<{
			id: string;
		}>;
		const id = rows.map((r) => r.id).find((r) => !before.has(r));
		if (!id) throw new Error("no aux thread created");
		return id;
	}

	it("a guild member's background errand keeps no satellites after the owner writes next", async () => {
		wakeup("guild-member");
		const aux = await invokeBackground(THREAD);
		expect(findAuxSeedSatellitePrincipal(db, aux)).toEqual({ userId: null });
		message("assistant", null);
		// The owner's DM arrives, first waiting to be folded, then folded.
		pendingEvent("kara-discord");
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(refs([aux, THREAD])).toEqual([]);
		expect(refs([aux])).toEqual([]);
		wakeup("kara-discord");
		expect(refs([aux, THREAD])).toEqual([]);
		expect(route([aux, THREAD], "GitHub@MSI")).toBe("error");
	});

	it("the owner's background errand keeps the owner's satellites after another sender posts", async () => {
		wakeup("kara-discord");
		const aux = await invokeBackground(THREAD);
		expect(findAuxSeedSatellitePrincipal(db, aux)).toEqual({ userId: KARA });
		message("assistant", null);
		expect(refs([THREAD])).toEqual([]);
		expect(refs([aux, THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		wakeup("bob-discord");
		pendingEvent("guild-member");
		expect(refs([aux, THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(route([aux, THREAD], "projects@MSI")).toBe("remote");
		expect(route([aux, THREAD], "bobs@MSI")).toBe("error");
	});

	it("a nested errand inherits its aux parent's pin", async () => {
		wakeup("kara-discord");
		const aux = await invokeBackground(THREAD);
		message("assistant", null);
		wakeup("guild-member");
		const nested = await invokeBackground(aux);
		expect(findAuxSeedSatellitePrincipal(db, nested)).toEqual({ userId: KARA });
		expect(refs([nested, aux])).toEqual(["GitHub@MSI", "projects@MSI"]);
	});

	it("a seed written before the pin follows the parent's current batch", () => {
		wakeup("kara-discord");
		seedThread("aux-legacy", "system", THREAD);
		message("user", { sender_role: "main" }, "aux-legacy");
		expect(findAuxSeedSatellitePrincipal(db, "aux-legacy")).toBeNull();
		expect(refs(["aux-legacy", THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
	});

	it("an unmapped sender sees and reaches no satellite, not even system-owned ones", () => {
		wakeup("guild-member");
		expect(refs([THREAD])).toEqual([]);
		expect(route([THREAD], "GitHub@MSI")).toBe("error");
		expect(route([THREAD], "bound@MSI")).toBe("error");
	});

	it("a different mapped user reaches only their own satellites", () => {
		wakeup("bob-discord");
		expect(refs([THREAD])).toEqual(["bobs@MSI"]);
		expect(route([THREAD], "GitHub@MSI")).toBe("error");
	});

	it("a batch with mixed senders gains no access", () => {
		wakeup("kara-discord", "bob-discord");
		expect(refs([THREAD])).toEqual([]);
		wakeup("kara-discord", "guild-member");
		expect(refs([THREAD])).toEqual([]);
		// One sender repeated is still one sender.
		wakeup("kara-discord", "kara-discord");
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
	});

	it("an event with no author counts as an unmapped sender", () => {
		wakeup("kara-discord", "");
		expect(refs([THREAD])).toEqual([]);
	});

	it("events still waiting to be folded count toward the batch", () => {
		// Before the first fold: only the pending events decide.
		pendingEvent("kara-discord");
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		pendingEvent("bob-discord");
		expect(refs([THREAD])).toEqual([]);
	});

	it("a pending event from another sender revokes the last batch's access", () => {
		wakeup("kara-discord");
		pendingEvent(null);
		expect(refs([THREAD])).toEqual([]);
	});

	it("only the latest wakeup counts, not earlier firings", () => {
		wakeup("bob-discord");
		message("assistant", null);
		wakeup("kara-discord");
		message("tool_call", null);
		message("tool_result", null);
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
	});

	it("a wakeup that folded no connector event grants nothing", () => {
		wakeup("kara-discord");
		message("assistant", null);
		message("developer", { source: "scheduler", task_id: "task-1" });
		expect(refs([THREAD])).toEqual([]);
	});

	it("events relayed to the hub count from their messages since the last reply", () => {
		const relayed = (id: string) =>
			message("developer", { connector_senders: [{ platform: "discord", id }] });
		relayed("bob-discord");
		message("assistant", null);
		relayed("kara-discord");
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		relayed("kara-discord");
		message("tool_call", null);
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
		relayed("bob-discord");
		expect(refs([THREAD])).toEqual([]);
	});

	it("a sender whose platform id two users share is not identified", () => {
		seedUser("user-dup", { discord: "kara-discord" });
		wakeup("kara-discord");
		expect(refs([THREAD])).toEqual([]);
	});

	it("a thread with no batch yet grants nothing", () => {
		expect(refs([THREAD])).toEqual([]);
	});

	it("leaves user-owned threads on their owner's satellites", () => {
		expect(refs(["kara-tui"])).toEqual(["GitHub@MSI", "projects@MSI"]);
		expect(refs(["system-sched"])).toEqual(["bound@MSI"]);
	});
});

describe("the event fold records its batch's senders (#1110)", () => {
	const task = {
		id: "task-1",
		type: "event",
		trigger_spec: "connector:event:h1",
		payload: null,
		thread_id: THREAD,
		run_count: 0,
		last_run_at: null,
		consecutive_failures: 0,
	} as unknown as Task;
	const fold = () =>
		foldEventWakeup(db, task, LOCAL, {
			messageId: `wake-${++seq}`,
			threadId: THREAD,
			attrs: taskWakeupAttributes(task, at(seq * 1000)),
			createdAt: at(seq * 1000),
			budgetTokens: 100_000,
		});

	it("stamps connector_senders on the wakeup and keeps access after the events are consumed", () => {
		pendingEvent("kara-discord");
		const folded = fold();
		expect(folded.connectorSenders).toEqual([{ platform: "discord", id: "kara-discord" }]);
		const meta = JSON.parse(
			(
				db.query("SELECT metadata FROM messages WHERE id = ?").get(`wake-${seq}`) as {
					metadata: string;
				}
			).metadata,
		);
		expect(meta).toMatchObject({
			source: "scheduler",
			connector_senders: [{ platform: "discord", id: "kara-discord" }],
		});
		expect(refs([THREAD])).toEqual(["GitHub@MSI", "projects@MSI"]);
	});

	it("a folded batch from two senders grants nothing", () => {
		pendingEvent("kara-discord");
		pendingEvent("bob-discord");
		expect(fold().connectorSenders).toHaveLength(2);
		expect(refs([THREAD])).toEqual([]);
	});
});

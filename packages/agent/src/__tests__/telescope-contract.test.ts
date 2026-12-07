/**
 * #483 / #482 end-to-end contract tests over real cold assembly.
 *
 * Pre-fix: Stage 1 silently amputated rows beyond the 100,000-row load cap
 * (no marker, no debug count), debug tier detail existed only when the middle
 * tier fired, and the ancient/middle hints pointed at 200-char previews of the
 * newest 50 rows, so a discovery hundreds of messages back had no locator that
 * resolved to its retained source.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, it } from "bun:test";
import { applySchema } from "@bound/core";
import { assembleContext } from "../context-assembly";

const THREAD = "thread-telescope";
let db: Database;

function ts(i: number): string {
	return new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
}

function insert(
	id: string,
	role: string,
	content: string,
	i: number,
	toolName: string | null = null,
) {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 0)",
		[id, THREAD, role, content, toolName, ts(i), ts(i)],
	);
}

beforeEach(() => {
	db = new Database(":memory:");
	applySchema(db);
	const now = ts(0);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES ('u1', 'Kara', NULL, ?, ?, 0)",
		[now, now],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, created_at, last_message_at, modified_at, deleted) VALUES (?, 'u1', 'web', 'local', 0, ?, ?, ?, 0)",
		[THREAD, now, now, now],
	);
});

/** A long tool-heavy run with a critical discovery hundreds of messages back. */
function seedLongRun(cycles: number): string {
	let i = 1;
	insert("u-start", "user", "Investigate the outage.", i++);
	let discoveryId = "";
	for (let c = 0; c < cycles; c++) {
		const callId = `call-${c}`;
		insert(
			`tc-${String(c).padStart(4, "0")}-aaaaaaaa`,
			"tool_call",
			JSON.stringify([
				{ type: "tool_use", id: callId, name: "bash", input: { command: `probe ${c}` } },
			]),
			i++,
		);
		const body =
			c === 5
				? "Exit code: 0\nROOT CAUSE: the hub's DNS record expired\tsee runbook\n"
				: `Exit code: 0\nprobe ${c} ok ${"x".repeat(600)}`;
		const id = `tr-${String(c).padStart(4, "0")}-bbbbbbbb`;
		if (c === 5) discoveryId = id;
		insert(id, "tool_result", body, i++, callId);
		if (c % 50 === 0) insert(`dev-${c}`, "alert", `provider hiccup ${c}`, i++);
	}
	insert("u-final", "user", "What was the root cause?", i++);
	return discoveryId;
}

describe("#483 reduction report is present on every cold turn", () => {
	it("under target: reason 'under-target', no tiers, retrieval counted", () => {
		insert("m1", "user", "hi", 1);
		insert("m2", "assistant", "hello", 2);
		const r = assembleContext({ db, threadId: THREAD, userId: "u1", contextWindow: 200_000 });
		expect(r.debug.reduction).toMatchObject({
			path: "cold",
			reason: "under-target",
			retrievedRows: 2,
			retrievalCapOmitted: 0,
			exceptions: [],
		});
	});

	it("load-cap omission is visible in the prompt and debug, distinct from tiering and noHistory", () => {
		for (let i = 1; i <= 10; i++) insert(`m${i}`, i % 2 ? "user" : "assistant", `msg ${i}`, i);
		const r = assembleContext({
			db,
			threadId: THREAD,
			userId: "u1",
			contextWindow: 200_000,
			historyLoadCap: 4,
		});
		expect(r.debug.reduction).toMatchObject({
			reason: "under-target",
			retrievedRows: 4,
			retrievalCapOmitted: 6,
		});
		const note = r.messages.find(
			(m) => typeof m.content === "string" && m.content.includes("exceeded the history load cap"),
		);
		expect(note?.role).toBe("developer");
		expect(String(note?.content)).toContain("6 older messages");
	});

	it("noHistory is reported as its own reason", () => {
		insert("m1", "user", "hi", 1);
		const r = assembleContext({ db, threadId: THREAD, userId: "u1", noHistory: true });
		expect(r.debug.reduction?.reason).toBe("no-history");
		expect(r.debug.reduction?.retrievalCapOmitted).toBe(0);
	});
});

describe("#482 a discovery hundreds of messages back is recoverable from the prompt's locators", () => {
	it("tiered cold assembly partitions exactly and the locator resolves to the exact retained bytes", () => {
		const discoveryId = seedLongRun(300);
		const r = assembleContext({
			db,
			threadId: THREAD,
			userId: "u1",
			contextWindow: 40_000,
			maxOutputTokens: 4_000,
		});
		const red = r.debug.reduction;
		expect(red?.reason).toBe("tiered");
		expect(red?.summaryState).toContain("absent");
		const tiers = red?.tiers;
		expect(tiers).toBeDefined();
		expect(tiers && tiers.ancientDropped + tiers.middleFolded + tiers.recentKept).toBeGreaterThan(
			600,
		);

		const text = r.messages
			.filter((m) => m.role === "developer")
			.map((m) => String(m.content))
			.join("\n");
		// The discovery is older than the newest 50 rows: either the middle
		// digest carries its locator, or the ancient marker names a range and a
		// paging query that reaches it.
		const prefix = discoveryId.slice(0, 8);
		const direct = text.includes(`{m:${prefix}}`);
		const pageQuery = text.match(
			/query "(SELECT id, role, created_at, length\(content\)[^"]+)"/,
		)?.[1];
		expect(direct || pageQuery !== undefined).toBe(true);

		let resolvedId = direct ? null : discoveryId;
		if (!direct && pageQuery) {
			// Page through the listing until the discovery row appears.
			for (let offset = 0; offset < 2_000 && !resolvedId; offset += 100) {
				const page = db.query(pageQuery.replace("OFFSET 0", `OFFSET ${offset}`)).all() as Array<{
					id: string;
				}>;
				if (page.length === 0) break;
				resolvedId = page.find((p) => p.id === discoveryId)?.id ?? null;
			}
		}
		const readQuery = text.match(/query "(SELECT substr\(content, 1, 4000\)[^"]+)"/)?.[1];
		expect(readQuery).toBeDefined();
		const got = db
			.query(
				(readQuery as string).replace("<prefix>", resolvedId ? resolvedId.slice(0, 8) : prefix),
			)
			.get() as Record<string, string>;
		expect(Object.values(got)[0]).toBe(
			"Exit code: 0\nROOT CAUSE: the hub's DNS record expired\tsee runbook\n",
		);
	}, 60_000);
});

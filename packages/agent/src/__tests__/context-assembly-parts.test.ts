/** #1088 (R-ET78, R-ET79): the assembled context split into its parts. */
import Database from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { applyMetricsSchema, applySchema } from "@bound/core";
import { assembleContext, frozenClock } from "../context-assembly";
import { redactMessage } from "../redaction";

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const THREAD = "thread-parts";
const USER = "user-parts";
const SITE = "site-parts";
const FROZEN = "<git-context>frozen</git-context>";

let openDbs: Database[] = [];
afterEach(() => {
	for (const db of openDbs) db.close();
	openDbs = [];
});

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

function seed(summary: string | null = null): Database {
	const db = new Database(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	openDbs.push(db);
	db.run(
		"INSERT INTO users (id, display_name, platform_ids, first_seen_at, modified_at, deleted) VALUES (?, 'P', NULL, ?, ?, 0)",
		[USER, iso(-86_400_000), iso(-86_400_000)],
	);
	db.run(
		"INSERT INTO threads (id, user_id, interface, host_origin, color, title, summary, summary_through, created_at, last_message_at, modified_at, deleted) VALUES (?, ?, 'web', 'local', 0, 'P', ?, ?, ?, ?, ?, 0)",
		[THREAD, USER, summary, summary ? iso(-3_000_000) : null, iso(-86_400_000), iso(0), iso(0)],
	);
	return db;
}

function insert(db: Database, id: string, role: string, content: string, offsetMs: number): void {
	db.run(
		"INSERT INTO messages (id, thread_id, role, content, model_id, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, 'local', 0)",
		[id, THREAD, role, content, iso(offsetMs), iso(offsetMs)],
	);
}

function assemble(db: Database, extra: Partial<Parameters<typeof assembleContext>[0]> = {}) {
	return assembleContext({
		db,
		threadId: THREAD,
		userId: USER,
		currentModel: "opus",
		hostName: "parts-host",
		siteId: SITE,
		clock: frozenClock(NOW),
		systemPromptAddition: "ADDITION",
		frozenSessionPrompt: FROZEN,
		systemPromptSuffix: "SUFFIX",
		withParts: true,
		projectInstructionsOrigin: { satellite: "bound@host", directory: "/w/repo" },
		...extra,
	});
}

describe("assembled context parts (#1088)", () => {
	it("is absent unless asked for, and never changes the sent bytes", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		const plain = assemble(db, { withParts: false });
		const parted = assemble(db);
		expect(plain.parts).toBeUndefined();
		expect(parted.systemPrompt).toBe(plain.systemPrompt);
		expect(JSON.stringify(parted.messages)).toBe(JSON.stringify(plain.messages));
	});

	it("rebuilds the system prompt and messages from the parts", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		insert(db, "m2", "assistant", "hi", -50_000);
		const result = assemble(db);
		const parts = result.parts;
		if (!parts) throw new Error("parts missing");
		const identityBase = parts.identity.slice(0, -"\n\nSUFFIX".length);
		expect(parts.identity.endsWith("\n\nSUFFIX")).toBe(true);
		expect(result.systemPrompt).toBe([identityBase, parts.stable, FROZEN, "SUFFIX"].join("\n\n"));
		expect(parts.stable).toContain('<volatile-context half="stable"');
		expect(parts.project).toEqual({ text: FROZEN, satellite: "bound@host", directory: "/w/repo" });
		expect([...parts.history, { role: "developer", content: parts.varying }]).toEqual(
			result.messages,
		);
		expect(parts.historySources.map((s) => [s.id, s.use])).toEqual([
			["m1", "message"],
			["m2", "message"],
		]);
	});

	it("names purged rows and the purge record", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		insert(db, "m2", "assistant", "secret", -50_000);
		insert(db, "p1", "purge", JSON.stringify({ target_ids: ["m2"], summary: "gone" }), -40_000);
		const uses = assemble(db).parts?.historySources.map((s) => [s.id, s.use]);
		expect(uses).toEqual([
			["m1", "message"],
			["m2", "purged"],
			["p1", "purge-record"],
		]);
	});

	it("names rows truncation left to the summary", () => {
		const db = seed("A summary of older messages.");
		for (let i = 0; i < 40; i++) {
			insert(
				db,
				`old-${i}`,
				i % 2 ? "assistant" : "user",
				`${"word ".repeat(400)}${i}`,
				-5e6 + i * 1000,
			);
		}
		insert(db, "last", "user", "latest", -1000);
		const result = assemble(db, { truncationTargetTokens: 14_000 });
		const parts = result.parts;
		const byId = new Map(parts?.historySources.map((s) => [s.id, s.use]));
		const digest = String(
			result.messages.find((m) => String(m.content).startsWith("[Compressed history"))?.content ??
				"",
		);
		// A row is folded exactly when the digest names it; the rest left only the summary.
		for (let i = 0; i < 40; i++) {
			const id = `old-${i}`;
			const use = byId.get(id);
			if (use === "message") continue;
			expect(use).toBe(digest.includes(`{m:${id}}`) ? "folded" : "not-shown");
		}
		expect(byId.get("last")).toBe("message");
		expect(parts?.historySources).toHaveLength(41);
	});

	it("changes a row's hash when it is redacted", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		insert(db, "m2", "assistant", "secret", -50_000);
		const before = assemble(db).parts?.historySources.find((s) => s.id === "m2")?.contentHash;
		expect(redactMessage(db, "m2", SITE).ok).toBe(true);
		const after = assemble(db).parts?.historySources.find((s) => s.id === "m2")?.contentHash;
		expect(before).toMatch(/^[0-9a-f]{16}$/);
		expect(after).toBeDefined();
		expect(after).not.toBe(before);
	});

	it("keeps the stable part without an envelope on a no-history run", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		const result = assemble(db, { noHistory: true });
		const parts = result.parts;
		if (!parts) throw new Error("parts missing");
		expect(parts.stable.length).toBeGreaterThan(0);
		expect(parts.stable.startsWith("<volatile-context")).toBe(false);
		const identityBase = parts.identity.slice(0, -"\n\nSUFFIX".length);
		expect(result.systemPrompt).toBe([identityBase, parts.stable, FROZEN, "SUFFIX"].join("\n\n"));
		expect(parts.historySources).toEqual([]);
		expect(parts.history).toEqual([]);
	});

	it("names rows folded into the middle digest and the pinned errand", () => {
		const db = seed();
		db.run("UPDATE threads SET agent_id = 'agent-1' WHERE id = ?", [THREAD]);
		const errand = `${"Step: read, check, report. ".repeat(150)}FINAL`;
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, created_at, modified_at, host_origin, deleted, metadata) VALUES ('errand-1', ?, 'user', ?, ?, ?, 'local', 0, ?)",
			[THREAD, errand, iso(-9e6), iso(-9e6), JSON.stringify({ sender_role: "main" })],
		);
		for (let c = 0; c < 300; c++) {
			const id = `call-${c}`;
			const pad = String(c).padStart(4, "0");
			insert(
				db,
				`tc-${pad}`,
				"tool_call",
				JSON.stringify([{ type: "tool_use", id, name: "bash", input: { command: `probe ${c}` } }]),
				-8e6 + c * 2000,
			);
			db.run(
				"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES (?, ?, 'tool_result', ?, ?, ?, ?, 'local', 0)",
				[
					`tr-${pad}`,
					THREAD,
					`Exit code: 0\nprobe ${c} ok ${"x".repeat(600)}`,
					id,
					iso(-8e6 + c * 2000 + 1000),
					iso(-8e6 + c * 2000 + 1000),
				],
			);
		}
		const result = assemble(db, { contextWindow: 16_000, maxOutputTokens: 4_000 });
		expect(result.debug.reduction?.reason).toBe("tiered");
		const pin = result.messages.find((m) => String(m.content).startsWith("[Errand pinned"));
		expect(String(pin?.content)).toContain("FINAL");
		const byId = new Map(result.parts?.historySources.map((s) => [s.id, s.use]));
		expect(byId.get("errand-1")).toBe("message");
		const digest = String(
			result.messages.find((m) => String(m.content).startsWith("[Compressed history"))?.content,
		);
		const folded = [...byId].filter(([, use]) => use === "folded").map(([id]) => id);
		expect(folded.length).toBeGreaterThan(0);
		// The newest folded call is named by its locator in the digest.
		const newest =
			folded
				.filter((id) => id.startsWith("tc-"))
				.sort()
				.at(-1) ?? "";
		expect(digest).toContain(`{m:${newest.slice(0, 8)}`);
		for (const [id, use] of byId) {
			if (use === "not-shown") expect(digest).not.toContain(`{m:${id}}`);
		}
	});

	it("names wakeup rows merged into one row", () => {
		const db = seed();
		insert(db, "m1", "user", "hello", -60_000);
		insert(db, "wh", "developer", "[Task wakeup] Scheduled cron task t triggered.", -50_000);
		insert(
			db,
			"wc",
			"tool_call",
			JSON.stringify([{ type: "tool_use", id: "rt-1", name: "retrieve_task", input: {} }]),
			-49_000,
		);
		db.run(
			"INSERT INTO messages (id, thread_id, role, content, tool_name, created_at, modified_at, host_origin, deleted) VALUES ('wr', ?, 'tool_result', 'PAYLOAD-TEXT', 'rt-1', ?, ?, 'local', 0)",
			[THREAD, iso(-48_000), iso(-48_000)],
		);
		const result = assemble(db);
		expect(JSON.stringify(result.messages)).toContain("PAYLOAD-TEXT");
		const uses = result.parts?.historySources.map((s) => [s.id, s.use]);
		expect(uses).toEqual([
			["m1", "message"],
			["wh", "message"],
			["wc", "not-shown"],
			["wr", "folded"],
		]);
	});
});

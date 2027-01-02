/** #1085 cutover slice 3: the session sweep at each guest boot (R-ET112, R-ET114). */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyMetricsSchema,
	applySchema,
	createDatabase,
	findMessageById,
	insertRow,
	softDelete,
	updateRow,
} from "@bound/core";
import { agyLayerPaths, agyListThreadLayersScript } from "../../agy-guest/namespace";
import { hashStoredRow } from "../../context-assembly";
import { hashRepeatedText } from "../../external-wake-checks";
import { type AgyBootSweepGuest, sweepAgySessionsAtBoot } from "../boot-sweep";
import type { AgySessionLedger } from "../ledger";
import { AgySessionStore } from "../store";

const SITE = "here";
const NOW = "2027-01-02T00:00:00.000Z";

let db: Database;

function thread(id: string): void {
	insertRow(
		db,
		"threads",
		{
			id,
			user_id: "u",
			interface: "web",
			host_origin: SITE,
			color: 0,
			title: "T",
			summary: null,
			summary_through: null,
			created_at: NOW,
			last_message_at: NOW,
			modified_at: NOW,
			deleted: 0,
		} as never,
		SITE,
	);
}

function message(id: string, threadId: string, content = "hello", role = "user"): void {
	insertRow(
		db,
		"messages",
		{
			id,
			thread_id: threadId,
			role,
			content,
			created_at: NOW,
			modified_at: NOW,
			host_origin: SITE,
			deleted: 0,
		} as never,
		SITE,
	);
}

function memory(id: string, value = "PINNED"): void {
	insertRow(
		db,
		"semantic_memory",
		{
			id,
			key: `k-${id}`,
			value,
			source: "t",
			tier: "pinned",
			created_at: NOW,
			modified_at: NOW,
			deleted: 0,
		} as never,
		SITE,
	);
}

let turnSeq = 0;
function sessionTurn(threadId: string, sessionId: string, host = SITE): void {
	db.run(
		"INSERT INTO turns (id, thread_id, model_id, tokens_in, tokens_out, created_at, host_origin, session_id, deleted) VALUES (?, ?, 'm', 0, 0, ?, ?, ?, 0)",
		[`turn-${++turnSeq}`, threadId, NOW, host, sessionId],
	);
}

const hashOf = (id: string): string => {
	const row = findMessageById(db, id);
	if (!row) throw new Error(`no message ${id}`);
	return hashStoredRow(row);
};

/** A ledger that holds `m-1` as stored now and repeats `memory:mem-1` as stored now. */
function ledger(sessionId: string, over: Partial<AgySessionLedger> = {}): AgySessionLedger {
	return {
		sessionId,
		messages: [{ id: "m-1", contentHash: hashOf("m-1") }],
		purgeRecords: [],
		repeated: ["memory:mem-1"],
		repeatedHashes: { "memory:mem-1": { value: hashRepeatedText("PINNED") } },
		credentialId: "c",
		fileReadScope: "s",
		identityHash: "i",
		...over,
	};
}

interface Layer {
	ledgers: Map<string, AgySessionLedger | null>;
	files: Set<string>;
}

function setup(fail: { list?: string; remove?: string } = {}) {
	const layers = new Map<string, Layer>();
	const ends: Array<[string, boolean]> = [];
	const deleted: string[] = [];
	const warnings: Array<{ threadId: unknown; error: unknown }> = [];
	const guest: AgyBootSweepGuest = {
		listThreadLayers: async () => [...layers.keys()].sort(),
		endNamespace: async (runId, o) => {
			ends.push([runId, o.deleteLayer]);
			layers.delete(runId);
		},
		layerPaths: () => {
			throw new Error("not in this test");
		},
		exec: async () => {
			throw new Error("not in this test");
		},
	};
	const layer = (threadId: string): Layer => {
		let l = layers.get(threadId);
		if (!l) {
			l = { ledgers: new Map(), files: new Set() };
			layers.set(threadId, l);
		}
		return l;
	};
	/** A session with its database and, unless `null` is given as `withLedger: false`, its ledger. */
	const put = (
		threadId: string,
		sessionId: string,
		l: AgySessionLedger | null | "none" = ledger(sessionId),
	) => {
		const at = layer(threadId);
		at.files.add(sessionId);
		if (l !== "none") at.ledgers.set(sessionId, l);
	};
	const sweep = () =>
		sweepAgySessionsAtBoot(db, guest, SITE, {
			logger: {
				info: () => {},
				warn: (_msg, ctx) => {
					const c = ctx as { threadId: unknown; error: unknown };
					warnings.push({ threadId: c.threadId, error: c.error });
				},
			},
			createStore: (threadId) => ({
				listLedgers: async () =>
					[...layer(threadId).ledgers].map(([sessionId, l]) => ({ sessionId, ledger: l })),
				listSessionFiles: async () => {
					if (fail.list === threadId) throw new Error("listing the sessions failed");
					return [...layer(threadId).files].sort();
				},
				deleteSession: async (id) => {
					if (fail.remove === threadId) throw new Error("deleting the session failed");
					deleted.push(`${threadId}/${id}`);
					layer(threadId).ledgers.delete(id);
					layer(threadId).files.delete(id);
				},
			}),
		});
	return { layers, ends, deleted, warnings, put, layer, sweep };
}

beforeEach(() => {
	db = createDatabase(":memory:");
	applySchema(db);
	applyMetricsSchema(db);
	thread("t-1");
	thread("t-2");
	message("m-1", "t-1");
	message("m-2", "t-1");
	memory("mem-1");
	sessionTurn("t-1", "s-keep");
});

afterEach(() => {
	db.close();
});

describe("sweepAgySessionsAtBoot (R-ET112, R-ET114)", () => {
	it("keeps a named session whose ledger still matches every row it holds", async () => {
		const t = setup();
		t.put("t-1", "s-keep");
		const r = await t.sweep();
		expect(t.deleted).toEqual([]);
		expect(t.ends).toEqual([]);
		expect(r).toEqual({ deletedLayers: [], deletedSessions: [] });
	});

	it("deletes the whole layer of a deleted thread, and of a thread with no row", async () => {
		const t = setup();
		t.put("t-1", "s-keep");
		t.put("t-2", "s-t2");
		t.put("t-gone", "s-gone");
		softDelete(db, "threads", "t-2", SITE);
		const r = await t.sweep();
		expect(t.ends).toEqual([
			["t-2", true],
			["t-gone", true],
		]);
		expect(r.deletedLayers).toEqual(["t-2", "t-gone"]);
		expect(t.deleted).toEqual([]);
	});

	it("deletes a session database that no turn record on this host names (R-ET114)", async () => {
		const t = setup();
		t.put("t-1", "s-keep");
		t.put("t-1", "s-unnamed");
		sessionTurn("t-1", "s-elsewhere", "other-host");
		t.put("t-1", "s-elsewhere");
		await t.sweep();
		expect(t.deleted).toEqual(["t-1/s-elsewhere", "t-1/s-unnamed"]);
	});

	it("deletes a named session database with no ledger, or with one that cannot be trusted", async () => {
		const t = setup();
		sessionTurn("t-1", "s-noledger");
		sessionTurn("t-1", "s-null");
		sessionTurn("t-1", "s-empty");
		sessionTurn("t-1", "s-unknown");
		t.put("t-1", "s-keep");
		t.put("t-1", "s-noledger", "none");
		t.put("t-1", "s-null", null);
		t.put("t-1", "s-empty", ledger("s-empty", { messages: [] }));
		t.put("t-1", "s-unknown", ledger("s-unknown", { repeated: null }));
		await t.sweep();
		expect(t.deleted.sort()).toEqual([
			"t-1/s-empty",
			"t-1/s-noledger",
			"t-1/s-null",
			"t-1/s-unknown",
		]);
	});

	it("deletes a ledger left without its session database when no turn names it", async () => {
		const t = setup();
		t.layer("t-1").ledgers.set("s-orphan", ledger("s-orphan"));
		await t.sweep();
		expect(t.deleted).toEqual(["t-1/s-orphan"]);
	});

	it("deletes a session holding a redacted, deleted or edited message", async () => {
		const t = setup();
		for (const id of ["s-red", "s-del", "s-edit"]) sessionTurn("t-1", id);
		message("m-3", "t-1");
		message("m-4", "t-1");
		t.put("t-1", "s-keep");
		t.put(
			"t-1",
			"s-red",
			ledger("s-red", { messages: [{ id: "m-2", contentHash: hashOf("m-2") }] }),
		);
		t.put(
			"t-1",
			"s-del",
			ledger("s-del", { messages: [{ id: "m-3", contentHash: hashOf("m-3") }] }),
		);
		t.put(
			"t-1",
			"s-edit",
			ledger("s-edit", { messages: [{ id: "m-4", contentHash: hashOf("m-4") }] }),
		);
		updateRow(db, "messages", "m-2", { content: "[redacted]" } as never, SITE);
		softDelete(db, "messages", "m-3", SITE);
		updateRow(db, "messages", "m-4", { content: "changed" } as never, SITE);
		await t.sweep();
		expect(t.deleted.sort()).toEqual(["t-1/s-del", "t-1/s-edit", "t-1/s-red"]);
	});

	it("deletes a session that misses a purge of a message it holds, not one that reflects it", async () => {
		const t = setup();
		sessionTurn("t-1", "s-reflects");
		message("p-1", "t-1", JSON.stringify({ target_ids: ["m-1"] }), "purge");
		t.put("t-1", "s-keep");
		t.put("t-1", "s-reflects", ledger("s-reflects", { purgeRecords: ["p-1"] }));
		await t.sweep();
		expect(t.deleted).toEqual(["t-1/s-keep"]);
	});

	it("deletes a session repeating a redacted, deleted or rewritten memory", async () => {
		const redact = setup();
		redact.put("t-1", "s-keep");
		updateRow(db, "semantic_memory", "mem-1", { value: "[redacted]" } as never, SITE);
		await redact.sweep();
		expect(redact.deleted).toEqual(["t-1/s-keep"]);

		updateRow(db, "semantic_memory", "mem-1", { value: "REWRITTEN" } as never, SITE);
		const rewrite = setup();
		rewrite.put("t-1", "s-keep");
		await rewrite.sweep();
		expect(rewrite.deleted).toEqual(["t-1/s-keep"]);

		softDelete(db, "semantic_memory", "mem-1", SITE);
		const gone = setup();
		gone.put("t-1", "s-keep", ledger("s-keep", { repeated: [] }));
		await gone.sweep();
		expect(gone.deleted).toEqual(["t-1/s-keep"]);
	});

	it("deletes a session repeating a thread whose title or summary was erased or rewritten", async () => {
		const t = setup();
		sessionTurn("t-1", "s-title");
		t.put(
			"t-1",
			"s-title",
			ledger("s-title", {
				repeated: ["thread:t-2"],
				repeatedHashes: { "thread:t-2": { title: hashRepeatedText("T") } },
			}),
		);
		t.put("t-1", "s-keep");
		updateRow(db, "threads", "t-2", { title: "Renamed" } as never, SITE);
		await t.sweep();
		expect(t.deleted).toEqual(["t-1/s-title"]);
	});

	it("deletes the whole layer of a thread it cannot list or delete in, and sweeps the rest", async () => {
		thread("t-3");
		sessionTurn("t-3", "s-t3");
		const listing = setup({ list: "t-2" });
		listing.put("t-1", "s-keep");
		listing.put("t-1", "s-unnamed");
		listing.put("t-2", "s-t2");
		listing.put("t-3", "s-t3", "none");
		const r = await listing.sweep();
		expect(listing.ends).toEqual([["t-2", true]]);
		expect(r.deletedLayers).toEqual(["t-2"]);
		expect(listing.deleted).toEqual(["t-1/s-unnamed", "t-3/s-t3"]);
		expect(listing.warnings).toEqual([{ threadId: "t-2", error: "listing the sessions failed" }]);

		const removing = setup({ remove: "t-1" });
		removing.put("t-1", "s-unnamed");
		removing.put("t-3", "s-t3", "none");
		const r2 = await removing.sweep();
		expect(removing.ends).toEqual([["t-1", true]]);
		expect(r2.deletedLayers).toEqual(["t-1"]);
		expect(removing.deleted).toEqual(["t-3/s-t3"]);
		expect(removing.warnings).toEqual([{ threadId: "t-1", error: "deleting the session failed" }]);
	});

	it("deletes a session repeating a key it recorded no hash for", async () => {
		const t = setup();
		t.put("t-1", "s-keep", ledger("s-keep", { repeatedHashes: {} }));
		await t.sweep();
		expect(t.deleted).toEqual(["t-1/s-keep"]);
	});
});

describe.skipIf(process.platform === "win32")("boot sweep listings in a real layer", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "agy-boot-sweep-"));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const sh = async (command: string) => {
		const r = Bun.spawnSync(["sh", "-c", command], { stdout: "pipe", stderr: "pipe" });
		return { exitCode: r.exitCode, stdout: r.stdout.toString() };
	};

	it("lists thread layers, skipping ephemeral layers, links and files", async () => {
		mkdirSync(join(root, "t-1"));
		mkdirSync(join(root, "o-1"));
		writeFileSync(join(root, "o-1", "ephemeral"), "");
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(root, "t-link"));
		writeFileSync(join(root, "stray"), "");
		const r = await sh(agyListThreadLayersScript(root));
		expect(r.exitCode).toBe(0);
		expect(r.stdout.trim().split("\n").sort()).toEqual(["elsewhere", "t-1"]);
	});

	it("lists every session database of a layer, and refuses a link on the way", async () => {
		const paths = agyLayerPaths(root, "t-1");
		const store = new AgySessionStore({ exec: sh }, paths);
		expect(await store.listSessionFiles()).toEqual([]);
		const conv = join(paths.upper, "root/.gemini/antigravity-cli/conversations");
		mkdirSync(conv, { recursive: true });
		writeFileSync(join(conv, "s-1.db"), "x");
		writeFileSync(join(conv, "s-1.db-wal"), "x");
		writeFileSync(join(conv, "s-2.db"), "x");
		writeFileSync(join(conv, "notes.txt"), "x");
		expect(await store.listSessionFiles()).toEqual(["s-1", "s-2"]);

		rmSync(join(paths.upper, "root/.gemini"), { recursive: true });
		mkdirSync(join(root, "other"));
		symlinkSync(join(root, "other"), join(paths.upper, "root/.gemini"));
		await expect(store.listSessionFiles()).rejects.toThrow("listing the sessions failed");
	});
});

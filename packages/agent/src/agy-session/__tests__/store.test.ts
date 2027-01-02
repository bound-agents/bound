/** #1085 piece 14f-b: the ledger beside each session and the rendered session file (R-ET91, R-ET106, §4.1). */

import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyLayerPaths } from "../../agy-guest/namespace";
import { type AgySessionLedger, decideResume, type ResumeState } from "../ledger";
import { renderSession } from "../render";
import { type AgySessionExec, AgySessionStore } from "../store";

const CONVERSATIONS = "root/.gemini/antigravity-cli/conversations";

/** Runs each script with `sh`, as the guest's root namespace would. */
function shExec(): AgySessionExec & { commands: string[] } {
	const commands: string[] = [];
	return {
		commands,
		async exec(command, options) {
			commands.push(command);
			const r = Bun.spawnSync(["sh", "-c", command], {
				stdin: Buffer.from(options?.stdin ?? ""),
				stdout: "pipe",
				stderr: "pipe",
			});
			return { exitCode: r.exitCode, stdout: r.stdout.toString() };
		},
	};
}

let roots: string[] = [];
afterEach(() => {
	for (const r of roots) rmSync(r, { recursive: true, force: true });
	roots = [];
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "agy-store-"));
	roots.push(root);
	const paths = agyLayerPaths(root, "thread-1");
	mkdirSync(`${paths.upper}/root`, { recursive: true });
	const exec = shExec();
	return { root, paths, exec, store: new AgySessionStore(exec, paths) };
}

const INFO = {
	sources: [
		{ id: "m1", contentHash: "h1", use: "message" as const },
		{ id: "m2", contentHash: "h2", use: "folded" as const },
		{ id: "p1", contentHash: "hp", use: "purge-record" as const },
		{ id: "m0", contentHash: "h0", use: "not-shown" as const },
	],
	repeated: { known: true as const, keys: ["memory:mem-1"] },
	repeatedHashes: { "memory:mem-1": { value: "hv" } },
	credentialId: "cred-1",
	fileReadScope: "scope-1",
	identityHash: "id-1",
};

function rendered(sessionId = "sess-1") {
	return renderSession(
		{ stable: "STABLE", history: [{ role: "user", content: "hello" }] },
		{ cwd: "/run/bound/external/thread-1", sessionId, startSec: 1_700_000_000 },
	);
}

function state(ledger: AgySessionLedger | null): ResumeState {
	return {
		runUsesHistory: true,
		...(ledger && { session: { ledger, onThisHost: true, lastTurnCompleted: true } }),
		otherRouteServedSince: false,
		identityHash: "id-1",
		credentialId: "cred-1",
		fileReadScope: "scope-1",
		currentHashes: new Map([
			["m1", "h1"],
			["m2", "h2"],
		]),
		purges: [],
		redactedKeys: new Set(),
	};
}

describe.skipIf(process.platform === "win32")("AgySessionStore", () => {
	it("a missing ledger reads as null, so the session is rendered again", async () => {
		const { store } = setup();
		const ledger = await store.readLedger("sess-1");
		expect(ledger).toBeNull();
		expect(decideResume(state(ledger))).toEqual({ resume: false, reason: "no-session" });
	});

	it.each([
		["not JSON", "{not json"],
		["an empty file", ""],
		["a partial ledger", JSON.stringify({ sessionId: "sess-1", messages: [] })],
		[
			"another session's ledger",
			JSON.stringify({
				sessionId: "sess-2",
				messages: [{ id: "m1", contentHash: "h1" }],
				purgeRecords: [],
				repeated: [],
				repeatedHashes: {},
				credentialId: "cred-1",
				fileReadScope: "scope-1",
				identityHash: "id-1",
			}),
		],
	])("a ledger that is %s reads as null", async (_, text) => {
		const { paths, store } = setup();
		mkdirSync(`${paths.dir}/ledgers`, { recursive: true });
		writeFileSync(`${paths.dir}/ledgers/sess-1.json`, text);
		expect(await store.readLedger("sess-1")).toBeNull();
	});

	it("a ledger behind a symbolic link reads as null", async () => {
		const { root, paths, store } = setup();
		const good = await setupWritten();
		writeFileSync(join(root, "planted.json"), readFileSync(good.file));
		mkdirSync(`${paths.dir}/ledgers`, { recursive: true });
		symlinkSync(join(root, "planted.json"), `${paths.dir}/ledgers/sess-1.json`);
		expect(await store.readLedger("sess-1")).toBeNull();
	});

	it("an executor that fails reads as null", async () => {
		const { paths } = setup();
		const store = new AgySessionStore(
			{
				exec: async () => {
					throw new Error("guest gone");
				},
			},
			paths,
		);
		expect(await store.readLedger("sess-1")).toBeNull();
	});

	async function setupWritten() {
		const s = setup();
		const session = rendered();
		const ledger = await s.store.writeRenderedSession(session, INFO);
		return { ...s, session, ledger, file: `${s.paths.dir}/ledgers/sess-1.json` };
	}

	it("writes the rendered session where the harness finds it, and its ledger beside it", async () => {
		const { paths, store, session, ledger, file } = await setupWritten();
		const db = `${paths.upper}/${CONVERSATIONS}/sess-1.db`;
		expect(Buffer.from(readFileSync(db)).equals(Buffer.from(session.bytes))).toBe(true);
		expect(statSync(db).mode & 0o777).toBe(0o600);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		// The ledger stays outside the overlay, where no harness or command reaches it.
		expect(file.startsWith(paths.upper)).toBe(false);
		expect(ledger).toEqual({
			sessionId: "sess-1",
			messages: [
				{ id: "m1", contentHash: "h1" },
				{ id: "m2", contentHash: "h2" },
			],
			purgeRecords: ["p1"],
			repeated: ["memory:mem-1"],
			repeatedHashes: { "memory:mem-1": { value: "hv" } },
			credentialId: "cred-1",
			fileReadScope: "scope-1",
			identityHash: "id-1",
		});
		const read = await store.readLedger("sess-1");
		expect(read).toEqual(ledger);
		expect(decideResume(state(read))).toEqual({ resume: true, sessionId: "sess-1" });
	});

	it("appends the messages of a completed turn to the ledger", async () => {
		const { store } = await setupWritten();
		const next = await store.appendToLedger("sess-1", [
			{ id: "m3", contentHash: "h3" },
			{ id: "m1", contentHash: "h1" },
		]);
		expect(next?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
		const read = await store.readLedger("sess-1");
		expect(read).toEqual(next);
		const s = state(read);
		expect(decideResume(s)).toEqual({ resume: false, reason: "message-changed" });
		(s.currentHashes as Map<string, string>).set("m3", "h3");
		expect(decideResume(s)).toEqual({ resume: true, sessionId: "sess-1" });
	});

	it("appending to a session without a ledger writes none", async () => {
		const { paths, store } = setup();
		expect(await store.appendToLedger("sess-1", [{ id: "m3", contentHash: "h3" }])).toBeNull();
		expect(existsSync(`${paths.dir}/ledgers/sess-1.json`)).toBe(false);
	});

	it("a render that fails to write its session leaves no ledger to resume from", async () => {
		const { root, paths, store } = await setupWritten();
		// A planted link on the way to the conversations directory makes the write fail.
		rmSync(`${paths.upper}/root/.gemini`, { recursive: true, force: true });
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), `${paths.upper}/root/.gemini`);
		await expect(store.writeRenderedSession(rendered(), INFO)).rejects.toThrow(
			"writing session sess-1 failed",
		);
		expect(await store.readLedger("sess-1")).toBeNull();
		expect(existsSync(join(root, "elsewhere", "antigravity-cli"))).toBe(false);
	});

	it("refuses a session ID that is not a plain path component", async () => {
		const { store } = setup();
		for (const bad of ["", "../x", "a/b", "a'b", ".hidden"]) {
			await expect(store.readLedger(bad)).rejects.toThrow("invalid harness session ID");
		}
		await expect(store.writeRenderedSession(rendered("a/b"), INFO)).rejects.toThrow(
			"invalid harness session ID",
		);
	});

	it("errors name the file, never its content", async () => {
		const { paths } = setup();
		const store = new AgySessionStore({ exec: async () => ({ exitCode: 1, stdout: "" }) }, paths);
		const err = await store.writeRenderedSession(rendered(), INFO).catch((e: Error) => e);
		expect(String(err)).not.toContain("STABLE");
		expect(String(err)).not.toContain("cred-1");
	});
});

describe.skipIf(process.platform === "win32")("AgySessionStore deletion (R-ET112)", () => {
	async function twoSessions() {
		const s = setup();
		await s.store.writeRenderedSession(rendered("sess-1"), INFO);
		await s.store.writeRenderedSession(rendered("sess-2"), INFO);
		const conv = `${s.paths.upper}/${CONVERSATIONS}`;
		for (const id of ["sess-1", "sess-2"]) {
			writeFileSync(`${conv}/${id}.db-wal`, "wal");
			writeFileSync(`${conv}/${id}.db-shm`, "shm");
		}
		return { ...s, conv };
	}

	it("deletes the session's ledger and its database files, and no other session's", async () => {
		const { paths, store, conv } = await twoSessions();
		const cli = `${paths.upper}/root/.gemini/antigravity-cli`;
		for (const id of ["sess-1", "sess-2"]) {
			mkdirSync(`${cli}/annotations`, { recursive: true });
			writeFileSync(`${cli}/annotations/${id}.pbtxt`, "note");
			mkdirSync(`${cli}/brain/${id}/.system_generated/logs`, { recursive: true });
			writeFileSync(`${cli}/brain/${id}/.system_generated/logs/transcript.jsonl`, "turn text");
		}
		await store.deleteSession("sess-1");
		for (const f of ["sess-1.db", "sess-1.db-wal", "sess-1.db-shm"]) {
			expect(existsSync(`${conv}/${f}`)).toBe(false);
		}
		expect(existsSync(`${cli}/annotations/sess-1.pbtxt`)).toBe(false);
		expect(existsSync(`${cli}/brain/sess-1`)).toBe(false);
		expect(existsSync(`${paths.dir}/ledgers/sess-1.json`)).toBe(false);
		for (const f of ["sess-2.db", "sess-2.db-wal", "sess-2.db-shm"]) {
			expect(existsSync(`${conv}/${f}`)).toBe(true);
		}
		expect(existsSync(`${cli}/annotations/sess-2.pbtxt`)).toBe(true);
		expect(existsSync(`${cli}/brain/sess-2/.system_generated/logs/transcript.jsonl`)).toBe(true);
		expect(await store.readLedger("sess-2")).not.toBeNull();
	});

	it("deletes the database when the harness wrote no annotations or brain directory", async () => {
		const { store, conv } = await twoSessions();
		await store.deleteSession("sess-1");
		expect(existsSync(`${conv}/sess-1.db`)).toBe(false);
		expect(existsSync(`${conv}/sess-2.db`)).toBe(true);
	});

	it("deletes the shared conversation summaries, which hold the session's turn text", async () => {
		const { paths, store } = await twoSessions();
		const cli = `${paths.upper}/root/.gemini/antigravity-cli`;
		const names = ["", "-wal", "-shm", "-journal"].map((s) => `conversation_summaries.db${s}`);
		for (const n of names) writeFileSync(`${cli}/${n}`, "turn text");
		await store.deleteSession("sess-1");
		for (const n of names) expect(existsSync(`${cli}/${n}`)).toBe(false);
		// Absent summaries are nothing to delete.
		await store.deleteSession("sess-2");
	});

	it("removes a linked summaries file as the link, never what it points to", async () => {
		const { root, paths, store } = await twoSessions();
		const cli = `${paths.upper}/root/.gemini/antigravity-cli`;
		const target = join(root, "keep.db");
		writeFileSync(target, "keep");
		symlinkSync(target, `${cli}/conversation_summaries.db`);
		await store.deleteSession("sess-1");
		expect(existsSync(`${cli}/conversation_summaries.db`)).toBe(false);
		expect(readFileSync(target, "utf8")).toBe("keep");
	});

	it.each(["annotations", "brain"])(
		"refuses to delete through a linked %s directory",
		async (name) => {
			const { root, paths, store } = await twoSessions();
			const elsewhere = join(root, "elsewhere");
			mkdirSync(join(elsewhere, "sess-1"), { recursive: true });
			writeFileSync(join(elsewhere, "sess-1.pbtxt"), "keep");
			symlinkSync(elsewhere, `${paths.upper}/root/.gemini/antigravity-cli/${name}`);
			await expect(store.deleteSession("sess-1")).rejects.toThrow("deleting session sess-1 failed");
			expect(existsSync(join(elsewhere, "sess-1"))).toBe(true);
			expect(existsSync(join(elsewhere, "sess-1.pbtxt"))).toBe(true);
			expect(await store.readLedger("sess-1")).toBeNull();
		},
	);

	it("refuses to delete a session's brain directory that is a link", async () => {
		const { root, paths, store } = await twoSessions();
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere);
		writeFileSync(join(elsewhere, "keep.txt"), "keep");
		const brain = `${paths.upper}/root/.gemini/antigravity-cli/brain`;
		mkdirSync(brain, { recursive: true });
		symlinkSync(elsewhere, `${brain}/sess-1`);
		await expect(store.deleteSession("sess-1")).rejects.toThrow("deleting session sess-1 failed");
		expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
	});

	it("deleting a session that has no files succeeds", async () => {
		const { store } = setup();
		await store.deleteSession("sess-9");
	});

	it("refuses to delete through a linked directory, and removes the ledger first", async () => {
		const { root, paths, store } = await twoSessions();
		const elsewhere = join(root, "elsewhere");
		mkdirSync(join(elsewhere, "antigravity-cli", "conversations"), { recursive: true });
		writeFileSync(join(elsewhere, "antigravity-cli", "conversations", "sess-1.db"), "keep");
		rmSync(`${paths.upper}/root/.gemini`, { recursive: true, force: true });
		symlinkSync(elsewhere, `${paths.upper}/root/.gemini`);
		await expect(store.deleteSession("sess-1")).rejects.toThrow("deleting session sess-1 failed");
		expect(existsSync(join(elsewhere, "antigravity-cli", "conversations", "sess-1.db"))).toBe(true);
		expect(await store.readLedger("sess-1")).toBeNull();
	});

	it("refuses a session ID that is not a plain path component", async () => {
		const { store } = setup();
		await expect(store.deleteSession("../x")).rejects.toThrow("invalid harness session ID");
	});

	it("lists every ledger of the layer, an unusable one as null", async () => {
		const { paths, store } = await twoSessions();
		writeFileSync(`${paths.dir}/ledgers/sess-3.json`, "{not json");
		writeFileSync(`${paths.dir}/ledgers/sess-4.json.tmp`, "{}");
		const listed = await store.listLedgers();
		expect(listed.map((e) => [e.sessionId, e.ledger?.sessionId ?? null])).toEqual([
			["sess-1", "sess-1"],
			["sess-2", "sess-2"],
			["sess-3", null],
		]);
	});

	it("lists nothing for a layer without ledgers", async () => {
		const { store } = setup();
		expect(await store.listLedgers()).toEqual([]);
	});

	it("refuses to list a linked ledger directory", async () => {
		const { root, paths, store } = setup();
		mkdirSync(join(root, "planted"));
		writeFileSync(join(root, "planted", "sess-1.json"), "{}");
		mkdirSync(paths.dir, { recursive: true });
		symlinkSync(join(root, "planted"), `${paths.dir}/ledgers`);
		await expect(store.listLedgers()).rejects.toThrow("listing the ledgers");
	});
});

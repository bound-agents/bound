import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { applySchema, findCheckByName } from "@bound/core";
import { checkCreate, checkDelete, checkList, checkRun, checkShow, checkUpdate } from "../check.js";

const SITE_ID = "test-site";

describe("check commands", () => {
	let db: Database;
	let originalLog: typeof console.log;
	let originalFetch: typeof fetch;
	let output: string[];

	beforeEach(() => {
		originalLog = console.log;
		originalFetch = globalThis.fetch;
		db = new Database(":memory:");
		applySchema(db);
		output = [];
		console.log = (message: string) => output.push(String(message));
	});

	afterEach(() => {
		console.log = originalLog;
		globalThis.fetch = originalFetch;
		db.close();
	});

	it("create parses flags and prints the event key", () => {
		checkCreate(db, SITE_ID, {
			name: "page",
			command: "cat /tmp/x",
			trigger: "on_change",
			interval: "120",
			timeout: "10",
		});
		expect(findCheckByName(db, "page")).toMatchObject({
			trigger_mode: "on_change",
			interval_seconds: 120,
			timeout_seconds: 10,
		});
		expect(output).toContain("Event key: check:page");
		expect(output.some((l) => l.includes("seeds"))).toBe(true);
	});

	it("create rejects missing flags and non-integer intervals", () => {
		expect(() => checkCreate(db, SITE_ID, { command: "true" })).toThrow("--name is required");
		expect(() => checkCreate(db, SITE_ID, { name: "x" })).toThrow("--command is required");
		expect(() => checkCreate(db, SITE_ID, { name: "x", command: "true", interval: "5m" })).toThrow(
			"--interval must be an integer",
		);
	});

	it("list, show, update, and delete", () => {
		expect(() => checkList(db)).not.toThrow();
		expect(output).toContain("No checks found.");
		checkCreate(db, SITE_ID, { name: "disk", command: "df" });
		checkList(db);
		expect(output.some((l) => l.startsWith("disk"))).toBe(true);
		checkShow(db, "disk");
		expect(output).toContain("Command:     df");

		checkUpdate(db, SITE_ID, { name: "disk", command: "df -i", noHistory: true });
		expect(findCheckByName(db, "disk")?.command).toBe("df -i");
		expect(() =>
			checkUpdate(db, SITE_ID, { name: "disk", noHistory: true, history: true }),
		).toThrow("mutually exclusive");
		expect(() => checkUpdate(db, SITE_ID, { name: "nope" })).toThrow("not found");

		checkDelete(db, SITE_ID, "disk");
		expect(findCheckByName(db, "disk")).toBeNull();
		expect(() => checkDelete(db, SITE_ID, "disk")).toThrow("not found");
		expect(() => checkShow(db, "disk")).toThrow("not found");
	});

	it("create/update/show handle --workspace and --pause/--resume (#491)", () => {
		checkCreate(db, SITE_ID, { name: "ws", command: "true", workspace: "bound", paused: true });
		expect(output).toContain("Workspace: bound");
		expect(findCheckByName(db, "ws")?.paused).toBe(1);
		checkShow(db, "ws");
		expect(output).toContain("State:       paused");
		expect(output).toContain("Workspace:   bound");

		checkUpdate(db, SITE_ID, { name: "ws", resume: true, workspace: "" });
		expect(findCheckByName(db, "ws")?.paused).toBe(0);
		checkList(db);
		expect(output.some((l) => l.startsWith("ws") && l.endsWith("active"))).toBe(true);
		output.length = 0;
		checkShow(db, "ws");
		expect(output).toContain("Workspace:   -");
		expect(() => checkUpdate(db, SITE_ID, { name: "ws", pause: true, resume: true })).toThrow(
			"mutually exclusive",
		);
	});

	it("run posts to the daemon's run endpoint and prints the result", async () => {
		checkCreate(db, SITE_ID, { name: "disk", command: "df" });
		const id = findCheckByName(db, "disk")?.id;
		const requests: Array<{ url: string; body: string }> = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			requests.push({ url, body: String(init.body) });
			return new Response(
				JSON.stringify({ exit_code: 1, timed_out: false, fired: true, stdout: "full", stderr: "" }),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;
		await checkRun(db, "disk", { url: "http://h:1" });
		expect(requests).toEqual([{ url: `http://h:1/api/checks/${id}/run`, body: '{"fire":false}' }]);
		expect(output).toContain("Check:   disk (dry run)");
		expect(output).toContain("Fires:   yes");
		expect(output).toContain("full");
	});

	it("run surfaces daemon errors", async () => {
		checkCreate(db, SITE_ID, { name: "disk", command: "df" });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "Check runner not available on this host" }), {
				status: 503,
			})) as unknown as typeof fetch;
		await expect(checkRun(db, "disk", {})).rejects.toThrow("HTTP 503");
		await expect(checkRun(db, "nope", {})).rejects.toThrow("not found");
	});

	it("run tolerates a non-JSON daemon error body", async () => {
		checkCreate(db, SITE_ID, { name: "disk", command: "df" });
		globalThis.fetch = (async () =>
			new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof fetch;
		await expect(checkRun(db, "disk", {})).rejects.toThrow("HTTP 502): Unknown error");
	});

	it("run handles unreachable daemon, body.error, and stderr output", async () => {
		checkCreate(db, SITE_ID, { name: "disk", command: "df" });
		globalThis.fetch = (async () => {
			throw new Error("ECONNREFUSED");
		}) as unknown as typeof fetch;
		await expect(checkRun(db, "disk", { url: "http://h:1" })).rejects.toThrow("Cannot reach bound");

		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ error: "sandbox failed" }), {
				status: 200,
			})) as unknown as typeof fetch;
		output.length = 0;
		await checkRun(db, "disk", { url: "http://h:1" });
		expect(output).toContain("Error:   sandbox failed");

		globalThis.fetch = (async () =>
			new Response(
				JSON.stringify({
					exit_code: 2,
					timed_out: true,
					fired: false,
					seeded: true,
					delivered: true,
					stdout: "",
					stderr: "warn line",
				}),
				{ status: 200 },
			)) as unknown as typeof fetch;
		output.length = 0;
		await checkRun(db, "disk", { url: "http://h:1", fire: true });
		expect(output).toContain("--- stderr ---");
		expect(output).toContain("warn line");
	});
});

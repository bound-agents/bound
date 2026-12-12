import { describe, expect, test } from "bun:test";
import {
	ScrollbackRing,
	type TerminalBackend,
	type TerminalEnd,
	TerminalSessionError,
	TerminalSessionManager,
	validTerminalSize,
} from "../terminal-sessions";

function fakeBackend() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let endIt!: (e: TerminalEnd) => void;
	const writes: string[] = [];
	const resizes: Array<[number, number]> = [];
	let closes = 0;
	const backend: TerminalBackend = {
		output: new ReadableStream<Uint8Array>({
			start(c) {
				controller = c;
			},
		}),
		write: async (d) => {
			writes.push(d);
		},
		resize: (c, r) => {
			resizes.push([c, r]);
		},
		close: async () => {
			closes++;
			try {
				controller.close();
			} catch {}
			endIt({ kind: "closed", exitCode: null });
		},
		ended: new Promise<TerminalEnd>((r) => {
			endIt = r;
		}),
	};
	return {
		backend,
		writes,
		resizes,
		closes: () => closes,
		emit: (s: string | Uint8Array) =>
			controller.enqueue(typeof s === "string" ? new TextEncoder().encode(s) : s),
		exit: (code: number) => {
			controller.close();
			endIt({ kind: "exit", exitCode: code });
		},
	};
}

function manager(opts: { scrollbackChars?: number; maxSessions?: number; fail?: boolean } = {}) {
	const backends: Array<ReturnType<typeof fakeBackend>> = [];
	let n = 0;
	const m = new TerminalSessionManager({
		spawn: async () => {
			if (opts.fail) throw new Error("no jspi");
			const b = fakeBackend();
			backends.push(b);
			return b.backend;
		},
		newId: () => `t${++n}`,
		now: () => new Date("2026-12-12T00:00:00Z"),
		...(opts.scrollbackChars !== undefined && { scrollbackChars: opts.scrollbackChars }),
		...(opts.maxSessions !== undefined && { maxSessions: opts.maxSessions }),
	});
	return { m, backends };
}

const tick = () => Bun.sleep(5);

describe("ScrollbackRing", () => {
	test("keeps the newest characters across chunk boundaries", () => {
		const ring = new ScrollbackRing(5);
		ring.push("abc");
		ring.push("def");
		expect(ring.toString()).toBe("bcdef");
		ring.push("0123456789");
		expect(ring.toString()).toBe("56789");
		expect(ring.length).toBe(5);
		ring.push("");
		expect(ring.toString()).toBe("56789");
	});

	test("compacts many small chunks without losing order", () => {
		const ring = new ScrollbackRing(10_000);
		for (let i = 0; i < 2000; i++) ring.push(String(i % 10));
		expect(ring.length).toBe(2000);
		expect(ring.toString().slice(0, 12)).toBe("012345678901");
	});
});

describe("validTerminalSize", () => {
	test("accepts integers in range only", () => {
		expect(validTerminalSize(80, 24)).toBe(true);
		expect(validTerminalSize(0, 24)).toBe(false);
		expect(validTerminalSize(80.5, 24)).toBe(false);
		expect(validTerminalSize(1001, 24)).toBe(false);
		expect(validTerminalSize(80, 501)).toBe(false);
		expect(validTerminalSize("80", 24)).toBe(false);
	});
});

describe("TerminalSessionManager (#613)", () => {
	test("creates, lists, streams output, and replays scrollback on reattach", async () => {
		const { m, backends } = manager();
		const changes: number[] = [];
		m.onChange((s) => changes.push(s.length));
		const info = await m.create({ cols: 80, rows: 24 });
		expect(info).toEqual({
			id: "t1",
			title: "shell 1",
			cols: 80,
			rows: 24,
			created_at: "2026-12-12T00:00:00.000Z",
			status: "running",
			exit_code: null,
		});
		expect(m.list().map((s) => s.id)).toEqual(["t1"]);
		expect(changes).toEqual([1]);

		const b = backends[0]!;
		b.emit("$ ");
		await tick();
		const seen: string[] = [];
		const a = m.attach("t1", { onOutput: (d) => seen.push(d), onExit: () => {} });
		expect(a?.replay).toBe("$ ");
		b.emit("ls\r\n");
		await tick();
		expect(seen).toEqual(["ls\r\n"]);
		a?.detach();
		b.emit("more");
		await tick();
		expect(seen).toEqual(["ls\r\n"]);

		const again = m.attach("t1", { onOutput: () => {}, onExit: () => {} });
		expect(again?.replay).toBe("$ ls\r\nmore");
		expect(m.attach("nope", { onOutput: () => {}, onExit: () => {} })).toBeNull();
	});

	test("decodes UTF-8 split across chunks", async () => {
		const { m, backends } = manager();
		await m.create({ cols: 80, rows: 24 });
		const bytes = new TextEncoder().encode("héllo");
		backends[0]!.emit(bytes.slice(0, 2));
		backends[0]!.emit(bytes.slice(2));
		await tick();
		expect(m.attach("t1", { onOutput: () => {}, onExit: () => {} })?.replay).toBe("héllo");
	});

	test("bounds scrollback replay", async () => {
		const { m, backends } = manager({ scrollbackChars: 4 });
		await m.create({ cols: 80, rows: 24 });
		backends[0]!.emit("abcdefgh");
		await tick();
		expect(m.attach("t1", { onOutput: () => {}, onExit: () => {} })?.replay).toBe("efgh");
	});

	test("routes input and resizes, rejects bad sizes", async () => {
		const { m, backends } = manager();
		await m.create({ cols: 80, rows: 24 });
		expect(m.write("t1", "echo\r")).toBe(true);
		expect(m.write("t9", "x")).toBe(false);
		expect(m.resize("t1", 120, 40)).toBe(true);
		expect(m.resize("t1", 0, 40)).toBe(false);
		expect(m.get("t1")?.cols).toBe(120);
		await tick();
		expect(backends[0]!.writes).toEqual(["echo\r"]);
		expect(backends[0]!.resizes).toEqual([[120, 40]]);
	});

	test("an exited shell stays listed, notifies attached listeners, and refuses input", async () => {
		const { m, backends } = manager();
		await m.create({ cols: 80, rows: 24 });
		const exits: unknown[] = [];
		m.attach("t1", { onOutput: () => {}, onExit: (i) => exits.push(i.exit_code) });
		backends[0]!.exit(3);
		await tick();
		expect(exits).toEqual([3]);
		expect(m.get("t1")?.status).toBe("exited");
		expect(m.write("t1", "x")).toBe(false);
		expect(await m.close("t1")).toBe(true);
		expect(await m.close("t1")).toBe(false);
		expect(m.list()).toEqual([]);
	});

	test("enforces the session cap and wraps spawn failures", async () => {
		const { m } = manager({ maxSessions: 1 });
		await m.create({ cols: 80, rows: 24, title: "build" });
		expect(m.list()[0]?.title).toBe("build");
		await expect(m.create({ cols: 80, rows: 24 })).rejects.toMatchObject({ code: "limit" });
		await expect(m.create({ cols: 0, rows: 24 })).rejects.toMatchObject({ code: "invalid_size" });
		const failing = manager({ fail: true });
		const err = await failing.m.create({ cols: 80, rows: 24 }).catch((e) => e);
		expect(err).toBeInstanceOf(TerminalSessionError);
		expect(err.code).toBe("spawn_failed");
		expect(err.message).toBe("no jspi");
	});

	test("closeAll hangs every session up and refuses later creates", async () => {
		const { m, backends } = manager();
		await m.create({ cols: 80, rows: 24 });
		await m.create({ cols: 80, rows: 24 });
		await m.closeAll();
		expect(backends.map((b) => b.closes())).toEqual([1, 1]);
		expect(m.list()).toEqual([]);
		await expect(m.create({ cols: 80, rows: 24 })).rejects.toMatchObject({ code: "spawn_failed" });
	});
});

import { describe, expect, it } from "bun:test";
import {
	checkMcpAppRequestConfirmation,
	createMcpAppToolsListSseFilter,
	filterMcpAppToolsListBody,
	intersectAllowTools,
	readMcpAppBodyBounded,
} from "../mcp-confirmation";

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const listResult = (id: unknown, names: string[]) => ({
	jsonrpc: "2.0",
	id,
	result: { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) },
});
const names = (payload: unknown) =>
	(payload as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);

async function pipe(
	chunks: string[],
	controls: Parameters<typeof createMcpAppToolsListSseFilter>[0],
) {
	const enc = new TextEncoder();
	const source = new ReadableStream<Uint8Array>({
		start(c) {
			for (const chunk of chunks) c.enqueue(enc.encode(chunk));
			c.close();
		},
	});
	return new Response(source.pipeThrough(createMcpAppToolsListSseFilter(controls))).text();
}

describe("checkMcpAppRequestConfirmation filterResponses", () => {
	it("filters responses whenever a tool control applies, whatever the request asked", () => {
		const body = encode({ jsonrpc: "2.0", id: 2, method: "resources/list" });
		const gated = checkMcpAppRequestConfirmation("srv", undefined, body, { allowTools: ["x"] });
		expect("filterResponses" in gated && gated.filterResponses).toBe(true);
		const empty = checkMcpAppRequestConfirmation("srv", undefined, undefined, { allowTools: [] });
		expect("filterResponses" in empty && empty.filterResponses).toBe(true);
		const confirmOnly = checkMcpAppRequestConfirmation("srv", ["x"], body);
		expect("filterResponses" in confirmOnly && confirmOnly.filterResponses).toBe(false);
	});
});

describe("filterMcpAppToolsListBody", () => {
	const controls = { allowTools: ["read", "write"], disabledTools: new Set(["write"]) };

	it("drops tools outside allow_tools and disabled tools, whatever the id", () => {
		for (const id of [1, "1", 99, null]) {
			const out = filterMcpAppToolsListBody(
				JSON.stringify(listResult(id, ["read", "write", "delete"])),
				"application/json",
				controls,
			);
			expect(names(JSON.parse(out))).toEqual(["read"]);
		}
	});

	it("filters every SSE event, with CR, CRLF and LF endings and a BOM", () => {
		const a = JSON.stringify(listResult(1, ["read", "delete"]));
		const b = JSON.stringify(listResult(9, ["delete"]));
		const sse = `\uFEFFevent: message\rdata: ${a}\r\rid: 7\r\ndata: ${b}\r\n\r\n`;
		const out = filterMcpAppToolsListBody(sse, "text/event-stream", controls);
		const events = out.split("\n\n").filter(Boolean);
		expect(events[0]?.startsWith("event: message\n")).toBe(true);
		expect(names(JSON.parse(events[0]?.split("data: ")[1] ?? ""))).toEqual(["read"]);
		expect(events[1]?.startsWith("id: 7\n")).toBe(true);
		expect(names(JSON.parse(events[1]?.split("data: ")[1] ?? ""))).toEqual([]);
	});

	it("never passes an unparseable tool list through", () => {
		expect(filterMcpAppToolsListBody('{"result":{"tools":[', "application/json", controls)).toBe(
			"",
		);
		expect(filterMcpAppToolsListBody("not json", "application/json", controls)).toBe("not json");
		const sse = 'data: {"result":{"tools":[{"name":"delete"}\n\ndata: ping\n\n';
		expect(filterMcpAppToolsListBody(sse, "text/event-stream", controls)).toBe("data: ping\n\n");
	});
});

describe("createMcpAppToolsListSseFilter", () => {
	const controls = { allowTools: ["read"] };

	it("filters per event across chunk boundaries, including a split CRLF and BOM", async () => {
		const list = JSON.stringify(listResult(3, ["read", "delete"]));
		const out = await pipe(
			["\uFEFF", "id: 4\r", `\ndata: ${list.slice(0, 10)}`, `${list.slice(10)}\r`, "\n\r\n"],
			controls,
		);
		expect(out.startsWith("id: 4\n")).toBe(true);
		expect(names(JSON.parse(out.split("data: ")[1] ?? ""))).toEqual(["read"]);
	});

	it("streams a finished event before a later one arrives", async () => {
		const enc = new TextEncoder();
		let push: ((s: string) => void) | undefined;
		const source = new ReadableStream<Uint8Array>({
			start(c) {
				push = (s) => c.enqueue(enc.encode(s));
			},
		});
		const reader = source.pipeThrough(createMcpAppToolsListSseFilter(controls)).getReader();
		push?.('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toContain('"id":1');
		await reader.cancel();
	});

	it("errors instead of passing an oversized or stalled event", async () => {
		const big = createMcpAppToolsListSseFilter(controls, { maxEventBytes: 16 });
		const w = big.writable.getWriter();
		void w.write(new TextEncoder().encode("data: 01234567890123456789")).catch(() => {});
		await expect(big.readable.getReader().read()).rejects.toThrow("limit");

		const slow = createMcpAppToolsListSseFilter(controls, { maxEventMs: 20 });
		const sw = slow.writable.getWriter();
		void sw.write(new TextEncoder().encode('data: {"result":')).catch(() => {});
		await expect(slow.readable.getReader().read()).rejects.toThrow("incomplete");
	});

	it("counts the event limit in UTF-8 bytes, not UTF-16 units", async () => {
		// 8 characters, 24 bytes: over a 16-byte limit.
		const wide = createMcpAppToolsListSseFilter(controls, { maxEventBytes: 16 });
		const w = wide.writable.getWriter();
		void w.write(new TextEncoder().encode("字".repeat(8))).catch(() => {});
		await expect(wide.readable.getReader().read()).rejects.toThrow("limit");
	});
});

describe("readMcpAppBodyBounded", () => {
	it("returns null past the size or time bound", async () => {
		expect(await readMcpAppBodyBounded(new Response("abcdef").body, 3)).toBeNull();
		expect(await readMcpAppBodyBounded(new Response("abc").body, 3)).toBe("abc");
		const stalled = new ReadableStream<Uint8Array>({ start() {} });
		expect(await readMcpAppBodyBounded(stalled, 100, 20)).toBeNull();
	});
});

describe("intersectAllowTools", () => {
	it("keeps only tools every present list allows", () => {
		expect(intersectAllowTools(undefined, undefined)).toBeUndefined();
		expect(intersectAllowTools(["a", "b"], undefined, ["b", "c"])).toEqual(["b"]);
		expect(intersectAllowTools(undefined, ["a"])).toEqual(["a"]);
		expect(intersectAllowTools(["a"], [])).toEqual([]);
	});
});

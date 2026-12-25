import { describe, expect, it } from "bun:test";
import { ApprovalQueue } from "../mcp/approval";

const request = (name: string) => ({
	serverName: "admin",
	toolName: "destroy",
	callName: "boundless_mcp_admin_destroy",
	arguments: { name },
});

describe("ApprovalQueue", () => {
	it("settles each approval once, FIFO, and ignores later answers", async () => {
		const queue = new ApprovalQueue();
		const first = queue.approve(request("a"), new AbortController().signal);
		const second = queue.approve(request("b"), new AbortController().signal);
		const head = queue.current();
		expect(head?.argumentsText).toContain('"name": "a"');
		expect(queue.respond(head?.id ?? -1, true)).toBe(true);
		expect(queue.respond(head?.id ?? -1, false)).toBe(false);
		expect(await first).toBe(true);
		expect(queue.current()?.argumentsText).toContain('"name": "b"');
		expect(queue.respond(999, true)).toBe(false);
		queue.refuseAll();
		expect(await second).toBe(false);
		expect(queue.current()).toBeNull();
	});

	it("refuses and withdraws the prompt when the call aborts", async () => {
		const queue = new ApprovalQueue();
		const controller = new AbortController();
		const pending = queue.approve(request("a"), controller.signal);
		const id = queue.current()?.id ?? -1;
		controller.abort();
		expect(await pending).toBe(false);
		expect(queue.current()).toBeNull();
		expect(queue.respond(id, true)).toBe(false);
		expect(await queue.approve(request("b"), controller.signal)).toBe(false);
	});
});

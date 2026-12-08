import { describe, expect, it } from "bun:test";
import { render } from "ink-testing-library";
import React from "react";
import { ElicitationQueue } from "../../../mcp/elicitation";
import { ElicitationPrompt } from "../ElicitationPrompt";

const tick = () => new Promise((r) => setTimeout(r, 20));

async function type(stdin: { write: (s: string) => void }, text: string): Promise<void> {
	for (const ch of text) {
		stdin.write(ch);
		await tick();
	}
}

describe("ElicitationPrompt", () => {
	it("renders nothing with an empty queue", () => {
		const queue = new ElicitationQueue();
		expect(render(React.createElement(ElicitationPrompt, { queue })).lastFrame()).toBe("");
	});

	it("walks form fields, re-prompts on errors, maps option numbers, and accepts", async () => {
		const queue = new ElicitationQueue();
		const { stdin, lastFrame } = render(React.createElement(ElicitationPrompt, { queue }));
		const answer = queue.handle({
			serverName: "srv",
			params: {
				mode: "form",
				message: "Configure",
				requestedSchema: {
					type: "object",
					properties: {
						name: { type: "string", title: "Name", description: "your name" },
						shade: { type: "string", enum: ["red", "blue"] },
						ok: { type: "boolean" },
						n: { type: "integer", default: 3 },
					},
					required: ["name"],
				},
			},
		});
		await tick();
		expect(lastFrame()).toContain("Input requested by srv");
		expect(lastFrame()).toContain("[1/4] Name *");
		stdin.write("\r");
		await tick();
		expect(lastFrame()).toContain("Name is required");
		await type(stdin, "Adx");
		stdin.write("\x7f");
		await tick();
		await type(stdin, "a\r");
		expect(lastFrame()).toContain("2. blue");
		await type(stdin, "2\r");
		await type(stdin, "maybe\r");
		expect(lastFrame()).toContain("expected yes or no");
		stdin.write("\x7f\x7f\x7f\x7f\x7f");
		await tick();
		await type(stdin, "y\r");
		expect(lastFrame()).toContain("[3]");
		stdin.write("\r");
		expect(await answer).toEqual({
			action: "accept",
			content: { name: "Ada", shade: "blue", ok: true, n: 3 },
		});
	});

	it("skips an optional empty field, auto-accepts empty forms, and declines with Ctrl-D", async () => {
		const queue = new ElicitationQueue();
		const { stdin } = render(React.createElement(ElicitationPrompt, { queue }));
		const empty = queue.handle({
			serverName: "s",
			params: { mode: "form", message: "ok?", requestedSchema: { type: "object", properties: {} } },
		});
		expect(await empty).toEqual({ action: "accept", content: {} });
		const optional = queue.handle({
			serverName: "s",
			params: {
				mode: "form",
				message: "opt",
				requestedSchema: { type: "object", properties: { note: { type: "string" } } },
			},
		});
		await tick();
		stdin.write("\r");
		expect(await optional).toEqual({ action: "accept", content: {} });
		const declined = queue.handle({
			serverName: "s",
			params: {
				mode: "form",
				message: "q",
				requestedSchema: { type: "object", properties: { a: { type: "string" } } },
			},
		});
		await tick();
		stdin.write("\x04");
		expect(await declined).toEqual({ action: "decline" });
	});

	it("handles url mode: Enter accepts, d declines, Esc cancels", async () => {
		const queue = new ElicitationQueue();
		const { stdin, lastFrame } = render(React.createElement(ElicitationPrompt, { queue }));
		const url = (message: string) =>
			queue.handle({
				serverName: "s",
				params: { mode: "url", message, url: "https://example.com/x", elicitationId: "e" },
			});
		const a = url("one");
		await tick();
		expect(lastFrame()).toContain("Action requested by s");
		expect(lastFrame()).toContain("https://example.com/x");
		stdin.write("\r");
		expect(await a).toEqual({ action: "accept" });
		const b = url("two");
		await tick();
		stdin.write("d");
		expect(await b).toEqual({ action: "decline" });
		const c = url("three");
		await tick();
		stdin.write("\x1b");
		await new Promise((r) => setTimeout(r, 100));
		expect(await c).toEqual({ action: "cancel" });
	});
});

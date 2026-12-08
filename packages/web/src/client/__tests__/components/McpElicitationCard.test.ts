import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

const formElicitation = {
	id: "el-1",
	serverName: "notion",
	threadId: "t1",
	mode: "form",
	message: "Configure the export",
	requestedSchema: {
		type: "object",
		properties: {
			name: { type: "string", title: "Name", description: "file name" },
			count: { type: "integer" },
			color: { type: "string", enum: ["red", "blue"] },
			ok: { type: "boolean" },
			tags: { type: "array", items: { enum: ["a", "b"] } },
		},
		required: ["name"],
	},
	createdAt: "2026-12-08T00:00:00.000Z",
	expiresAt: "2026-12-08T00:10:00.000Z",
};

const urlElicitation = {
	id: "el-2",
	serverName: "github",
	threadId: null,
	mode: "url",
	message: "Sign in",
	url: "https://example.com/auth",
	elicitationId: "e",
	createdAt: "2026-12-08T00:00:00.000Z",
	expiresAt: "2026-12-08T00:10:00.000Z",
};

async function mountCard(pending: unknown[]) {
	if (!dom) throw new Error("dom not installed");
	dom.route("GET", "/api/mcp/elicitations", () => ({ elicitations: pending }));
	const Card = (await import("../../components/McpElicitationCard.svelte")).default;
	const mounted = await dom.mount(Card, {});
	await dom.settle();
	return mounted;
}

function input(target: Element, name: string): HTMLInputElement {
	return target.querySelector(`[name="${name}"]`) as HTMLInputElement;
}

describe("McpElicitationCard", () => {
	it("renders nothing when there are no pending elicitations", async () => {
		dom = installDom();
		const { target } = await mountCard([]);
		expect(target.querySelector(".elicitation-list")).toBeNull();
		// The first mount pays the cold Svelte compile; the 5s default flakes.
	}, 15000);

	it("shows a load error", async () => {
		dom = installDom();
		dom.route("GET", "/api/mcp/elicitations", () => new Response("nope", { status: 500 }));
		const Card = (await import("../../components/McpElicitationCard.svelte")).default;
		const { target } = await dom.mount(Card, {});
		await dom.settle();
		expect(target.querySelector(".elicitation-error")).not.toBeNull();
	});

	it("renders form fields, blocks an invalid submit, then posts validated content", async () => {
		dom = installDom();
		const bodies: unknown[] = [];
		dom.route("POST", "/api/mcp/elicitations/el-1/respond", (req) => {
			bodies.push(req.body);
			return { ok: true };
		});
		const { target } = await mountCard([formElicitation]);
		expect(target.textContent).toContain("Input requested");
		expect(target.textContent).toContain("notion");
		expect(target.textContent).toContain("file name");
		expect(target.querySelector("select")).not.toBeNull();

		const submit = target.querySelector(".actions button") as HTMLButtonElement;
		await dom.fire(submit, "click");
		expect(target.querySelector(".row-error")?.textContent).toContain("name: required");
		expect(bodies).toEqual([]);

		const name = input(target, "name");
		name.value = "report";
		await dom.fire(name, "input");
		const count = input(target, "count");
		count.value = "4";
		await dom.fire(count, "input");
		const select = target.querySelector("select") as HTMLSelectElement;
		select.value = "blue";
		await dom.fire(select, "change");
		const ok = input(target, "ok");
		ok.checked = true;
		await dom.fire(ok, "change");
		const tagA = input(target, "tags:a");
		tagA.checked = true;
		await dom.fire(tagA, "change");
		const tagB = input(target, "tags:b");
		tagB.checked = true;
		await dom.fire(tagB, "change");
		tagB.checked = false;
		await dom.fire(tagB, "change");
		await dom.fire(submit, "click");
		await dom.settle();
		expect(bodies).toEqual([
			{
				action: "accept",
				content: { name: "report", count: 4, color: "blue", ok: true, tags: ["a"] },
			},
		]);
		expect(target.querySelector(".elicitation-list")).toBeNull();
	});

	it("renders url mode and declines; surfaces a respond failure", async () => {
		dom = installDom();
		const bodies: unknown[] = [];
		let fail = true;
		dom.route("POST", "/api/mcp/elicitations/el-2/respond", (req) => {
			bodies.push(req.body);
			if (fail) return new Response(JSON.stringify({ error: "gone" }), { status: 404 });
			return { ok: true };
		});
		const { target } = await mountCard([urlElicitation]);
		expect(target.textContent).toContain("Action requested");
		const link = target.querySelector(".url a") as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("https://example.com/auth");
		const [, decline, cancel] = [
			...target.querySelectorAll(".actions button"),
		] as HTMLButtonElement[];
		await dom.fire(cancel as HTMLButtonElement, "click");
		await dom.settle();
		expect(target.querySelector(".row-error")).not.toBeNull();
		fail = false;
		await dom.fire(decline as HTMLButtonElement, "click");
		await dom.settle();
		expect(bodies).toEqual([{ action: "cancel" }, { action: "decline" }]);
		expect(target.querySelector(".elicitation-list")).toBeNull();
	});

	it("reloads when mcp_elicitations:updated arrives over WebSocket", async () => {
		dom = installDom();
		let pending: unknown[] = [];
		dom.route("GET", "/api/mcp/elicitations", () => ({ elicitations: pending }));
		const { client } = await import("../../lib/bound");
		const Card = (await import("../../components/McpElicitationCard.svelte")).default;
		const { target, unmount } = await dom.mount(Card, {});
		await dom.settle();
		expect(target.querySelector(".elicitation-list")).toBeNull();
		pending = [urlElicitation];
		(client as unknown as { emit: (event: string, data: unknown) => void }).emit(
			"mcp_elicitations:updated",
			{ kind: "created", elicitation: urlElicitation },
		);
		await dom.settle();
		expect(target.querySelector(".elicitation-list")).not.toBeNull();
		unmount();
	});
});

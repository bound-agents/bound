import { describe, expect, it } from "bun:test";
import { McpElicitationBroker } from "@bound/agent";
import { TypedEventEmitter } from "@bound/shared";
import { createMcpElicitationsRoutes } from "../mcp-elicitations";

function setup() {
	const broker = new McpElicitationBroker({
		eventBus: new TypedEventEmitter(),
		hasInteractiveSurface: () => true,
	});
	const app = createMcpElicitationsRoutes(broker);
	const pending = broker.handle({
		serverName: "srv",
		threadId: "t1",
		params: {
			mode: "form",
			message: "Name?",
			requestedSchema: {
				type: "object",
				properties: { name: { type: "string" } },
				required: ["name"],
			},
		},
	});
	const id = broker.list()[0]?.id ?? "";
	return { app, pending, id };
}

function post(app: ReturnType<typeof setup>["app"], path: string, body: string) {
	return app.request(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	});
}

describe("mcp elicitations routes (#525)", () => {
	it("lists and reads pending elicitations", async () => {
		const { app, id } = setup();
		const list = (await (await app.request("/")).json()) as { elicitations: Array<{ id: string }> };
		expect(list.elicitations.map((e) => e.id)).toEqual([id]);
		const one = await app.request(`/${id}`);
		expect(one.status).toBe(200);
		expect(
			((await one.json()) as { elicitation: { serverName: string } }).elicitation.serverName,
		).toBe("srv");
		expect((await app.request("/missing")).status).toBe(404);
	});

	it("validates the body and settles the elicitation", async () => {
		const { app, id, pending } = setup();
		expect((await post(app, `/${id}/respond`, "{nope")).status).toBe(400);
		expect((await post(app, `/${id}/respond`, "null")).status).toBe(400);
		expect((await post(app, `/${id}/respond`, JSON.stringify({ action: "maybe" }))).status).toBe(
			400,
		);
		const invalid = await post(
			app,
			`/${id}/respond`,
			JSON.stringify({ action: "accept", content: {} }),
		);
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "name: required" });
		expect(
			(await post(app, "/missing/respond", JSON.stringify({ action: "decline" }))).status,
		).toBe(404);
		const ok = await post(
			app,
			`/${id}/respond`,
			JSON.stringify({ action: "accept", content: { name: "Ada" } }),
		);
		expect(await ok.json()).toEqual({ ok: true });
		expect(await pending).toEqual({ action: "accept", content: { name: "Ada" } });
	});

	it("reports an empty list and 503 without a broker", async () => {
		const app = createMcpElicitationsRoutes(null);
		expect(await (await app.request("/")).json()).toEqual({ elicitations: [] });
		expect((await app.request("/x")).status).toBe(404);
		expect(
			(await post(app as never, "/x/respond", JSON.stringify({ action: "decline" }))).status,
		).toBe(503);
	});
});

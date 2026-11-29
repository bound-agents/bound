import { afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

let dom: ReturnType<typeof installDom> | null = null;

afterEach(() => {
	dom?.teardown();
	dom = null;
});

type PersonaResponse = { persona: string; modified_at: string | null; max_bytes: number };

type AgentNameResponse = {
	agent_name: string | null;
	modified_at: string | null;
	max_length: number;
};

async function mountWith(
	loadHandler: () => PersonaResponse | Response,
	saveHandler?: () => unknown | Response,
	agentName: {
		load?: () => AgentNameResponse | Response;
		save?: () => unknown | Response;
	} = {},
) {
	dom = installDom();
	dom.route("GET", "/api/persona", loadHandler);
	if (saveHandler) dom.route("POST", "/api/persona", saveHandler);
	dom.route(
		"GET",
		"/api/agent-name",
		agentName.load ?? (() => ({ agent_name: null, modified_at: null, max_length: 64 })),
	);
	if (agentName.save) dom.route("POST", "/api/agent-name", agentName.save);
	const PersonaView = (await import("../../views/PersonaView.svelte")).default;
	const mounted = await dom.mount(PersonaView, {});
	await dom.settle();
	return mounted;
}

function okPersona(overrides: Partial<PersonaResponse> = {}): PersonaResponse {
	return {
		persona: "You are a helpful agent.",
		modified_at: "2026-03-01T00:00:00.000Z",
		max_bytes: 64 * 1024,
		...overrides,
	};
}

describe("PersonaView", () => {
	it("loads the persona and fills the editor", async () => {
		const { target } = await mountWith(() => okPersona({ persona: "voice text" }));
		expect(dom?.requests.some((r) => r.method === "GET" && r.path === "/api/persona")).toBe(true);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		expect(editor).not.toBeNull();
		expect(editor.value).toBe("voice text");
		// Byte count shown.
		expect(target.querySelector(".count")?.textContent).toContain("/");
		// "last set" meta rendered from modified_at.
		expect(target.querySelector(".meta")?.textContent).toContain("last set");
	});

	it("surfaces a load error when the GET fails", async () => {
		const { target } = await mountWith(() => new Response("boom", { status: 500 }));
		expect(target.querySelector(".err:not(.name-err)")?.textContent).toContain("HTTP 500");
		// Editor still renders (loading finished).
		expect(target.querySelector("textarea.editor")).not.toBeNull();
	});

	it("marks the editor dirty on edit and enables Save/Revert", async () => {
		const { target } = await mountWith(() => okPersona({ persona: "orig" }));
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		const buttons = [...target.querySelectorAll("button")];
		const save = buttons.find((b) => b.textContent?.includes("Save")) as HTMLButtonElement;
		const revert = buttons.find((b) => b.textContent?.includes("Revert")) as HTMLButtonElement;
		// Initially clean → both disabled.
		expect(save.disabled).toBe(true);
		expect(revert.disabled).toBe(true);
		await dom?.type(editor, "orig changed");
		expect(save.disabled).toBe(false);
		expect(revert.disabled).toBe(false);
	});

	it("reverts to the original text and re-disables the buttons", async () => {
		const { target } = await mountWith(() => okPersona({ persona: "orig" }));
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "orig changed");
		const revert = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Revert"),
		) as HTMLButtonElement;
		await dom?.fire(revert, "click");
		expect(editor.value).toBe("orig");
		expect(revert.disabled).toBe(true);
	});

	it("saves the edited persona via POST and shows the propagation confirmation", async () => {
		let saved: unknown = null;
		const { target } = await mountWith(
			() => okPersona({ persona: "orig" }),
			() => {
				saved = true;
				return { ok: true };
			},
		);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "new voice");
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		await dom?.fire(save, "click");
		const post = dom?.requests.find((r) => r.method === "POST" && r.path === "/api/persona");
		expect(post).not.toBeUndefined();
		expect((post?.body as { persona: string }).persona).toBe("new voice");
		expect(saved).toBe(true);
		// After save, the editor is clean again and the ok banner shows.
		expect(target.querySelector(".ok")?.textContent).toContain("Syncing to cluster.");
	});

	it("surfaces a save error returned by the API", async () => {
		const { target } = await mountWith(
			() => okPersona({ persona: "orig" }),
			() => new Response(JSON.stringify({ error: "server refused" }), { status: 400 }),
		);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "new voice");
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		await dom?.fire(save, "click");
		expect(target.querySelector(".err")?.textContent).toContain("server refused");
	});

	it("shows an over-cap warning and disables Save when the persona exceeds max_bytes", async () => {
		const { target } = await mountWith(() => okPersona({ persona: "orig", max_bytes: 10 }));
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "this is clearly longer than ten bytes");
		expect(target.querySelector(".err")?.textContent).toContain("Over the");
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		expect(save.disabled).toBe(true);
		// The byte count is marked over.
		expect(target.querySelector(".count.over")).not.toBeNull();
	});

	it("keeps Save disabled while the text is unchanged (no save path while clean)", async () => {
		const { target } = await mountWith(
			() => okPersona({ persona: "orig" }),
			() => ({ ok: true }),
		);
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		// Clean → Save disabled, so the user has no path to POST an unchanged persona.
		expect(save.disabled).toBe(true);
		expect(dom?.requests.some((r) => r.method === "POST")).toBe(false);
	});
	it("sends expected_modified_at and adopts the server modified_at on save", async () => {
		let sent: Record<string, unknown> | null = null;
		const { target } = await mountWith(
			() => okPersona({ persona: "orig" }),
			() => ({ ok: true, bytes: 3, modified_at: "2026-11-25T12:00:00.000Z" }),
		);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "new");
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		await dom?.fire(save, "click");
		await dom?.settle();
		const req = dom?.requests.find((r) => r.method === "POST" && r.path === "/api/persona");
		sent = (req?.body ?? null) as Record<string, unknown> | null;
		if (typeof sent === "string") sent = JSON.parse(sent);
		expect(sent?.expected_modified_at).toBe("2026-03-01T00:00:00.000Z");
		expect(target.querySelector(".conflict")).toBeNull();
		expect(target.querySelector(".ok")).not.toBeNull();
	});

	it("shows a conflict banner with Reload latest on 409", async () => {
		const { target } = await mountWith(
			() => okPersona({ persona: "orig" }),
			() =>
				new Response(JSON.stringify({ error: "changed", modified_at: "x", content: "theirs" }), {
					status: 409,
					headers: { "content-type": "application/json" },
				}),
		);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		await dom?.type(editor, "mine");
		const save = [...target.querySelectorAll("button")].find((b) =>
			b.textContent?.includes("Save"),
		) as HTMLButtonElement;
		await dom?.fire(save, "click");
		await dom?.settle();
		const banner = target.querySelector(".conflict");
		expect(banner).not.toBeNull();
		expect(banner?.textContent).toContain("Reload latest");
	});
});

describe("PersonaView main-agent name (#339)", () => {
	const nameInput = (target: HTMLElement) =>
		target.querySelector("#agent-name-input") as HTMLInputElement;
	const button = (target: HTMLElement, text: string) =>
		[...target.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === text,
		) as HTMLButtonElement;
	const namePosts = () =>
		dom?.requests.filter((r) => r.method === "POST" && r.path === "/api/agent-name") ?? [];

	it("renders the name field above the persona editor, filled from the API", async () => {
		const { target } = await mountWith(() => okPersona(), undefined, {
			load: () => ({
				agent_name: "Polaris",
				modified_at: "2026-11-29T00:00:00.000Z",
				max_length: 64,
			}),
		});
		const input = nameInput(target);
		expect(input).not.toBeNull();
		expect(input.value).toBe("Polaris");
		expect(input.maxLength).toBe(64);
		const editor = target.querySelector("textarea.editor") as HTMLTextAreaElement;
		// The name field precedes the persona editor in document order.
		expect(input.compareDocumentPosition(editor) & 4).toBe(4);
		expect(button(target, "Save name").disabled).toBe(true);
		expect(button(target, "Clear").disabled).toBe(false);
	});

	it("saves a trimmed name and confirms", async () => {
		const { target } = await mountWith(() => okPersona(), undefined, {
			save: () => ({ ok: true, agent_name: "Vega" }),
		});
		await dom?.type(nameInput(target), "  Vega  ");
		const save = button(target, "Save name");
		expect(save.disabled).toBe(false);
		await dom?.fire(save, "click");
		await dom?.settle();
		expect(namePosts().map((r) => r.body)).toEqual([{ agent_name: "Vega" }]);
		expect(nameInput(target).value).toBe("Vega");
		expect(target.querySelector(".name-ok")?.textContent).toContain("Name saved");
	});

	it("clears the name to the default with the Clear button", async () => {
		const { target } = await mountWith(() => okPersona(), undefined, {
			load: () => ({ agent_name: "Polaris", modified_at: null, max_length: 64 }),
			save: () => ({ ok: true, agent_name: null }),
		});
		await dom?.fire(button(target, "Clear"), "click");
		await dom?.settle();
		expect(namePosts().map((r) => r.body)).toEqual([{ agent_name: null }]);
		expect(nameInput(target).value).toBe("");
		expect(button(target, "Clear").disabled).toBe(true);
	});

	it("sends null when an existing name is saved empty", async () => {
		const { target } = await mountWith(() => okPersona(), undefined, {
			load: () => ({ agent_name: "Polaris", modified_at: null, max_length: 64 }),
			save: () => ({ ok: true, agent_name: null }),
		});
		await dom?.type(nameInput(target), "   ");
		await dom?.fire(button(target, "Save name"), "click");
		await dom?.settle();
		expect(namePosts().map((r) => r.body)).toEqual([{ agent_name: null }]);
	});

	it("shows the server's validation error without disturbing the persona editor", async () => {
		const { target } = await mountWith(() => okPersona({ persona: "voice" }), undefined, {
			save: () =>
				new Response(JSON.stringify({ error: "agent name must not contain control characters" }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
		});
		await dom?.type(nameInput(target), "bad");
		await dom?.fire(button(target, "Save name"), "click");
		await dom?.settle();
		expect(target.querySelector(".name-err")?.textContent).toContain("control characters");
		expect((target.querySelector("textarea.editor") as HTMLTextAreaElement).value).toBe("voice");
		expect(target.querySelector(".name-ok")).toBeNull();
	});

	it("surfaces a load failure for the name in its own error slot", async () => {
		const { target } = await mountWith(() => okPersona(), undefined, {
			load: () => new Response("nope", { status: 500 }),
		});
		expect(target.querySelector(".name-err")?.textContent).toContain("HTTP 500");
		expect(target.querySelector("textarea.editor")).not.toBeNull();
	});
});

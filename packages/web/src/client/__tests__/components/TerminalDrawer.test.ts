import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { client } from "../../lib/bound";
import { installDom } from "../harness/dom";

const dom = installDom({ url: "http://localhost/#/advisories" });
afterAll(() => dom.teardown());

let mounted: { unmount: () => void } | null = null;
const spies: Array<{ mockRestore(): void }> = [];
let overriddenState = false;

function setConnectionState(getter: () => "disconnected" | "connecting" | "connected") {
	Object.defineProperty(client, "connectionState", {
		configurable: true,
		get: getter,
	});
	overriddenState = true;
}

afterEach(() => {
	mounted?.unmount();
	mounted = null;
	for (const s of spies.splice(0)) s.mockRestore();
	if (overriddenState) {
		delete (client as unknown as Record<string, unknown>).connectionState;
		overriddenState = false;
	}
	dom.window.localStorage.clear();
});

async function mountDrawer(open = true) {
	const TerminalDrawer = (await import("../../components/TerminalDrawer.svelte")).default;
	const m = await dom.mount(TerminalDrawer, { open });
	mounted = m;
	await dom.settle();
	return m;
}

describe("TerminalDrawer", () => {
	it('renders "Open a shell" and connects the shared WebSocket on mount', async () => {
		const connectSpy = spyOn(client, "connect").mockImplementation(() => Promise.resolve());
		spies.push(connectSpy);

		const { target } = await mountDrawer(true);
		const emptyBtn = target.querySelector<HTMLButtonElement>(".empty .tab-new");
		expect(emptyBtn?.textContent?.trim()).toBe("Open a shell");
		expect(connectSpy).toHaveBeenCalled();
	});

	it("shows a dismissible workspace notice outside the shell pane", async () => {
		spies.push(spyOn(client, "connect").mockImplementation(() => Promise.resolve()));
		const { target } = await mountDrawer();
		const message = 'Terminal changes replaced concurrent edits: "/workspace/file"';
		client.handleWsMessage(JSON.stringify({ type: "terminal:notice", session_id: "t1", message }));
		await dom.settle();
		expect(target.querySelector('.workspace-notice [role="status"]')?.textContent).toBe(message);
		expect(target.querySelector(".panes .workspace-notice")).toBeNull();
		target.querySelector<HTMLButtonElement>(".workspace-notice button")?.click();
		await dom.settle();
		expect(target.querySelector(".workspace-notice")).toBeNull();
	});

	it("queues terminal:create until the WebSocket opens instead of silently dropping it", async () => {
		let state: "disconnected" | "connecting" | "connected" = "disconnected";
		const openHandlers: Array<() => void> = [];

		setConnectionState(() => state);
		spies.push(
			spyOn(client, "connect").mockImplementation(() => {
				state = "connecting";
				return Promise.resolve();
			}),
		);
		const origOn = client.on.bind(client);
		spies.push(
			spyOn(client, "on").mockImplementation(((
				event: string,
				handler: (...args: unknown[]) => void,
			) => {
				if (event === "open") openHandlers.push(handler as () => void);
				return origOn(event as never, handler as never);
			}) as typeof client.on),
		);
		const listSpy = spyOn(client, "listTerminals").mockImplementation(() => {});
		const createSpy = spyOn(client, "createTerminal").mockImplementation(() => {});
		spies.push(listSpy, createSpy);

		const { target } = await mountDrawer(true);
		const emptyBtn = target.querySelector<HTMLButtonElement>(".empty .tab-new");
		expect(emptyBtn).not.toBeNull();

		// Click while still connecting: must NOT drop or send into a closed socket.
		emptyBtn?.click();
		expect(createSpy).not.toHaveBeenCalled();

		// Once the socket opens, listTerminals and the queued createTerminal both fire.
		state = "connected";
		for (const h of openHandlers) h();
		expect(listSpy).toHaveBeenCalledTimes(1);
		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(createSpy.mock.calls[0]?.[0]).toMatchObject({ cols: 80, rows: 24 });
	});

	it("dispatches terminal:create immediately when already connected", async () => {
		setConnectionState(() => "connected");
		spies.push(spyOn(client, "connect").mockImplementation(() => Promise.resolve()));
		const listSpy = spyOn(client, "listTerminals").mockImplementation(() => {});
		const createSpy = spyOn(client, "createTerminal").mockImplementation(() => {});
		spies.push(listSpy, createSpy);

		const { target } = await mountDrawer(true);
		expect(listSpy).toHaveBeenCalledTimes(1);

		target.querySelector<HTMLButtonElement>(".empty .tab-new")?.click();
		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(createSpy.mock.calls[0]?.[0]).toMatchObject({ cols: 80, rows: 24 });
	});
});

import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { installDom } from "../harness/dom";

const dom = installDom();
afterAll(() => dom.teardown());
const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

async function mountLoading(props: Record<string, unknown> = {}) {
	const LoadingState = (await import("../../components/LoadingState.svelte")).default;
	const handle = await dom.mount(LoadingState, props);
	unmounts.push(handle.unmount);
	await dom.settle();
	return handle;
}

describe("LoadingState", () => {
	it("renders row skeletons by default with accessible status semantics", async () => {
		const { target } = await mountLoading({ label: "Loading MCP servers…", rows: 5 });
		const status = target.querySelector('[role="status"]');
		expect(status).not.toBeNull();
		expect(status?.getAttribute("aria-busy")).toBe("true");
		expect(target.textContent).toContain("Loading MCP servers…");
		expect(target.querySelectorAll(".skel-row")).toHaveLength(5);
	});

	it("renders table skeletons for tabular panels", async () => {
		const { target } = await mountLoading({
			label: "Loading credentials…",
			variant: "table",
			rows: 3,
		});
		expect(target.textContent).toContain("Loading credentials…");
		expect(target.querySelector(".skel-thead")).not.toBeNull();
		expect(target.querySelectorAll(".skel-tr")).toHaveLength(3);
	});

	it("renders a compact animated rail for bar variant", async () => {
		const { target } = await mountLoading({ label: "Loading interchanges…", variant: "bar" });
		expect(target.textContent).toContain("Loading interchanges…");
		expect(target.querySelector(".loading-rail")).not.toBeNull();
		expect(target.querySelectorAll(".skel-row")).toHaveLength(0);
	});
});

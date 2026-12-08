import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { createRawSnippet } from "svelte";
import { installDom } from "../harness/dom";

const dom = installDom();
afterAll(() => dom.teardown());

const unmounts: Array<() => void> = [];
afterEach(() => {
	for (const u of unmounts.splice(0)) u();
});

const OPTIONS = createRawSnippet(() => ({
	render: () =>
		'<optgroup label="Letters"><option value="a">Alpha</option><option value="b">Beta</option><option value="c">Gamma</option></optgroup>',
}));

async function mountSelect(props: Record<string, unknown>) {
	const Select = (await import("../../components/Select.svelte")).default;
	const handle = await dom.mount(Select, { children: OPTIONS, ...props });
	unmounts.push(handle.unmount);
	return handle;
}

describe("Select", () => {
	it("renders options, initial value, aria-label, and modifier classes", async () => {
		const { target } = await mountSelect({
			value: "b",
			ariaLabel: "Pick letter",
			size: "sm",
			fullWidth: true,
			mono: true,
		});
		const wrap = target.querySelector(".select-wrap") as HTMLElement;
		const select = target.querySelector("select") as HTMLSelectElement;
		expect(wrap.classList.contains("sm")).toBe(true);
		expect(wrap.classList.contains("full")).toBe(true);
		expect(select.classList.contains("mono")).toBe(true);
		expect(select.getAttribute("aria-label")).toBe("Pick letter");
		expect(select.value).toBe("b");
	});

	it("fires onchange with the newly selected value", async () => {
		const seen: string[] = [];
		const { target } = await mountSelect({
			value: "a",
			onchange: (v: string) => seen.push(v),
		});
		const select = target.querySelector("select") as HTMLSelectElement;
		select.value = "c";
		await dom.fire(select, "change");
		expect(seen).toEqual(["c"]);
	});

	it("marks the wrapper disabled when disabled is true", async () => {
		const { target } = await mountSelect({ value: "a", disabled: true });
		const wrap = target.querySelector(".select-wrap") as HTMLElement;
		const select = target.querySelector("select") as HTMLSelectElement;
		expect(wrap.classList.contains("disabled")).toBe(true);
		expect(select.disabled).toBe(true);
	});
});

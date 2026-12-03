import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";
import { type SgrMouseEvent, splitSgrMouseReports } from "../tui/util/fullscreen";
import { createFullscreenStdin } from "../tui/util/fullscreen-stdin";

describe("splitSgrMouseReports", () => {
	it("peels reports out and keeps every other byte", () => {
		const split = splitSgrMouseReports("ab\u001B[<64;1;2Mcd\u001B[<65;3;4M\u001B[A");
		expect(split.events.map((e) => (e.kind === "wheel" ? e.direction : "?"))).toEqual([
			"up",
			"down",
		]);
		expect(split.rest).toBe("abcd\u001B[A");
		expect(split.carry).toBe("");
	});

	it("carries a report split across chunks", () => {
		const first = splitSgrMouseReports("x\u001B[<64;1");
		expect(first.rest).toBe("x");
		expect(first.carry).toBe("\u001B[<64;1");
		const second = splitSgrMouseReports(";1My", first.carry);
		expect(second.events).toHaveLength(1);
		expect(second.rest).toBe("y");
	});

	it("never carries a bare trailing Escape keypress", () => {
		expect(splitSgrMouseReports("\u001B")).toEqual({ events: [], rest: "\u001B", carry: "" });
	});
});

describe("createFullscreenStdin", () => {
	it("forwards keys to Ink and mouse reports to the emitter", async () => {
		const source = Object.assign(new PassThrough(), {
			isTTY: true,
			rawModes: [] as boolean[],
			setRawMode(mode: boolean) {
				this.rawModes.push(mode);
			},
		});
		const seen: SgrMouseEvent[] = [];
		const proxy = createFullscreenStdin(source, (events) => seen.push(...events));
		expect(proxy.isTTY).toBe(true);
		proxy.setRawMode(true);
		const received: string[] = [];
		proxy.on("data", (chunk: Buffer) => received.push(chunk.toString()));
		source.write("hi\u001B[<65;9;9M");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(received.join("")).toBe("hi");
		expect(seen).toEqual([{ kind: "wheel", direction: "down", x: 9, y: 9 }]);
		proxy.setRawMode(false);
		source.write("ignored");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(received.join("")).toBe("hi");
		expect(source.rawModes).toEqual([true, false]);
		proxy.dispose();
	});
});

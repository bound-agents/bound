import { describe, expect, it } from "bun:test";
import {
	formatOffloadSize,
	parseOffloadStub,
	parseToolResultContent,
} from "../../lib/tool-result-content";

// #629: offloaded tool-result pointers parse into a compact summary and the
// agent-facing usage coaching never reaches the operator view.

function pointer(path: string, chars: number, tool: string): string {
	return `[Tool result offloaded: ${chars} characters from "${tool}"]
The full output was too large for the context window and has been saved to: ${path}
Use bash to read or filter it, e.g.:
  cat ${path} | head -100
  cat ${path} | grep "pattern"
  wc -l ${path}`;
}

describe("offload stub parsing", () => {
	it("extracts size, tool, and path", () => {
		const stub = parseOffloadStub(pointer("/home/user/.tool-results/t1.txt", 73212, "bms_bash"));
		expect(stub).toEqual({
			chars: 73212,
			tool: "bms_bash",
			path: "/home/user/.tool-results/t1.txt",
			available: true,
		});
	});

	it("recognizes the unavailable form", () => {
		const stub = parseOffloadStub(
			'[Tool result offload unavailable: 9000 characters from "query"]\nThe file was pruned.',
		);
		expect(stub?.available).toBe(false);
		expect(stub?.chars).toBe(9000);
		expect(stub?.tool).toBe("query");
	});

	it("returns null for ordinary text", () => {
		expect(parseOffloadStub("hello")).toBeNull();
		expect(parseOffloadStub("[Tool result offloaded: lots]")).toBeNull();
	});

	it("tags parsed results and drops the coaching prose for shell offloads", () => {
		const content = JSON.stringify([
			{ type: "text", text: "[boundless] host=h cwd=/x tool=boundless_bash" },
			{ type: "text", text: pointer("/tmp/bound-tool-results/u.txt", 60000, "boundless_bash") },
			{ type: "text", text: "[duration: 1.250s]" },
		]);
		const display = parseToolResultContent(content, "boundless_bash");
		expect(display.offload?.path).toBe("/tmp/bound-tool-results/u.txt");
		expect(display.offload?.tool).toBe("boundless_bash");
		// Offload wins over the shell stream projection.
		expect(display.shell).toBeUndefined();
		expect(display.duration).toBe("1.250s");
	});

	it("formats compact sizes", () => {
		expect(formatOffloadSize(912)).toBe("912 chars");
		expect(formatOffloadSize(73212)).toBe("73.2k chars");
		expect(formatOffloadSize(60000)).toBe("60k chars");
		expect(formatOffloadSize(2_500_000)).toBe("2.5M chars");
		expect(formatOffloadSize(null)).toBe("size unknown");
	});
});

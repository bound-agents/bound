import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	matchesPin,
	noticeFileName,
	renderByteList,
	renderEmbeddedModule,
	staticAarch64ElfProblem,
	tarCommand,
	zigHostKey,
} from "../stage-guest-tools";

const bytes = new TextEncoder().encode("jq");
const pin = {
	size: bytes.byteLength,
	sha256: createHash("sha256").update(bytes).digest("hex"),
};

/** A minimal 64-bit little-endian aarch64 ELF header with the given program header types. */
function elf(phTypes: number[], machine = 183): Uint8Array {
	const b = new Uint8Array(64 + phTypes.length * 56);
	const v = new DataView(b.buffer);
	v.setUint32(0, 0x7f454c46);
	b[4] = 2;
	b[5] = 1;
	v.setUint16(16, 2, true);
	v.setUint16(18, machine, true);
	v.setBigUint64(32, 64n, true);
	v.setUint16(54, 56, true);
	v.setUint16(56, phTypes.length, true);
	for (const [i, t] of phTypes.entries()) v.setUint32(64 + i * 56, t, true);
	return b;
}
describe("stage-guest-tools (#1030)", () => {
	test("matchesPin checks size and SHA-256", () => {
		expect(matchesPin(bytes, pin)).toBe(true);
		expect(matchesPin(new TextEncoder().encode("jx"), pin)).toBe(false);
		expect(matchesPin(new TextEncoder().encode("jqq"), pin)).toBe(false);
	});

	test("renders one file import per staged tool and per notice", () => {
		const src = renderEmbeddedModule([{ name: "jq", notices: ["COPYING", "musl-COPYRIGHT"] }]);
		expect(src).toContain('import tool0 from "./jq.guestbin" with { type: "file" };');
		expect(src).toContain('import tool0n0 from "./jq.COPYING.notice" with { type: "file" };');
		expect(src).toContain(
			'import tool0n1 from "./jq.musl-COPYRIGHT.notice" with { type: "file" };',
		);
		expect(src).toContain(
			'{ name: "jq", path: tool0, notices: [{ file: "COPYING", path: tool0n0 }, { file: "musl-COPYRIGHT", path: tool0n1 }] },',
		);
		expect(noticeFileName("jq", "COPYING")).toBe("jq.COPYING.notice");
		expect(renderEmbeddedModule([])).toContain("GUEST_TOOL_FILES");
	});

	test("maps every supported build host to Zig's name for it", () => {
		expect(zigHostKey("darwin", "arm64")).toBe("aarch64-macos");
		expect(zigHostKey("darwin", "x64")).toBe("x86_64-macos");
		expect(zigHostKey("linux", "arm64")).toBe("aarch64-linux");
		expect(zigHostKey("linux", "x64")).toBe("x86_64-linux");
		expect(zigHostKey("win32", "x64")).toBe("x86_64-windows");
		expect(zigHostKey("win32", "arm64")).toBe("aarch64-windows");
		expect(zigHostKey("freebsd", "x64")).toBeNull();
	});

	test("unpacks with the tar that ships with Windows, not one found on PATH (#1043)", () => {
		expect(tarCommand("win32", "D:\\Windows")).toBe("D:\\Windows\\System32\\tar.exe");
		expect(tarCommand("darwin")).toBe("tar");
		expect(tarCommand("linux")).toBe("tar");
	});

	test("accepts only a static aarch64 ELF", () => {
		expect(staticAarch64ElfProblem(elf([1, 1, 7]))).toBeNull();
		expect(staticAarch64ElfProblem(elf([1, 3]))).toContain("PT_INTERP");
		expect(staticAarch64ElfProblem(elf([1, 2]))).toContain("PT_DYNAMIC");
		expect(staticAarch64ElfProblem(elf([1], 62))).toBe("not an aarch64 ELF");
		expect(staticAarch64ElfProblem(new Uint8Array(64))).toBe("not an ELF file");
	});

	test("renders builtin.jq as the comma-separated byte list builtin.c includes", () => {
		expect(renderByteList(new TextEncoder().encode("def a: 1;"))).toBe(
			"100, 101, 102, 32, 97, 58, 32, 49, 59,\n",
		);
	});
});

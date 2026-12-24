import { expect, test } from "bun:test";
import { appendShellTail, createShellOutputBuffer } from "../shell-output";

test("coalesces and bounds output, filters split terminal sequences, and stops on close", async () => {
	const frames: string[] = [];
	const output = createShellOutputBuffer((stream, chunk) => frames.push(`${stream}:${chunk}`));
	output.write("stdout", "one\x1b[");
	output.write("stdout", "31m🔥\x1b]title");
	output.write("stdout", "\x1b\\\r\n");
	output.write("stderr", "two");
	output.write("stdout", "three");
	expect(frames).toEqual([]);
	await Bun.sleep(150);
	expect(frames).toEqual(["stdout:one🔥\n", "stderr:two", "stdout:three"]);
	output.write("stdout", "x".repeat(100_000));
	output.close();
	output.write("stdout", "late");
	await Bun.sleep(150);
	expect(frames).toHaveLength(4);
	expect(frames[3]).toBe(`stdout:${"x".repeat(4000)}`);
});

test("keeps at most 12 lines and does not cut a surrogate pair in half", () => {
	expect(appendShellTail("", `gone\n${"line\n".repeat(11)}last`)).toBe(
		`${"line\n".repeat(11)}last`,
	);
	expect(appendShellTail("", `🔥${"x".repeat(3999)}`)).toBe("x".repeat(3999));
});

/** Reading a saved shell output must not follow what a later command left at its path (#655). */

import { afterEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOffloadMessage } from "@bound/shared";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { resolveShellOutput } from "../shell-output";

const offloadDir = join(tmpdir(), "bound-tool-results");
const created: string[] = [];
const dirs: string[] = [];

afterEach(() => {
	for (const path of created.splice(0)) rmSync(path, { force: true });
	for (const dir of dirs.splice(0)) cleanupTmpDirSync(dir);
});

function offloadPath(): string {
	mkdirSync(offloadDir, { recursive: true });
	const path = join(offloadDir, `${randomUUID()}.txt`);
	created.push(path);
	return path;
}

function outside(name: string): string {
	const dir = mkdtempSync(join(tmpdir(), "acp-shell-output-"));
	dirs.push(dir);
	const path = join(dir, name);
	writeFileSync(path, "secret");
	return path;
}

const pointer = (path: string) => buildOffloadMessage(path, 6, "boundless_shell");

describe("local offload reads", () => {
	it.skipIf(process.platform === "win32")("does not follow a symlink", async () => {
		const path = offloadPath();
		symlinkSync(outside("private.txt"), path);
		const out = await resolveShellOutput(pointer(path), { kind: "local" });
		expect(out).not.toContain("secret");
		expect(out).toContain("Offloaded output unavailable");
	});

	it.skipIf(process.platform === "win32")(
		"does not follow a symlink without O_NOFOLLOW",
		async () => {
			const path = offloadPath();
			symlinkSync(outside("private.txt"), path);
			const out = await resolveShellOutput(pointer(path), {
				kind: "local",
				openFlags: { O_RDONLY: constants.O_RDONLY },
			});
			expect(out).not.toContain("secret");
			expect(out).toContain("Offloaded output unavailable");
		},
	);

	it("still reads a regular file without those flags", async () => {
		const path = offloadPath();
		writeFileSync(path, "plain");
		const out = await resolveShellOutput(pointer(path), {
			kind: "local",
			openFlags: { O_RDONLY: constants.O_RDONLY },
		});
		expect(out).toBe("plain");
	});

	// A blocking open cannot be interrupted in-process, so the read runs in a child.
	it.skipIf(process.platform === "win32")("does not hang on a FIFO", () => {
		const path = offloadPath();
		expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
		const script = `
			const { resolveShellOutput } = await import(${JSON.stringify(join(import.meta.dir, "../shell-output.ts"))});
			console.log(await resolveShellOutput(${JSON.stringify(pointer(path))}, { kind: "local" }));
		`;
		const child = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: join(import.meta.dir, "../../.."),
			timeout: 4_000,
		});
		expect(child.stdout.toString()).toContain("Offloaded output unavailable");
		expect(child.exitCode).toBe(0);
	});

	it("does not read a wrongly named file inside the offload directory", async () => {
		mkdirSync(offloadDir, { recursive: true });
		const path = join(offloadDir, `notes-${randomUUID()}.txt`);
		created.push(path);
		writeFileSync(path, "secret");
		expect(await resolveShellOutput(pointer(path), { kind: "local" })).not.toContain("secret");
	});

	it("does not read a correctly named file outside the offload directory", async () => {
		const path = outside(`${randomUUID()}.txt`);
		expect(await resolveShellOutput(pointer(path), { kind: "local" })).not.toContain("secret");
	});
});

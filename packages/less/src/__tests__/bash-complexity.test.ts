import { describe, expect, it } from "bun:test";
import { type BashSpawner, bashToolWithStreaming } from "../tools/bash";
import type { SandboxSpawnResult } from "../tools/sandbox-policy";
import type { ResolvedShell } from "../tools/shell";

const BASH: ResolvedShell = {
	command: "bash",
	execFlag: "-c",
	toolName: "boundless_bash",
	label: "POSIX shell (bash)",
};
const PWSH: ResolvedShell = {
	command: "pwsh",
	execFlag: "-Command",
	toolName: "boundless_pwsh",
	label: "PowerShell",
};
const CMD: ResolvedShell = {
	command: "cmd.exe",
	execFlag: "/c",
	toolName: "boundless_cmd",
	label: "Windows Command Prompt (cmd.exe)",
};

function emptyStream(): ReadableStream<Uint8Array> {
	return new ReadableStream({ start: (controller) => controller.close() });
}

/** Fake spawner that records every command it was asked to run. */
function recordingSpawner(): { spawn: BashSpawner; spawned: string[] } {
	const spawned: string[] = [];
	const spawn: BashSpawner = async (command) => {
		spawned.push(command);
		const proc: SandboxSpawnResult = {
			stdout: emptyStream(),
			stderr: emptyStream(),
			exited: Promise.resolve(0),
			pid: 0,
			kill: () => {},
		};
		return { proc };
	};
	return { spawn, spawned };
}

async function run(command: string, shell: ResolvedShell) {
	const { spawn, spawned } = recordingSpawner();
	const result = await bashToolWithStreaming({ command }, new AbortController().signal, "/", {
		shell,
		spawn,
	});
	const text = result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
	return { result, text, spawned };
}

describe("shell complexity check (#170)", () => {
	it("rejects a compound bash script without spawning and names the boundless tools", async () => {
		const { result, text, spawned } = await run("for f in *.ts; do cat $f; done", BASH);
		expect(result.isError).toBe(true);
		expect(spawned).toEqual([]);
		expect(text).toContain("a for loop");
		expect(text).toContain("not a security boundary");
		for (const tool of [
			"boundless_read",
			"boundless_search",
			"boundless_edit",
			"boundless_write",
			"boundless_processes",
		]) {
			expect(text).toContain(tool);
		}
	});

	it("rejects more than three simple commands in bash", async () => {
		const { result, text, spawned } = await run("a | b | c | d", BASH);
		expect(result.isError).toBe(true);
		expect(spawned).toEqual([]);
		expect(text).toContain("4 simple commands (limit 3)");
	});

	it("runs simple bash commands", async () => {
		const { result, spawned } = await run("git log --oneline | head -3", BASH);
		expect(result.isError).toBeUndefined();
		expect(spawned).toEqual(["git log --oneline | head -3"]);
	});

	it("fails open on bash that does not parse", async () => {
		const { result, spawned } = await run("if then fi ( a | b | c | d", BASH);
		expect(result.isError).toBeUndefined();
		expect(spawned).toHaveLength(1);
	});

	it("rejects compound PowerShell and runs simple PowerShell", async () => {
		const rejected = await run("foreach ($f in Get-ChildItem) { Get-Content $f }", PWSH);
		expect(rejected.result.isError).toBe(true);
		expect(rejected.spawned).toEqual([]);
		expect(rejected.text).toContain("a foreach loop");
		expect(rejected.text).toContain("boundless_read");

		const allowed = await run("Get-ChildItem | Select-Object -First 3", PWSH);
		expect(allowed.result.isError).toBeUndefined();
		expect(allowed.spawned).toHaveLength(1);
	});

	it("runs cmd.exe commands unanalysed", async () => {
		const compound = await run("for %f in (*.ts) do type %f & a & b & c", CMD);
		expect(compound.result.isError).toBeUndefined();
		expect(compound.spawned).toEqual(["for %f in (*.ts) do type %f & a & b & c"]);
	});

	it("runs the command unchanged and logs at debug when the analyzer throws", async () => {
		const throwing = () => {
			throw new Error("analyzer exploded");
		};
		for (const shell of [BASH, PWSH]) {
			const { spawn, spawned } = recordingSpawner();
			const debug: Array<[string, Record<string, unknown> | undefined]> = [];
			const command = "a | b | c | d";
			const result = await bashToolWithStreaming({ command }, new AbortController().signal, "/", {
				shell,
				spawn,
				checkComplexity: throwing,
				logger: {
					info: () => {},
					warn: () => {},
					debug: (event, fields) => debug.push([event, fields]),
				},
			});
			expect(result.isError).toBeUndefined();
			expect(spawned).toEqual([command]);
			expect(debug).toEqual([
				["shell_complexity_check_failed", { tool: shell.toolName, error: "analyzer exploded" }],
			]);
		}
	});
});

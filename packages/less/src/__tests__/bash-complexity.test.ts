import { describe, expect, it } from "bun:test";
import { type BashSpawner, bashToolWithStreaming, createBashTool } from "../tools/bash";
import { DISABLED_SANDBOX, type SandboxSpawnResult } from "../tools/sandbox-policy";
import { type ResolvedShell, resolveShell } from "../tools/shell";

const BASH: ResolvedShell = {
	command: "bash",
	execFlag: "-c",
	toolName: "boundless_shell",
	label: "POSIX shell (bash)",
	kind: "posix",
};
const PWSH: ResolvedShell = {
	command: "pwsh",
	execFlag: "-Command",
	toolName: "boundless_shell",
	label: "PowerShell",
	kind: "powershell",
};
const CMD: ResolvedShell = {
	command: "cmd.exe",
	execFlag: "/c",
	toolName: "boundless_shell",
	label: "Windows Command Prompt (cmd.exe)",
	kind: "cmd",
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
	it("rejects a compound bash script without spawning and names the specific tools", async () => {
		const { result, text, spawned } = await run("for f in *.ts; do cat $f; done", BASH);
		expect(result.isError).toBe(true);
		expect(spawned).toEqual([]);
		expect(text).toContain("a for loop");
		expect(text).toContain("not a security boundary");
		expect(text).toContain("every later shell call in this session");
		expect(text).toContain("boundless_read");
		expect(text).toContain("paths[]");
		expect(text).not.toContain("boundless_processes");
	});

	it("maps each detected construct to its dedicated tool (#700)", async () => {
		const write = await run("cat > out.txt <<'EOF'\nbody\nEOF", BASH);
		expect(write.text).toContain("a heredoc");
		expect(write.text).toContain("boundless_write");
		expect(write.text).not.toContain("boundless_search");

		const patch = await run("python3 - <<'EOF'\nopen('f').write('x')\nEOF", BASH);
		expect(patch.text).toContain("boundless_edit");

		const sed = await run("sed -i s/a/b/ f; a; b; c", BASH);
		expect(sed.text).toContain("boundless_edit");
		expect(sed.text).toContain("LINE:HASH");

		const grep = await run("grep -rn x src | sort | uniq | head", BASH);
		expect(grep.text).toContain("boundless_search");
		expect(grep.text).not.toContain("boundless_write");

		const wrapped = await run("bash -c 'a; b; c; d'", BASH);
		expect(wrapped.text).toContain("inside bash -c");
		expect(wrapped.text).toContain("does not lift the limit");

		const generic = await run("a | b | c | d", BASH);
		expect(generic.text).toContain("boundless_read / boundless_read_structure");
	});

	it("counts repeat rejections per tool session (#700)", async () => {
		const tool = createBashTool("test-host", BASH, DISABLED_SANDBOX);
		const call = async (command: string) => {
			const result = await tool({ command }, new AbortController().signal, process.cwd());
			return result.content.map((block) => ("text" in block ? block.text : "")).join("\n");
		};
		const first = await call("a | b | c | d");
		expect(first).not.toContain("rejection in this session");
		expect(await call("a | b | c | d")).toContain("2nd rejection in this session");
		expect(await call("for x in 1; do :; done")).toContain("3rd rejection in this session");
		const other = createBashTool("test-host", BASH, DISABLED_SANDBOX);
		const fresh = await other({ command: "a | b | c | d" }, new AbortController().signal, "/");
		const freshText = fresh.content.map((b) => ("text" in b ? b.text : "")).join("\n");
		expect(freshText).not.toContain("rejection in this session");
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

	it("rejects compound cmd.exe and runs simple cmd.exe", async () => {
		const loop = await run("for %f in (*.ts) do type %f", CMD);
		expect(loop.result.isError).toBe(true);
		expect(loop.spawned).toEqual([]);
		expect(loop.text).toContain("a for loop");
		expect(loop.text).toContain("boundless_shell rejected");
		expect(loop.text).toContain("boundless_read");

		for (const [command, reason] of [
			["a & b & c & d", "4 simple commands (limit 3)"],
			["set X=1 & a & b & c", "4 simple commands (limit 3)"],
			["if exist x.txt type x.txt", "an if statement"],
			["goto end", "a goto"],
			["call :sub", "a call :label subroutine"],
			[":top", "a label"],
			["for/f %i in (a) do echo %i", "a for loop"],
			["if/i a==a echo x", "an if statement"],
			["for,%i in (a) do echo %i", "a for loop"],
		]) {
			const rejected = await run(command, CMD);
			expect(rejected.result.isError).toBe(true);
			expect(rejected.spawned).toEqual([]);
			expect(rejected.text).toContain(reason);
		}

		for (const command of [
			"cd src && dir /b",
			"set X=1 & echo %X%",
			'echo "a & b & c & d"',
			"dir > out.txt 2>&1",
			"@echo off & rem a & b & c",
			"format c: /q",
			"forfiles /p .",
		]) {
			const allowed = await run(command, CMD);
			expect(allowed.result.isError).toBeUndefined();
			expect(allowed.spawned).toEqual([command]);
		}
	});

	it("fails open on cmd.exe that does not parse", async () => {
		const { result, spawned } = await run("(a & b & c & d", CMD);
		expect(result.isError).toBeUndefined();
		expect(spawned).toEqual(["(a & b & c & d"]);
	});

	it("runs the command unchanged and logs at debug when the analyzer throws", async () => {
		const throwing = () => {
			throw new Error("analyzer exploded");
		};
		for (const shell of [BASH, PWSH, CMD]) {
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

	describe("createBashTool test seam", () => {
		// Four simple commands parse the same way under bash and PowerShell, so
		// this runs against the host's real default shell on every CI OS.
		const command = "echo seam-a; echo seam-b; echo seam-c; echo seam-d";
		const text = (result: Awaited<ReturnType<ReturnType<typeof createBashTool>>>) =>
			result.content.map((block) => ("text" in block ? block.text : "")).join("\n");

		it("rejects a compound script by default", async () => {
			const tool = createBashTool("test-host", resolveShell(undefined), DISABLED_SANDBOX);
			const result = await tool({ command }, new AbortController().signal, process.cwd());
			expect(result.isError).toBe(true);
			expect(text(result)).toContain("too complex");
			expect(text(result)).not.toContain("seam-d");
		});

		it("runs the script when checkComplexity is false", async () => {
			const tool = createBashTool(
				"test-host",
				resolveShell(undefined),
				DISABLED_SANDBOX,
				undefined,
				undefined,
				undefined,
				{ checkComplexity: false },
			);
			const result = await tool({ command }, new AbortController().signal, process.cwd());
			expect(result.isError).toBeUndefined();
			expect(text(result)).toContain("seam-a");
			expect(text(result)).toContain("seam-d");
			expect(text(result)).not.toContain("too complex");
		});
	});
});

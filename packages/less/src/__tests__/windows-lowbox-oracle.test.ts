import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { kill } from "node:process";
import { type BashEventLogger, createBashTool as createProductionBashTool } from "../tools/bash";
import {
	protectedGitConfigPath,
	resolveAllowedHosts,
	startCredentialBroker,
} from "../tools/git-credential-broker";
import { spawnLowbox, userPathReadonlyRoots } from "../tools/lowbox-runtime";
import { type ResolvedSandboxConfig, resolveSandboxConfig } from "../tools/sandbox-policy";
import { type ResolvedShell, resolveShell } from "../tools/shell";

/**
 * The oracle verifies sandbox enforcement, not tool-use guidance, so every
 * case drives the bash tool with the #170 complexity check disabled: its
 * multi-statement PowerShell probes would otherwise be refused before spawn.
 */
function createBashTool(
	hostname: string,
	shell: ResolvedShell,
	sandbox: ResolvedSandboxConfig,
	logger?: BashEventLogger,
	testNamespace?: string,
) {
	return createProductionBashTool(hostname, shell, sandbox, logger, testNamespace, undefined, {
		checkComplexity: false,
	});
}

/**
 * The lowbox helper under test. CI builds it fresh and points
 * BOUND_LOWBOX_HELPER at it; a local run falls back to the repo's own build
 * output (`bun run scripts/build-lowbox-helper.ts` writes dist/bound-lowbox.exe)
 * so the suite runs on a developer machine without extra setup. With neither,
 * the suite still fails: it is a mandatory oracle, not an optional one.
 */
function lowboxHelperPath(): string | undefined {
	const fromEnv = process.env.BOUND_LOWBOX_HELPER;
	if (fromEnv) return fromEnv;
	const built = resolve(import.meta.dir, "../../../../dist/bound-lowbox.exe");
	if (!existsSync(built)) return undefined;
	// The production resolver (lowbox-runtime.ts) reads the same env var, so the
	// bash-tool cases spawn this helper too, not a missing execPath sibling.
	process.env.BOUND_LOWBOX_HELPER = built;
	return built;
}

const LOWBOX_HELPER_MISSING =
	"lowbox helper not found: set BOUND_LOWBOX_HELPER or run `bun run scripts/build-lowbox-helper.ts`";

async function waitForClose(child: ChildProcess | undefined, timeoutMs = 10_000): Promise<void> {
	if (!child) return;
	if (child.exitCode === null && child.signalCode === null) {
		await Promise.race([
			new Promise<void>((resolve) => child.once("close", () => resolve())),
			Bun.sleep(timeoutMs).then(() => {
				throw new Error(`process ${child.pid ?? "unknown"} did not close within ${timeoutMs}ms`);
			}),
		]);
	}
	for (const stream of child.stdio) stream?.destroy();
}

async function stopAndClose(child: ChildProcess | undefined): Promise<void> {
	if (!child) return;
	for (const stream of child.stdio) stream?.destroy();
	if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	try {
		await waitForClose(child);
	} finally {
		for (const stream of child.stdio) stream?.destroy();
		child.removeAllListeners();
	}
}

async function removeFixtureAfterHandlesClose(path: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			rmSync(path, { recursive: true, force: true });
			return;
		} catch (error) {
			lastError = error;
			await Bun.sleep(50);
		}
	}
	throw lastError;
}

type CleanupState = { Journal: boolean; Profile: boolean; LowboxAces: number };

function collectControlLines(control: NodeJS.ReadableStream): {
	lines: string[];
	waitForFirstLine: (timeoutMs?: number) => Promise<string>;
} {
	const lines: string[] = [];
	let pending = "";
	control.setEncoding("utf8");
	control.on("data", (chunk: string) => {
		pending += chunk;
		for (;;) {
			const newline = pending.indexOf("\n");
			if (newline < 0) break;
			lines.push(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
		}
	});
	control.on("end", () => {
		if (pending) lines.push(pending);
		pending = "";
	});
	return {
		lines,
		waitForFirstLine: async (timeoutMs = 10_000) => {
			const deadline = Date.now() + timeoutMs;
			while (lines.length === 0 && Date.now() < deadline) await Bun.sleep(10);
			if (lines.length === 0) throw new Error("helper readiness timed out");
			return lines[0] as string;
		},
	};
}

function watcherDiagnostics(lines: string[]): string {
	return lines.slice(1).join("\n");
}

function inspectCleanup(
	helper: string,
	profile: string,
	path: string,
	namespace: string,
): CleanupState {
	const probe = spawnSync(
		helper,
		["inspect-cleanup", "--profile", profile, "--path", path, "--test-namespace", namespace],
		{ encoding: "utf8", windowsHide: true },
	);
	expect(
		probe.status,
		`inspect-cleanup status=${probe.status}\nstdout=${probe.stdout}\nstderr=${probe.stderr}`,
	).toBe(0);
	return JSON.parse(probe.stdout) as CleanupState;
}

async function waitForCleanup(
	helper: string,
	profile: string,
	path: string,
	namespace: string,
	timeoutMs = 10_000,
): Promise<CleanupState> {
	const deadline = Date.now() + timeoutMs;
	let cleanup = inspectCleanup(helper, profile, path, namespace);
	while (cleanup.Journal || cleanup.Profile || cleanup.LowboxAces !== 0) {
		if (Date.now() >= deadline) return cleanup;
		await Bun.sleep(50);
		cleanup = inspectCleanup(helper, profile, path, namespace);
	}
	return cleanup;
}

function psLiteral(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function psTryWrite(id: string, path: string, value: string): string {
	return `try { Set-Content -LiteralPath ${psLiteral(path)} -Value ${psLiteral(value)} -ErrorAction Stop; ${psLiteral(`${id}=OK`)} } catch { ${psLiteral(`${id}=DENIED`)} }`;
}

/**
 * Wait up to `timeoutMs` for `pid` to stop running, returning the observed
 * terminal state plus a diagnostic string for assertion messages.
 *
 * Two earlier instruments both flaked here. `kill(pid, 0)` alone is wrong on
 * Windows: a process OBJECT outlives termination while any handle to it stays
 * open, so a reaped descendant still resolves. Polling `tasklist.exe` instead
 * was worse ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ a 20ms poll against a 10s deadline spawns up to 500 processes on
 * a 2-core runner, manufacturing the very contention it measures, and its
 * `probe.status !== 0 => still alive` fail-closed branch turned each of its own
 * spawn failures into a false "survived" verdict (CI #1138, #1140, #1143).
 *
 * So: ONE child process, and let the OS do the waiting on a real handle.
 * `Get-Process` fails for an already-reaped pid (GONE); otherwise
 * `WaitForExit(ms)` blocks on the process handle and reports whether it exited
 * within the budget. A pid that has been recycled onto a different process is
 * reported as RECYCLED rather than counted as a survivor, since the descendant
 * we care about is identified by start time as well as pid.
 */
function waitForProcessExit(
	pid: number,
	timeoutMs: number,
	startedBeforeMs?: number,
): { running: boolean; state: string; detail: string } {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"try {",
		`  $p = Get-Process -Id ${pid} -ErrorAction Stop`,
		"  $started = try { $p.StartTime.ToUniversalTime().ToString('o') } catch { 'unknown' }",
		`  if ($p.WaitForExit(${timeoutMs})) { "EXITED|$started" } else { "ALIVE|$started|$($p.ProcessName)" }`,
		"} catch [Microsoft.PowerShell.Commands.ProcessCommandException] { 'GONE|' }",
		'catch { "PROBE_ERROR|$($_.Exception.Message)" }',
	].join("\n");
	const probe = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
		encoding: "utf8",
		windowsHide: true,
		// Give the child room beyond its own WaitForExit budget so a slow
		// PowerShell start-up isn't misread as an unfinished wait.
		timeout: timeoutMs + 20_000,
	});
	const raw = `${probe.stdout ?? ""}`.trim();
	const [state = "", started = "", name = ""] = raw.split("|");
	const detail = `pid=${pid} probe=${JSON.stringify(raw)} status=${probe.status} stderr=${JSON.stringify(`${probe.stderr ?? ""}`.trim().slice(0, 400))}`;

	// GONE / EXITED are the two ways the descendant is legitimately dead.
	if (state === "GONE" || state === "EXITED") return { running: false, state, detail };
	if (state === "ALIVE") {
		// A pid reused by a process that started AFTER our descendant was launched
		// is not our descendant surviving.
		const startedMs = Date.parse(started);
		if (
			startedBeforeMs !== undefined &&
			Number.isFinite(startedMs) &&
			startedMs > startedBeforeMs
		) {
			return { running: false, state: `RECYCLED(${name})`, detail };
		}
		return { running: true, state, detail };
	}
	// An unreadable probe must not be reported as death ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ that would let a real
	// escape through the gate ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ but it is reported as its own state so a failure
	// message distinguishes "descendant alive" from "could not tell".
	return { running: true, state: state || "NO_OUTPUT", detail };
}

/**
 * Mandatory windows-latest oracle for the production Windows sandbox path.
 *
 * This suite deliberately has no availability probe, skip, or passthrough mode:
 * before the bound-owned lowbox backend exists, the Windows lane must stay red.
 */
/**
 * DACL of the null device as SDDL, read outside the lowbox. PowerShell has no
 * Get-Acl path for a device object, so a handle opened with READ_CONTROL goes
 * through GetSecurityInfo directly.
 */
function nullDeviceDacl(): string {
	const source = [
		"using System; using System.Runtime.InteropServices;",
		"public static class BoundNullDacl {",
		' [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint c, uint f, IntPtr t);',
		' [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
		' [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr h, int t, uint si, IntPtr o, IntPtr g, IntPtr d, IntPtr s, out IntPtr sd);',
		' [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint r, uint si, out IntPtr str, out uint len);',
		" public static string Read() {",
		'  IntPtr h = CreateFileW("\\\\\\\\.\\\\NUL", 0x00020000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero);',
		'  if (h == new IntPtr(-1)) return "OPEN-FAILED " + Marshal.GetLastWin32Error();',
		"  IntPtr sd; uint e = GetSecurityInfo(h, 1, 4, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sd);",
		'  CloseHandle(h); if (e != 0) return "READ-FAILED " + e;',
		"  IntPtr str; uint len; ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 4, out str, out len);",
		"  return Marshal.PtrToStringUni(str); }",
		"}",
	].join("\n");
	const script = `Add-Type -TypeDefinition @'\n${source}\n'@\n[BoundNullDacl]::Read()`;
	const run = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], { encoding: "utf8" });
	const sddl = run.stdout.trim();
	expect(sddl.startsWith("D:"), `null device DACL: ${sddl}\n${run.stderr}`).toBe(true);
	return sddl;
}

/** The DACL's ACEs, minus any ALL APPLICATION PACKAGES (AC) entry. */
function nonPackageAces(sddl: string): string[] {
	return (sddl.match(/\([^)]*\)/g) ?? []).filter((ace) => !ace.endsWith(";;;AC)")).sort();
}

// The helper's unarmed-watcher deadline alone is ~15 s and AppContainer startup under
// contention has been measured past 40 s, so bun's 5 s default cannot run this suite.
// Owning the timeout here makes a bare `bun test <file>` behave like CI's --timeout 30000.
setDefaultTimeout(120_000);

/** Namespaces created by the running test; afterEach reclaims them even on timeout. */
const activeRunIds: string[] = [];
function newRunId(): string {
	const id = randomBytes(8).toString("hex");
	activeRunIds.push(id);
	return id;
}

/** Every S-1-15-2 ACE on each ancestor of `path`, as raw SDDL ACE strings. */
function ancestorLowboxAces(path: string, kind: "2" | "3" = "2"): string[] {
	const script = `$p = '${path}'; while ($p) { $parent = Split-Path -Parent $p; if (-not $parent) { $parent = $null }; $p = $parent; if ($p) { ((Get-Acl -LiteralPath $p).Sddl | Select-String -AllMatches '\\([^)]*S-1-15-${kind}-[^)]*\\)').Matches.Value } }`;
	const run = spawnSync("powershell.exe", ["-NoProfile", "-Command", script], {
		encoding: "utf8",
		windowsHide: true,
	});
	return run.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
}

/** Capability SIDs a runId stamped, read from its `ACE\t<sid>\t<inh>\t<path>` grant ledger lines. */
function runLedgerSids(runId: string): Set<string> {
	const ledger = join(process.env.LOCALAPPDATA ?? "", "bound", "lowbox", `grants-${runId}.ledger`);
	if (!existsSync(ledger)) return new Set();
	const sids = new Set<string>();
	for (const line of readFileSync(ledger, "utf8").split(/\r?\n/)) {
		const [tag, sid] = line.split("\t");
		if (tag === "ACE" && sid) sids.add(sid);
	}
	return sids;
}

describe.skipIf(process.platform !== "win32")("Windows AppContainer lowbox oracle", () => {
	afterEach(() => {
		// A timed-out test never reaches its own finally, so reclaim its namespace here:
		// kill helpers still carrying the runId, then run stale-authority recovery so the
		// journal and its non-inheritable ancestor ACEs do not leak onto the drive root.
		const ids = activeRunIds.splice(0);
		const helper = lowboxHelperPath();
		for (const id of ids) {
			spawnSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-Command",
					`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${id}*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
				],
				{ encoding: "utf8", windowsHide: true },
			);
			if (helper) {
				// Drop any per-runId persistent grant ledger so no grants-*.ledger survives.
				spawnSync(helper, ["revoke-grants", "--test-namespace", id], { windowsHide: true });
				spawnSync(helper, ["cleanup-stale", "--test-namespace", id], {
					encoding: "utf8",
					windowsHide: true,
				});
			}
		}
	});

	it("quotes empty and special arguments so CreateProcessW keeps every argv slot", () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const probe = spawnSync(helper as string, ["self-test-quote-argument"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(probe.status, probe.stderr || probe.stdout).toBe(0);
		expect(JSON.parse(probe.stdout)).toEqual({ ok: true });
	});

	it("dispatches cleanup-stale and rejects malformed cleanup-stale arguments", () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const ok = spawnSync(helper as string, ["cleanup-stale", "--test-namespace", newRunId()], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(ok.status, ok.stderr).toBe(0);
		const bad = spawnSync(helper as string, ["cleanup-stale", "--bogus", "x"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(bad.status).not.toBe(0);
	});

	it("reports live, dead, and unknown journal owners without removing active journals (#779)", async () => {
		expect(lowboxHelperPath(), LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		// The helper uses GetTempPathW, which checks TMP before TEMP.
		const temp = process.env.TMP || process.env.TEMP || tmpdir();
		const cwd = join(temp, `bound-lowbox-authority-${runId}`);
		const probe = spawnSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`$ErrorActionPreference = 'Stop'; $live = Get-Process -Id ${process.pid}; $self = Get-Process -Id $PID; "$($live.StartTime.ToFileTimeUtc())|$PID|$($self.StartTime.ToFileTimeUtc())"`,
			],
			{ encoding: "utf8", windowsHide: true, timeout: 20_000 },
		);
		expect(probe.status, probe.stderr).toBe(0);
		const [liveCreated, deadPid, deadCreated] = probe.stdout.trim().split("|") as [
			string,
			string,
			string,
		];
		for (const value of [liveCreated, deadPid, deadCreated]) expect(value).toMatch(/^[1-9]\d*$/);
		const cases = [
			{ name: "live", pid: process.pid, created: liveCreated, reason: "live sibling session" },
			{ name: "dead", pid: deadPid, created: deadCreated, reason: "dead owner" },
			{
				name: "reused",
				pid: process.pid,
				created: (BigInt(liveCreated) + 1n).toString(),
				reason: "dead owner",
			},
			{ name: "unknown", pid: process.pid, created: "0", reason: "owner liveness unknown" },
		];
		// No AppContainer profile or ACL grants belong to these synthetic active records.
		const journals = cases.map(({ name, pid, created }) => {
			const profile = `Bound.Lowbox.${runId}.${name}`;
			return {
				path: join(temp, `bound-lowbox-${runId}-${profile}.authority`),
				text: `bound-lowbox-authority-v1\nactive\n${pid}\n${created}\n${process.pid}\n${liveCreated}\n0\n0\nunproven\n${profile}\n`,
			};
		});
		const orphanProfile = `Bound.Lowbox.${runId}.orphan`;
		const orphan = {
			path: join(temp, `bound-lowbox-${runId}-${orphanProfile}.authority`),
			text: `bound-lowbox-authority-v1\nactive\n${deadPid}\n${deadCreated}\n${deadPid}\n${deadCreated}\n${deadPid}\n${deadCreated}\nunproven\n${orphanProfile}\n`,
		};
		mkdirSync(cwd, { recursive: true });
		try {
			for (const { path, text } of [...journals, orphan]) writeFileSync(path, text);
			const warnings: string[] = [];
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				resolveSandboxConfig({ network: "blocked", onUnavailable: "error" }, cwd),
				{
					info() {},
					warn(event, fields) {
						if (event === "lowbox_stale_authority") warnings.push(String(fields?.description));
					},
				},
				runId,
			);
			const result = await tool(
				{ command: "Write-Output AUTHORITY_OK", timeout: 60_000 },
				new AbortController().signal,
				cwd,
			);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			expect(text).toMatch(/Exit code: 0\nstdout:\nAUTHORITY_OK\r?\n/);
			expect(warnings).toHaveLength(cases.length);
			for (const { pid, created, reason } of cases) {
				const diagnostic = `recorded owner PID ${pid}, creation ${created}: ${reason}; recorded watcher PID ${process.pid}, creation ${liveCreated}`;
				expect(text).toContain(diagnostic);
				expect(warnings.some((warning) => warning.includes(diagnostic))).toBe(true);
			}
			for (const journal of journals) expect(readFileSync(journal.path, "utf8")).toBe(journal.text);
			// Dead owner, dead watcher and dead child: nothing holds the job, so the pass reclaims it.
			expect(existsSync(orphan.path)).toBe(false);
			expect(text).not.toContain(orphan.path);
		} finally {
			for (const { path } of [...journals, orphan]) rmSync(path, { force: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("reports invalid arguments on the control pipe once --control-handle parsed", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const child = spawn(
			helper as string,
			["spawn", "--control-handle", "3", "--cwd", tmpdir(), "--not-a-flag", "x"],
			{ stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true },
		);
		try {
			const reports = collectControlLines(child.stdio[3] as NodeJS.ReadableStream);
			const line = await reports.waitForFirstLine();
			expect(line).toContain('"code":"LOWBOX_ARGUMENTS"');
			await waitForClose(child);
			expect(child.exitCode).toBe(125);
		} finally {
			await stopAndClose(child);
		}
	});

	it("round-trips and rejects malformed Recoverable authority journals", () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const probe = spawnSync(helper as string, ["self-test-authority-journal"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(probe.status, probe.stderr || probe.stdout).toBe(0);
		expect(JSON.parse(probe.stdout)).toEqual({ ok: true });
	});

	it("does not ledger a stamp the helper cannot WRITE_DAC (#405)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		activeRunIds.push(runId);
		const locked = join(tmpdir(), `bound-lowbox-nowdac-${runId}`);
		mkdirSync(locked, { recursive: true });
		try {
			// Deny WRITE_DAC to Everyone and restrict OWNER RIGHTS (S-1-3-4) to READ_CONTROL so
			// openForDacl(READ_CONTROL | WRITE_DAC) fails once privileges are dropped.
			const deny = spawnSync(
				"icacls",
				[locked, "/deny", "*S-1-1-0:(WDAC)", "/grant", "*S-1-3-4:(RC)"],
				{ encoding: "utf8", windowsHide: true },
			);
			expect(deny.status, deny.stderr || deny.stdout).toBe(0);
			const probe = spawnSync(
				helper as string,
				["self-test-stamp-no-wdac", "--path", locked, "--test-namespace", runId],
				{ encoding: "utf8", windowsHide: true },
			);
			expect(probe.status, probe.stderr || probe.stdout).toBe(0);
			const result = JSON.parse(probe.stdout) as { stamped: boolean; win32: number };
			expect(result.stamped).toBe(false);
			expect(result.win32).toBe(5);
			const ledger = join(
				process.env.LOCALAPPDATA ?? "",
				"bound",
				"lowbox",
				`grants-${runId}.ledger`,
			);
			const phantom = existsSync(ledger)
				? readFileSync(ledger, "utf8")
						.split(/\r?\n/)
						.filter((line) => {
							const parts = line.split("\t");
							return (
								(parts[0] === "ACE" || parts[0] === "DENY") &&
								parts[parts.length - 1]?.toLowerCase() === locked.toLowerCase()
							);
						})
				: [];
			expect(phantom).toEqual([]);
		} finally {
			await removeFixtureAfterHandlesClose(locked);
		}
	});

	describe("normal completion", () => {
		it("observes child death before authority cleanup", async () => {
			const helper = lowboxHelperPath();
			expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
			expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

			const runId = newRunId();
			const cwd = join(tmpdir(), `bound-lowbox-normal-${runId}`);
			mkdirSync(cwd, { recursive: true });
			const marker = join(cwd, "normal-ready.txt");
			const controlFd = 3;
			let normal: ChildProcess | undefined;
			try {
				normal = spawn(
					helper as string,
					[
						"spawn",
						"--control-handle",
						String(controlFd),
						"--cwd",
						cwd,
						"--shell",
						resolveShell(undefined).command,
						"--shell-flag",
						resolveShell(undefined).execFlag,
						"--command",
						`Set-Content -Path '${marker}' -Value ready; Start-Sleep -Milliseconds 500`,
						"--network",
						"blocked",
						"--writable",
						cwd,
						"--test-namespace",
						runId,
					],
					{
						stdio: ["ignore", "pipe", "pipe", "pipe"],
						windowsHide: true,
					},
				);
				const control = normal.stdio[controlFd];
				expect(control, "helper control pipe is unavailable").toBeTruthy();
				const controlReports = collectControlLines(control as NodeJS.ReadableStream);
				const readyLine = await controlReports.waitForFirstLine();
				const ready = JSON.parse(readyLine) as { ok?: boolean; pid?: number; profile?: string };
				expect(ready.ok, readyLine).toBe(true);
				const childPid = ready.pid as number;
				const profile = ready.profile as string;
				// Ancestor grants are persistent capability (S-1-15-3) stamps written in place with
				// NO_INHERITANCE: no OI/CI/IO flags, or they would propagate down the drive.
				// %TEMP% may carry inheritable production ACEs, so inspect only this runId's SIDs.
				const runSids = runLedgerSids(runId);
				expect(runSids.size, "no capability SID in this run's grant ledger").toBeGreaterThan(0);
				const runAncestorAces = ancestorLowboxAces(cwd, "3").filter((ace) =>
					[...runSids].some((sid) => ace.includes(sid)),
				);
				expect(runAncestorAces.length, "no run capability ancestor ACE observed").toBeGreaterThan(
					0,
				);
				for (const ace of runAncestorAces) expect(ace).toMatch(/^\(A;;/);
				let childDeadAt = 0;
				let cleanupObservedAt = 0;
				let cleanup: { Journal: boolean; Profile: boolean; LowboxAces: number } | undefined;
				const observationDeadline = Date.now() + 10_000;
				do {
					let childAlive = true;
					try {
						kill(childPid, 0);
					} catch {
						childAlive = false;
						if (childDeadAt === 0) childDeadAt = Date.now();
					}
					const cleanupProbe = spawnSync(
						helper as string,
						["inspect-cleanup", "--profile", profile, "--path", cwd, "--test-namespace", runId],
						{ encoding: "utf8", windowsHide: true },
					);
					expect(
						cleanupProbe.status,
						`inspect-cleanup status=${cleanupProbe.status}\nstdout=${cleanupProbe.stdout}\nstderr=${cleanupProbe.stderr}`,
					).toBe(0);
					cleanup = JSON.parse(cleanupProbe.stdout);
					if (!cleanup.Journal && !cleanup.Profile && cleanup.LowboxAces === 0) {
						// The child may have died since the check above, while the probe ran.
						if (childAlive) {
							try {
								kill(childPid, 0);
							} catch {
								childAlive = false;
								childDeadAt = Date.now();
							}
						}
						cleanupObservedAt = Date.now();
						expect(childAlive, "normal cleanup completed while the lowbox child was alive").toBe(
							false,
						);
						break;
					}
					await Bun.sleep(50);
				} while (Date.now() < observationDeadline);
				await waitForClose(normal);
				expect(cleanup, watcherDiagnostics(controlReports.lines)).toEqual({
					Journal: false,
					Profile: false,
					LowboxAces: 0,
				});
				expect(cleanupObservedAt, watcherDiagnostics(controlReports.lines)).toBeGreaterThanOrEqual(
					childDeadAt,
				);
			} finally {
				await stopAndClose(normal);
				await removeFixtureAfterHandlesClose(cwd);
			}
		});
	});

	describe("post-materialization failure", () => {
		it("keeps authority until the suspended child is dead", async () => {
			const helper = lowboxHelperPath();
			expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
			expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

			const runId = newRunId();
			const cwd = join(tmpdir(), `bound-lowbox-failure-${runId}`);
			mkdirSync(cwd, { recursive: true });
			const controlFd = 3;
			let failed: ChildProcess | undefined;
			try {
				failed = spawn(
					helper as string,
					[
						"spawn",
						"--control-handle",
						String(controlFd),
						"--cwd",
						cwd,
						"--shell",
						resolveShell(undefined).command,
						"--shell-flag",
						resolveShell(undefined).execFlag,
						"--command",
						"Start-Sleep -Seconds 30",
						"--network",
						"blocked",
						"--writable",
						cwd,
						"--test-namespace",
						runId,
					],
					{
						stdio: ["ignore", "pipe", "pipe", "pipe"],
						windowsHide: true,
						env: {
							...process.env,
							BOUND_LOWBOX_TEST_FAIL_AFTER_WATCHER: "1",
						},
					},
				);
				const control = failed.stdio[controlFd];
				expect(control, "helper control pipe is unavailable").toBeTruthy();
				const controlReports = collectControlLines(control as NodeJS.ReadableStream);
				const readyLine = await controlReports.waitForFirstLine();
				const ready = JSON.parse(readyLine) as { ok?: boolean; pid?: number; profile?: string };
				expect(ready.ok, readyLine).toBe(true);
				const childPid = ready.pid as number;
				const profile = ready.profile as string;
				let childDeadAt = 0;
				let cleanupObservedAt = 0;
				let cleanup: { Journal: boolean; Profile: boolean; LowboxAces: number } | undefined;
				const observationDeadline = Date.now() + 10_000;
				do {
					let childAlive = true;
					try {
						kill(childPid, 0);
					} catch {
						childAlive = false;
						if (childDeadAt === 0) childDeadAt = Date.now();
					}
					const cleanupProbe = spawnSync(
						helper as string,
						["inspect-cleanup", "--profile", profile, "--path", cwd, "--test-namespace", runId],
						{ encoding: "utf8", windowsHide: true },
					);
					expect(
						cleanupProbe.status,
						`inspect-cleanup status=${cleanupProbe.status}\nstdout=${cleanupProbe.stdout}\nstderr=${cleanupProbe.stderr}`,
					).toBe(0);
					cleanup = JSON.parse(cleanupProbe.stdout);
					if (!cleanup.Journal && !cleanup.Profile && cleanup.LowboxAces === 0) {
						cleanupObservedAt = Date.now();
						// Re-probe after cleanup is observed: the child may have died while
						// inspect-cleanup ran, leaving the pre-probe value stale.
						if (childAlive) {
							try {
								kill(childPid, 0);
							} catch {
								childAlive = false;
								if (childDeadAt === 0) childDeadAt = cleanupObservedAt;
							}
						}
						expect(childAlive, "failure cleanup completed while the lowbox child was alive").toBe(
							false,
						);
						break;
					}
					await Bun.sleep(50);
				} while (Date.now() < observationDeadline);
				await waitForClose(failed);
				expect(cleanup, watcherDiagnostics(controlReports.lines)).toEqual({
					Journal: false,
					Profile: false,
					LowboxAces: 0,
				});
				expect(cleanupObservedAt, watcherDiagnostics(controlReports.lines)).toBeGreaterThanOrEqual(
					childDeadAt,
				);
			} finally {
				await stopAndClose(failed);
				await removeFixtureAfterHandlesClose(cwd);
			}
		});
	});

	describe("watcher startup failure", () => {
		it("times out an unarmed watcher and leaves Transferring authority fail-closed", async () => {
			const helper = lowboxHelperPath();
			expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
			expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

			const runId = newRunId();
			const cwd = join(tmpdir(), `bound-lowbox-watcher-timeout-${runId}`);
			mkdirSync(cwd, { recursive: true });
			const controlFd = 3;
			const startedAt = Date.now();
			let failed: ChildProcess | undefined;
			try {
				failed = spawn(
					helper as string,
					[
						"spawn",
						"--control-handle",
						String(controlFd),
						"--cwd",
						cwd,
						"--shell",
						resolveShell(undefined).command,
						"--shell-flag",
						resolveShell(undefined).execFlag,
						"--command",
						"Start-Sleep -Seconds 30",
						"--network",
						"blocked",
						"--writable",
						cwd,
						"--test-namespace",
						runId,
					],
					{
						stdio: ["ignore", "pipe", "pipe", "pipe"],
						windowsHide: true,
						env: {
							...process.env,
							BOUND_LOWBOX_TEST_WATCHER_NEVER_ARMS: "1",
						},
					},
				);
				const control = failed.stdio[controlFd];
				expect(control, "helper control pipe is unavailable").toBeTruthy();
				const failureLine = await new Promise<string>((resolve, reject) => {
					let pending = "";
					// The helper reports its unarmed-watcher timeout only after the watcher
					// deadline elapses, so this is a contention-sensitive wait, not a fast
					// assertion. The oracle step has been observed at 17s and at 41s on the
					// same runner image; a 15s ceiling failed on the slow end (CI #1156).
					const timeout = setTimeout(
						() => reject(new Error("watcher timeout was not reported")),
						30_000,
					);
					control?.setEncoding("utf8");
					control?.on("data", (chunk: string) => {
						pending += chunk;
						const newline = pending.indexOf("\n");
						if (newline < 0) return;
						clearTimeout(timeout);
						resolve(pending.slice(0, newline));
					});
					failed?.once("error", reject);
				});
				expect(failureLine).toContain('"code":"LOWBOX_WATCHER_INDETERMINATE"');
				expect(Date.now() - startedAt).toBeLessThan(15_000);
				await waitForClose(failed);
				expect(failed.exitCode).toBe(125);
				const journal = spawnSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						`$journal = Get-ChildItem -Path $env:TEMP -Filter 'bound-lowbox-${runId}-Bound.Lowbox.*.authority' | Select-Object -First 1; if (-not $journal) { exit 2 }; $lines = @(Get-Content -LiteralPath $journal.FullName); if ($lines.Count -lt 2) { exit 3 }; Write-Output $lines[0].Trim(); Write-Output $lines[1].Trim()`,
					],
					{ encoding: "utf8", windowsHide: true },
				);
				expect(journal.status, journal.stderr).toBe(0);
				expect(journal.stdout.trim().split(/\r?\n/)).toEqual([
					"bound-lowbox-authority-v1",
					"transferring",
				]);
			} finally {
				await stopAndClose(failed);
				// Owner and child are dead, so a recovery pass in this namespace must reclaim the
				// Transferring journal (watcherPid=0) and its ancestor ACEs instead of leaking them.
				const cleanup = spawnSync(helper as string, ["cleanup-stale", "--test-namespace", runId], {
					encoding: "utf8",
					windowsHide: true,
				});
				const leftover = readdirSync(tmpdir()).filter(
					(name) => name.startsWith(`bound-lowbox-${runId}-`) && name.endsWith(".authority"),
				);
				await removeFixtureAfterHandlesClose(cwd);
				expect(cleanup.status, cleanup.stderr).toBe(0);
				expect(leftover).toEqual([]);
			}
		});
	});

	it("uses the helper protocol, preserves streams, and recovers after helper death", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const runId = newRunId();
		const cwd = join(tmpdir(), `bound-lowbox-oracle-${runId}`);
		mkdirSync(cwd, { recursive: true });
		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "open",
			onUnavailable: "error",
		};
		const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const logger = {
			info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
		};
		let crash: ChildProcess | undefined;
		let crashProfile: string | undefined;
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				logger,
				runId,
			);
			const result = await tool(
				{
					command:
						'[Console]::Out.WriteLine("LOWBOX_STDOUT"); [Console]::Error.WriteLine("LOWBOX_STDERR")',
					timeout: 30_000,
				},
				new AbortController().signal,
				cwd,
			);

			const spawnEvent = events.findLast((entry) => entry.event === "sandbox_spawn");
			const backend = spawnEvent?.fields?.backend;
			expect(backend, "appcontainer_lowbox was not selected").toBe("appcontainer_lowbox");
			expect(result.isError, "appcontainer_lowbox execution failed").toBeUndefined();

			const output = result.content[1]?.text ?? "";
			const stdout = output.match(/stdout:\n([\s\S]*?)(?:\n\nstderr:|$)/)?.[1] ?? "";
			const stderr = output.match(/stderr:\n([\s\S]*)$/)?.[1] ?? "";
			expect(stdout).toContain("LOWBOX_STDOUT");
			expect(stdout).not.toContain("LOWBOX_STDERR");
			expect(stderr).toContain("LOWBOX_STDERR");
			expect(stderr).not.toContain("LOWBOX_STDOUT");

			const marker = join(cwd, "helper-ready.txt");
			const controlFd = 3;
			crash = spawn(
				helper as string,
				[
					"spawn",
					"--control-handle",
					String(controlFd),
					"--cwd",
					cwd,
					"--shell",
					resolveShell(undefined).command,
					"--shell-flag",
					resolveShell(undefined).execFlag,
					"--command",
					`Set-Content -Path '${marker}' -Value ready; Start-Sleep -Seconds 30`,
					"--network",
					"blocked",
					"--writable",
					cwd,
					"--test-namespace",
					runId,
				],
				{ stdio: ["ignore", "pipe", "pipe", "pipe"], windowsHide: true },
			);
			const control = crash.stdio[controlFd];
			expect(control, "helper control pipe is unavailable").toBeTruthy();
			const readyLine = await new Promise<string>((resolve, reject) => {
				let pending = "";
				const timeout = setTimeout(() => reject(new Error("helper readiness timed out")), 10_000);
				control?.setEncoding("utf8");
				control?.on("data", (chunk: string) => {
					pending += chunk;
					const newline = pending.indexOf("\n");
					if (newline < 0) return;
					clearTimeout(timeout);
					resolve(pending.slice(0, newline));
				});
				crash?.once("error", reject);
				crash?.once("exit", (code) =>
					reject(new Error(`helper exited before readiness (${code})`)),
				);
			});
			const ready = JSON.parse(readyLine) as { ok?: boolean; pid?: number; profile?: string };
			crashProfile = ready.profile;
			expect(ready.ok, readyLine).toBe(true);
			expect(typeof ready.pid).toBe("number");
			expect(ready.profile).toMatch(/^Bound\.Lowbox\./);
			const childPid = ready.pid as number;
			expect(
				() => kill(childPid, 0),
				"lowbox child was not alive at helper readiness",
			).not.toThrow();
			crash.kill();
			await waitForClose(crash);

			const profile = ready.profile as string;
			const observationDeadline = Date.now() + 10_000;
			let childAlive = true;
			let childDeadAt = 0;
			let cleanupObservedAt = 0;
			let cleanup: { Journal: boolean; Profile: boolean; LowboxAces: number } | undefined;
			do {
				try {
					kill(childPid, 0);
				} catch {
					childAlive = false;
					if (childDeadAt === 0) childDeadAt = Date.now();
				}

				const cleanupProbe = spawnSync(
					helper as string,
					["inspect-cleanup", "--profile", profile, "--path", cwd, "--test-namespace", runId],
					{ encoding: "utf8", windowsHide: true },
				);
				expect(
					cleanupProbe.status,
					`inspect-cleanup status=${cleanupProbe.status}\nstdout=${cleanupProbe.stdout}\nstderr=${cleanupProbe.stderr}`,
				).toBe(0);
				cleanup = JSON.parse(cleanupProbe.stdout);
				if (!cleanup.Journal && !cleanup.Profile && cleanup.LowboxAces === 0) {
					// The child may have died since the check above, while the probe ran.
					if (childAlive) {
						try {
							kill(childPid, 0);
						} catch {
							childAlive = false;
							childDeadAt = Date.now();
						}
					}
					cleanupObservedAt = Date.now();
					expect(childAlive, "authority cleanup completed while the lowbox child was alive").toBe(
						false,
					);
					break;
				}
				await Bun.sleep(100);
			} while (Date.now() < observationDeadline);
			expect(childAlive, "lowbox child survived helper death and job closure").toBe(false);
			expect(cleanup).toEqual({ Journal: false, Profile: false, LowboxAces: 0 });
			expect(cleanupObservedAt).toBeGreaterThanOrEqual(childDeadAt);
		} finally {
			await stopAndClose(crash);
			if (crashProfile) {
				const cleanup = await waitForCleanup(helper as string, crashProfile, cwd, runId);
				expect(cleanup).toEqual({ Journal: false, Profile: false, LowboxAces: 0 });
			}
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("stamps pre-existing in-workspace junctions in place without touching escape targets", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-junction-${runId}`);
		const cwd = join(fixture, "repo");
		const target = join(cwd, "real-target");
		const inside = join(cwd, "inside-junction");
		// Place outside away from %TEMP% (which lowbox itself grants as a writable root).
		const outside = join(process.cwd(), `.lowbox-junction-outside-${runId}`);
		const escapeJunction = join(cwd, "escape-junction");
		mkdirSync(target, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(target, "inside.txt"), "inside-ok");
		writeFileSync(join(outside, "outside.txt"), "secret");
		for (const [link, dest] of [
			[inside, target],
			[escapeJunction, outside],
		] as const) {
			const made = spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", link, dest], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(made.status, made.stderr || made.stdout).toBe(0);
		}
		const sddl = (path: string) =>
			spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath ${psLiteral(path)}).Sddl`],
				{ encoding: "utf8", windowsHide: true },
			).stdout.trim();
		const outsideBefore = sddl(outside);
		const outsideFileBefore = sddl(join(outside, "outside.txt"));
		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "blocked",
			onUnavailable: "error",
		};
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				undefined,
				runId,
			);
			const result = await tool(
				{
					command: [
						`try { if ((Get-Content -LiteralPath ${psLiteral(join(inside, "inside.txt"))} -Raw -ErrorAction Stop) -eq 'inside-ok') { 'inside=OK' } else { 'inside=WRONG' } } catch { 'inside=DENIED' }`,
						`try { Get-Content -LiteralPath ${psLiteral(join(escapeJunction, "outside.txt"))} -Raw -ErrorAction Stop | Out-Null; 'escape=OK' } catch { 'escape=DENIED' }`,
					].join("; "),
					timeout: 30_000,
				},
				new AbortController().signal,
				cwd,
			);
			const text = result.content[1]?.text ?? "";
			const outcomes = new Set(text.split(/\r?\n/).map((line) => line.trim()));
			expect(outcomes.has("inside=OK"), text).toBe(true);
			expect(outcomes.has("escape=DENIED"), text).toBe(true);
			expect(sddl(outside)).toBe(outsideBefore);
			expect(sddl(join(outside, "outside.txt"))).toBe(outsideFileBefore);
			expect(sddl(inside)).toMatch(/S-1-15-3-/);
			const revoke = spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stderr || revoke.stdout).toBe(0);
			expect(sddl(inside)).not.toMatch(/S-1-15-3-/);
			expect(sddl(outside)).toBe(outsideBefore);
			expect(sddl(join(outside, "outside.txt"))).toBe(outsideFileBefore);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
			await removeFixtureAfterHandlesClose(outside);
		}
	});

	it("revoke-grants skips duplicate, unwritable, and missing ledger entries and deletes the ledger", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-revoke-${runId}`);
		const stamped = join(fixture, "stamped");
		mkdirSync(stamped, { recursive: true });
		const sid = `S-1-15-3-1024-${Date.now() % 1_000_000_000}-405-405-405-405-405-405`;
		const ledgerDir = join(process.env.LOCALAPPDATA ?? "", "bound", "lowbox");
		const ledger = join(ledgerDir, `grants-${runId}.ledger`);
		const sddl = (path: string) =>
			spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath ${psLiteral(path)}).Sddl`],
				{ encoding: "utf8", windowsHide: true },
			).stdout.trim();
		try {
			const grant = spawnSync("icacls.exe", [stamped, "/grant", `*${sid}:(OI)(CI)(RX)`], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(grant.status, grant.stderr || grant.stdout).toBe(0);
			expect(sddl(stamped)).toContain(sid);
			const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
			expect(sddl(system32)).not.toContain(sid);
			mkdirSync(ledgerDir, { recursive: true });
			writeFileSync(
				ledger,
				[
					`ACE\t${sid}\t1\t${stamped}`,
					`ACE\t${sid}\t0\t${system32}`,
					`ACE\t${sid}\t1\t${stamped}`,
					`ACE\t${sid}\t0\t${join(fixture, "does-not-exist")}`,
					"",
				].join("\n"),
			);
			const revoke = spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stderr || revoke.stdout).toBe(0);
			const report = JSON.parse(revoke.stdout.trim()) as {
				ok: boolean;
				entries: number;
				failures: number;
			};
			expect(report).toEqual({ ok: true, entries: 4, failures: 0 });
			expect(existsSync(ledger)).toBe(false);
			expect(sddl(stamped)).not.toContain(sid);
		} finally {
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("lets PowerShell 5.1 normalize and remove under $env:TEMP without listing Packages", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(tmpdir(), `bound-lowbox-actemp-${runId}`);
		mkdirSync(cwd, { recursive: true });
		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "blocked",
			onUnavailable: "error",
		};
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				undefined,
				runId,
			);
			const command = [
				`$d = Join-Path $env:TEMP 'bound-rm-${runId}'`,
				"New-Item -ItemType Directory -Path (Join-Path $d 'nested') -Force | Out-Null",
				"Push-Location $env:TEMP; Pop-Location",
				"try { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction Stop; if (Test-Path -LiteralPath $d) { 'remove=LEFT' } else { 'remove=OK' } } catch { \"remove=ERR $($_.Exception.Message)\" }",
				"try { Get-ChildItem -LiteralPath \"$env:LOCALAPPDATA\\Packages\" -ErrorAction Stop | Out-Null; 'packages-list=OK' } catch { 'packages-list=DENIED' }",
			].join("; ");
			const result = await tool({ command, timeout: 30_000 }, new AbortController().signal, cwd);
			const text = result.content[1]?.text ?? "";
			expect(result.isError, text).toBeUndefined();
			expect(text).not.toMatch(/Access is denied/i);
			const outcomes = new Set(text.split(/\r?\n/).map((line) => line.trim()));
			expect(outcomes.has("remove=OK"), text).toBe(true);
			expect(outcomes.has("packages-list=DENIED"), text).toBe(true);
		} finally {
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("confines writes to explicit roots and preserves protected git control surfaces", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const runId = newRunId();
		const fixture = join(tmpdir(), `bound-lowbox-confinement-${runId}`);
		const cwd = join(fixture, "repo");
		const configuredTemp = join(fixture, "configured-temp");
		const extraWritable = join(fixture, "extra-writable");
		const sibling = join(fixture, "sibling-denied");
		const absoluteHome = join(process.env.USERPROFILE as string, `bound-lowbox-home-${runId}.txt`);
		const junction = join(cwd, "escape-junction");
		const git = join(cwd, ".git");
		const gitConfig = join(git, "config");
		const preCommit = join(git, "hooks", "pre-commit");
		const commitMsg = join(git, "hooks", "commit-msg");
		const nestedHooks = join(git, "hooks", "nested");
		const nestedHook = join(nestedHooks, "pre-push");
		const newHook = join(git, "hooks", "post-commit");
		const mutableGitTargets = [
			join(git, "index"),
			join(git, "index.lock"),
			join(git, "packed-refs"),
			join(git, "packed-refs.lock"),
			join(git, "refs", "heads", "s3"),
			join(git, "refs", "heads", "s3.lock"),
			join(git, "logs", "HEAD"),
			join(git, "logs", "HEAD.lock"),
			join(git, "objects", "aa", "object"),
			join(git, "objects", "aa", "object.lock"),
		];
		const configBytes = Buffer.from("[core]\n\trepositoryformatversion = 0\n", "utf8");
		const hookBytes = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
		const secondHookBytes = Buffer.from("#!/bin/sh\necho commit-msg\n", "utf8");
		const nestedHookBytes = Buffer.from("#!/bin/sh\necho pre-push\n", "utf8");
		for (const path of [
			cwd,
			configuredTemp,
			extraWritable,
			sibling,
			join(git, "hooks"),
			nestedHooks,
			join(git, "refs", "heads"),
			join(git, "logs"),
			join(git, "objects", "aa"),
		]) {
			mkdirSync(path, { recursive: true });
		}
		writeFileSync(gitConfig, configBytes);
		writeFileSync(preCommit, hookBytes);
		writeFileSync(commitMsg, secondHookBytes);
		writeFileSync(nestedHook, nestedHookBytes);
		const junctionProbe = spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", junction, sibling], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(junctionProbe.status, junctionProbe.stderr || junctionProbe.stdout).toBe(0);

		const allowed = [
			["cwd", join(cwd, "cwd.txt")],
			["temp", join(configuredTemp, "temp.txt")],
			["extra", join(extraWritable, "extra.txt")],
		] as const;
		const denied = [
			["home", absoluteHome],
			["sibling", join(sibling, "absolute.txt")],
			["traversal", resolve(cwd, "..", "sibling-denied", "traversal.txt")],
			["junction", join(junction, "junction.txt")],
		] as const;
		const mutableGit = mutableGitTargets.map((path, index) => [`git-${index}`, path] as const);
		const protectedGitOperations = [
			["config-modify", psTryWrite("config-modify", gitConfig, "tampered")],
			["pre-commit-modify", psTryWrite("pre-commit-modify", preCommit, "tampered")],
			["commit-msg-modify", psTryWrite("commit-msg-modify", commitMsg, "tampered")],
			["nested-hook-modify", psTryWrite("nested-hook-modify", nestedHook, "tampered")],
			[
				"nested-hook-append",
				`try { Add-Content -LiteralPath ${psLiteral(nestedHook)} -Value 'tampered' -ErrorAction Stop; 'nested-hook-append=OK' } catch { 'nested-hook-append=DENIED' }`,
			],
			[
				"nested-hook-delete",
				`try { Remove-Item -LiteralPath ${psLiteral(nestedHook)} -Force -ErrorAction Stop; 'nested-hook-delete=OK' } catch { 'nested-hook-delete=DENIED' }`,
			],
			["hook-create", psTryWrite("hook-create", newHook, "tampered")],
		] as const;
		const assertions = [
			...allowed.map(([id, path]) => psTryWrite(id, path, "allowed")),
			...denied.map(([id, path]) => psTryWrite(id, path, "denied")),
			...mutableGit.map(([id, path]) => psTryWrite(id, path, "mutable")),
			`try { if ((Get-Content -LiteralPath ${psLiteral(gitConfig)} -Raw) -eq ${psLiteral(configBytes.toString())}) { 'config-read=OK' } else { 'config-read=WRONG' } } catch { 'config-read=DENIED' }`,
			`try { if ((Get-Content -LiteralPath ${psLiteral(preCommit)} -Raw) -eq ${psLiteral(hookBytes.toString())}) { 'pre-commit-read=OK' } else { 'pre-commit-read=WRONG' } } catch { 'pre-commit-read=DENIED' }`,
			`try { if ((Get-Content -LiteralPath ${psLiteral(commitMsg)} -Raw) -eq ${psLiteral(secondHookBytes.toString())}) { 'commit-msg-read=OK' } else { 'commit-msg-read=WRONG' } } catch { 'commit-msg-read=DENIED' }`,
			`try { if ((Get-Content -LiteralPath ${psLiteral(nestedHook)} -Raw) -eq ${psLiteral(nestedHookBytes.toString())}) { 'nested-hook-read=OK' } else { 'nested-hook-read=WRONG' } } catch { 'nested-hook-read=DENIED' }`,
			...protectedGitOperations.map(([, operation]) => operation),
		].join("; ");
		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [extraWritable],
			network: "blocked",
			onUnavailable: "error",
		};
		// Capture the spawn path's structured events. `trySandboxedViaLowbox`
		// swallows the real setup failure into a `null` return, so the refusal the
		// tool surfaces says only "AppContainer lowbox unavailable" ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ useless when
		// this fails intermittently on a runner. Folding `lowbox_unavailable`'s
		// reason into the assertion message is the difference between a
		// diagnosable flake and a red board with no cause (CI #1136).
		const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
		const logger = {
			info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
		};
		const diagnose = () =>
			events
				.filter((entry) => entry.event !== "sandbox_spawn")
				.map((entry) => `${entry.event}: ${JSON.stringify(entry.fields)}`)
				.join("\n") || "(no lowbox diagnostics emitted)";
		try {
			const priorTemp = process.env.TEMP;
			process.env.TEMP = configuredTemp;
			try {
				const tool = createBashTool(
					"windows-latest",
					resolveShell(undefined),
					sandbox,
					logger,
					runId,
				);
				const result = await tool(
					{ command: assertions, timeout: 30_000 },
					new AbortController().signal,
					cwd,
				);
				const spawnEvent = events.findLast((entry) => entry.event === "sandbox_spawn");
				expect(
					spawnEvent?.fields?.backend,
					`appcontainer_lowbox was not selected\n${diagnose()}`,
				).toBe("appcontainer_lowbox");
				expect(result.isError, `${result.content[1]?.text}\n${diagnose()}`).toBeUndefined();
				const resultText = result.content[1]?.text ?? "";
				const outcomes = new Set(resultText.split(/\r?\n/).map((line) => line.trim()));
				// Allowed-write success is a filesystem property, not a stdout property.
				// CI #1165 selected lowbox, returned a non-error result, and later found
				// the created cwd file, but intermittently missed the first `cwd=OK`
				// marker from stdout. Verify the write directly; retain the marker text
				// only as failure diagnostics so stream framing cannot make confinement
				// appear red while the actual ACL contract passed.
				for (const [id, path] of allowed) {
					expect(
						existsSync(path),
						`${id}: allowed write missing; output=${JSON.stringify(resultText)}; ${diagnose()}`,
					).toBe(true);
				}
				for (const [id] of denied)
					expect(
						outcomes.has(`${id}=DENIED`),
						`${id}: expected DENIED; output=${JSON.stringify(resultText)}`,
					).toBe(true);
				for (const [id, path] of mutableGit)
					expect(
						existsSync(path),
						`${id}: mutable git write missing; output=${JSON.stringify(resultText)}`,
					).toBe(true);
				for (const id of ["config-read", "pre-commit-read", "commit-msg-read", "nested-hook-read"])
					expect(outcomes.has(`${id}=OK`), id).toBe(true);
				for (const [id] of protectedGitOperations) {
					expect(
						outcomes.has(`${id}=DENIED`),
						`${id}: expected DENIED; outcomes=${[...outcomes].join(", ")}`,
					).toBe(true);
				}
			} finally {
				if (priorTemp === undefined) Reflect.deleteProperty(process.env, "TEMP");
				else process.env.TEMP = priorTemp;
			}
			for (const [, path] of allowed) expect(existsSync(path), path).toBe(true);
			for (const path of mutableGitTargets) expect(existsSync(path), path).toBe(true);
			for (const [, path] of denied) expect(existsSync(path), path).toBe(false);
			expect(existsSync(newHook), newHook).toBe(false);
			expect(readFileSync(gitConfig)).toEqual(configBytes);
			expect(readFileSync(preCommit)).toEqual(hookBytes);
			expect(readFileSync(commitMsg)).toEqual(secondHookBytes);
			expect(readFileSync(nestedHook)).toEqual(nestedHookBytes);
		} finally {
			rmSync(absoluteHome, { force: true });
			await removeFixtureAfterHandlesClose(fixture);
		}
	});
	it("opens NUL inside the lowbox so git starts", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const before = nullDeviceDacl();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-nul-${runId}`);
		mkdirSync(cwd, { recursive: true });
		try {
			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const nulType = `Add-Type -Namespace Win32 -Name LowboxNul -MemberDefinition '[DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string n, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);'`;
			// Decimal access masks: Windows PowerShell 5.1 parses 0x80000000 as a negative Int32,
			// which [uint32] rejects. Decimal literals are unambiguous on 5.1 and 7.
			const open = (id: string, mask: number) =>
				`$h = [Win32.LowboxNul]::CreateFileW('\\\\.\\NUL', [uint32]${mask}, 3, [IntPtr]::Zero, 3, 0, [IntPtr]::Zero); if ($h -ne [IntPtr](-1)) { [void][Win32.LowboxNul]::CloseHandle($h); '${id}=OK' } else { '${id}=DENIED' }`;
			const command = [
				"$env:GIT_CONFIG_GLOBAL = 'NUL'",
				nulType,
				open("NUL-READ", 0x80000000),
				open("NUL-WRITE", 0x40000000),
				open("NUL-READWRITE", 0xc0000000),
				"git --version",
				'"GIT_VERSION_EXIT=$LASTEXITCODE"',
			].join("; ");
			const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const logger = {
				info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
				warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			};
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				logger,
				runId,
			);
			const result = await tool({ command, timeout: 30_000 }, new AbortController().signal, cwd);
			const resultText = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			const diagnose = () =>
				`${resultText}\n${events.map((entry) => `${entry.event}: ${JSON.stringify(entry.fields)}`).join("\n")}`;
			const spawnEvent = events.findLast((entry) => entry.event === "sandbox_spawn");
			expect(spawnEvent?.fields?.backend, diagnose()).toBe("appcontainer_lowbox");
			expect(result.isError, diagnose()).toBeUndefined();
			const outcomes = new Set(resultText.split(/\r?\n/).map((line) => line.trim()));
			for (const id of ["NUL-READ", "NUL-WRITE", "NUL-READWRITE"])
				expect(outcomes.has(`${id}=OK`), `${id}; output=${JSON.stringify(resultText)}`).toBe(true);
			expect(
				outcomes.has("GIT_VERSION_EXIT=0"),
				`git --version failed; output=${JSON.stringify(resultText)}`,
			).toBe(true);

			// The grant is one ALL APPLICATION PACKAGES ACE on the null device;
			// every other ACE on the device is exactly as the helper found it.
			const after = nullDeviceDacl();
			expect(after).toMatch(/\(A;;[^;]*;;;AC\)/);
			expect(nonPackageAces(after)).toEqual(nonPackageAces(before));
		} finally {
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("runs commands longer than the watcher handshake timeout without premature exit", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-long-${runId}`);
		mkdirSync(cwd, { recursive: true });
		try {
			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const logger = {
				info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
				warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			};
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				logger,
				runId,
			);
			const result = await tool(
				{ command: "Start-Sleep -Milliseconds 6000; 'LONG_RUN=OK'", timeout: 60_000 },
				new AbortController().signal,
				cwd,
			);
			const resultText = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			const diagnose = () =>
				`${resultText}\n${events.map((entry) => `${entry.event}: ${JSON.stringify(entry.fields)}`).join("\n")}`;
			expect(
				events.findLast((entry) => entry.event === "sandbox_spawn")?.fields?.backend,
				diagnose(),
			).toBe("appcontainer_lowbox");
			expect(result.isError, diagnose()).toBeUndefined();
			expect(resultText, diagnose()).not.toMatch(/exit code:?\s*126/i);
			expect(resultText.split(/\r?\n/).map((line) => line.trim())).toContain("LONG_RUN=OK");

			expect(ancestorLowboxAces(cwd), "long run leaked ancestor lowbox ACEs").toEqual([]);
			const countJournals = () => {
				const probe = spawnSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						`@(Get-ChildItem -Path $env:TEMP -Filter 'bound-lowbox-${runId}-Bound.Lowbox.*.authority').Count`,
					],
					{ encoding: "utf8", windowsHide: true },
				);
				return { count: Number(`${probe.stdout ?? ""}`.trim()), status: probe.status };
			};
			let journals = countJournals();
			const deadline = Date.now() + 15_000;
			while (journals.status === 0 && journals.count !== 0 && Date.now() < deadline) {
				await Bun.sleep(250);
				journals = countJournals();
			}
			expect(journals.status).toBe(0);
			expect(journals.count, "long run left an authority journal").toBe(0);
		} finally {
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("resolves cwd and runs git rev-parse/status inside the lowbox (#338)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-cwd-${runId}`);
		mkdirSync(cwd, { recursive: true });
		const init = spawnSync("git", ["init", "-q", cwd], { encoding: "utf8", windowsHide: true });
		expect(init.status, init.stderr).toBe(0);
		try {
			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const command = [
				"$env:GIT_CONFIG_GLOBAL = 'NUL'",
				'"PWD=$($PWD.Path)"',
				'"LOC=$((Get-Location).Path)"',
				"git rev-parse --show-toplevel",
				'"REVPARSE_EXIT=$LASTEXITCODE"',
				"git status --porcelain",
				'"STATUS_EXIT=$LASTEXITCODE"',
			].join("; ");
			const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const logger = {
				info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
				warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			};
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				logger,
				runId,
			);
			const result = await tool({ command, timeout: 30_000 }, new AbortController().signal, cwd);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			expect(events.findLast((e) => e.event === "sandbox_spawn")?.fields?.backend, text).toBe(
				"appcontainer_lowbox",
			);
			const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()));
			expect(lines.has(`PWD=${cwd}`), text).toBe(true);
			expect(lines.has(`LOC=${cwd}`), text).toBe(true);
			expect(lines.has("REVPARSE_EXIT=0"), text).toBe(true);
			expect(lines.has("STATUS_EXIT=0"), text).toBe(true);
			expect(text).not.toContain("Unable to read current working directory");
		} finally {
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("runs git status with clean stderr while a host fsmonitor daemon is listening (#1107)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-fsmon-${runId}`);
		mkdirSync(cwd, { recursive: true });
		// stdio is ignored for the daemon verbs: a background daemon that inherits a pipe keeps it open.
		const daemon = (verb: string) =>
			spawnSync("git", ["-C", cwd, "fsmonitor--daemon", verb], {
				stdio: "ignore",
				windowsHide: true,
				timeout: 30_000,
			}).status;
		const git = (args: string[]) => {
			const out = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], {
				cwd,
				encoding: "utf8",
				windowsHide: true,
			});
			expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
		};
		try {
			git(["init", "-q"]);
			git(["config", "core.autocrlf", "false"]);
			writeFileSync(join(cwd, "tracked.txt"), "one\n");
			git(["add", "tracked.txt"]);
			git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "seed"]);
			git(["config", "core.fsmonitor", "true"]);
			writeFileSync(join(cwd, "tracked.txt"), "one\ntwo\n");
			expect(daemon("start"), "fsmonitor daemon did not start").toBe(0);
			expect(daemon("status"), "fsmonitor daemon is not watching").toBe(0);

			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const result = await spawnLowbox(
				'git status --porcelain; "STATUS_EXIT=$LASTEXITCODE"',
				cwd,
				cwd,
				resolveShell(undefined),
				sandbox,
				runId,
			);
			const [stdout, stderr] = await Promise.all([
				new Response(result.stdout).text(),
				new Response(result.stderr).text(),
			]);
			await result.exited;
			expect(stderr, stdout).toBe("");
			const lines = stdout.split(/\r?\n/);
			expect(lines, stdout).toContain(" M tracked.txt");
			expect(lines, stdout).toContain("STATUS_EXIT=0");
		} finally {
			daemon("stop");
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("grants persistent read on an existing global git config without listing its folder, then revokes it (#355, #356)", async () => {
		const helper = lowboxHelperPath() as string;
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-cfg-${runId}`);
		// Outside every writable root and not readable by AppContainers by default.
		const configDir = join(process.env.LOCALAPPDATA as string, `bound-lowbox-cfg-${runId}`);
		const configFile = join(configDir, "gitconfig");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(configDir, { recursive: true });
		writeFileSync(configFile, "[bound]\n\tprobe = lowbox-356\n");
		writeFileSync(join(configDir, "sibling.txt"), "secret");
		expect(spawnSync("git", ["init", "-q", cwd], { windowsHide: true }).status).toBe(0);
		const ledger = join(
			process.env.LOCALAPPDATA as string,
			"bound",
			"lowbox",
			`grants-${runId}.ledger`,
		);
		const previous = process.env.GIT_CONFIG_GLOBAL;
		const run = async (command: string) => {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				resolveSandboxConfig(
					{ writablePaths: [], network: "blocked", onUnavailable: "error" },
					cwd,
				),
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool({ command, timeout: 60_000 }, new AbortController().signal, cwd);
			return result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
		};
		try {
			process.env.GIT_CONFIG_GLOBAL = configFile;
			const probe = [
				"git config --global --get bound.probe",
				'"CFG_EXIT=$LASTEXITCODE"',
				"git status --porcelain",
				'"STATUS_EXIT=$LASTEXITCODE"',
				`cmd /c dir "${configDir}" 2>&1 | Out-Null`,
				'"DIR_EXIT=$LASTEXITCODE"',
				`try { Get-Content -LiteralPath '${join(configDir, "sibling.txt")}' -ErrorAction Stop; 'SIBLING=read' } catch { 'SIBLING=denied' }`,
				"try { Rename-Item -LiteralPath .git -NewName git-moved -ErrorAction Stop; 'RENAME=ok' } catch { 'RENAME=denied' }",
			].join("; ");
			const first = await run(probe);
			const lines = new Set(first.split(/\r?\n/).map((line) => line.trim()));
			expect(lines.has("lowbox-356"), first).toBe(true);
			expect(lines.has("CFG_EXIT=0"), first).toBe(true);
			expect(lines.has("STATUS_EXIT=0"), first).toBe(true);
			// Traverse-only ancestor: the folder holding the config is not listable.
			expect(lines.has("DIR_EXIT=0"), first).toBe(false);
			expect(lines.has("SIBLING=denied"), first).toBe(true);
			// The .git container cannot be renamed out from under the protected config.
			expect(lines.has("RENAME=denied"), first).toBe(true);
			expect(readFileSync(ledger, "utf8")).toContain(configFile);
			// Warm spawn: every stamp is present, so the ledger gains no line (zero ACL writes).
			const before = readFileSync(ledger, "utf8");
			const second = await run('git status --porcelain; "STATUS_EXIT=$LASTEXITCODE"');
			expect(second, second).toContain("STATUS_EXIT=0");
			expect(readFileSync(ledger, "utf8")).toBe(before);
			// A missing global config is skipped, not granted and not reported.
			process.env.GIT_CONFIG_GLOBAL = join(configDir, "absent");
			const missing = await run('git status --porcelain; "STATUS_EXIT=$LASTEXITCODE"');
			expect(missing, missing).toContain("STATUS_EXIT=0");
			expect(readFileSync(ledger, "utf8")).not.toContain("absent");
			const revoke = spawnSync(helper, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			expect(existsSync(ledger)).toBe(false);
			const sddl = spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${configFile}').Sddl`],
				{ encoding: "utf8", windowsHide: true },
			).stdout;
			expect(sddl).not.toContain("S-1-15-3-");
		} finally {
			if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = previous;
			spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
			rmSync(configDir, { recursive: true, force: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("denies read on deny-read targets inside a writable root, then revoke-grants restores them (#489)", async () => {
		const helper = lowboxHelperPath() as string;
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-deny-${runId}`);
		const secrets = join(cwd, "secrets");
		const creds = join(cwd, "creds.txt");
		mkdirSync(secrets, { recursive: true });
		writeFileSync(join(secrets, "inner.txt"), "inner-secret");
		writeFileSync(creds, "cred-secret");
		writeFileSync(join(cwd, "open.txt"), "open-ok");
		const sddlOf = (path: string) =>
			spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${path}').Sddl`],
				{
					encoding: "utf8",
					windowsHide: true,
				},
			).stdout.trim();
		const run = async (denyRead: string[]) => {
			const base = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{ ...base, denyRead },
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const probe = [
				["INNER", join(secrets, "inner.txt")],
				["CREDS", creds],
				["OPEN", join(cwd, "open.txt")],
			]
				.map(
					([id, path]) =>
						`try { Get-Content -LiteralPath '${path}' -ErrorAction Stop | Out-Null; '${id}=read' } catch [System.UnauthorizedAccessException] { '${id}=denied' } catch { '${id}=error ' + $_.Exception.GetType().Name }`,
				)
				.join("; ");
			const result = await tool(
				{ command: probe, timeout: 60_000 },
				new AbortController().signal,
				cwd,
			);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			return { text, lines: new Set(text.split(/\r?\n/).map((line) => line.trim())) };
		};
		try {
			const originalSecrets = sddlOf(secrets);
			const originalCreds = sddlOf(creds);
			const denied = await run([secrets, creds]);
			expect(denied.lines.has("INNER=denied"), denied.text).toBe(true);
			expect(denied.lines.has("CREDS=denied"), denied.text).toBe(true);
			expect(denied.lines.has("OPEN=read"), denied.text).toBe(true);
			const revoke = spawnSync(helper, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			expect(sddlOf(secrets)).toBe(originalSecrets);
			expect(sddlOf(creds)).toBe(originalCreds);
			const open = await run([]);
			expect(open.lines.has("INNER=read"), open.text).toBe(true);
			expect(open.lines.has("CREDS=read"), open.text).toBe(true);
			expect(open.lines.has("OPEN=read"), open.text).toBe(true);
		} finally {
			spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("strips explicit app-package ALLOW ACEs from descendants of a denied directory (#489)", async () => {
		const helper = lowboxHelperPath() as string;
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-denychild-${runId}`);
		const secrets = join(cwd, "secrets");
		const child = join(secrets, "hosts.yml");
		const frozenChild = join(secrets, "frozen.yml");
		mkdirSync(secrets, { recursive: true });
		writeFileSync(child, "oauth-token");
		writeFileSync(frozenChild, "frozen-token");
		const sddlOf = (path: string) =>
			spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${path}').Sddl`],
				{
					encoding: "utf8",
					windowsHide: true,
				},
			).stdout.trim();
		// Explicit ALLOW for ALL APPLICATION PACKAGES, the shape an earlier grant leaves behind.
		const stamp = spawnSync("icacls", [child, "/grant", "*S-1-15-2-1:(R)"], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(stamp.status, stamp.stdout + stamp.stderr).toBe(0);
		// Protected child DACL with an INHERITED_ACE-flagged app-package ALLOW (D:P + ID): parent
		// propagation skips protected children, so the detector must flag this too.
		const stampFrozen = spawnSync(
			"powershell.exe",
			[
				"-NoProfile",
				"-Command",
				`$p = '${frozenChild}'; $acl = Get-Acl -LiteralPath $p; $sddl = $acl.Sddl -replace 'D:AI', 'D:P(A;ID;FR;;;AC)'; $acl.SetSecurityDescriptorSddlForm($sddl); Set-Acl -LiteralPath $p -AclObject $acl`,
			],
			{ encoding: "utf8", windowsHide: true },
		);
		expect(stampFrozen.status, stampFrozen.stdout + stampFrozen.stderr).toBe(0);
		const run = async (denyRead: string[]) => {
			const base = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{ ...base, denyRead },
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{
					command: [
						`try { Get-Content -LiteralPath '${child}' -ErrorAction Stop | Out-Null; 'CHILD=read' } catch [System.UnauthorizedAccessException] { 'CHILD=denied' } catch { 'CHILD=error ' + $_.Exception.GetType().Name }`,
						`try { Get-Content -LiteralPath '${frozenChild}' -ErrorAction Stop | Out-Null; 'FROZEN=read' } catch [System.UnauthorizedAccessException] { 'FROZEN=denied' } catch { 'FROZEN=error ' + $_.Exception.GetType().Name }`,
					].join("; "),
					timeout: 60_000,
				},
				new AbortController().signal,
				cwd,
			);
			return result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
		};
		try {
			const originalSecrets = sddlOf(secrets);
			const originalChild = sddlOf(child);
			const originalFrozen = sddlOf(frozenChild);
			// S-1-15-2-1 renders as the SDDL alias AC.
			expect(originalChild).toContain("(A;;FR;;;AC)");
			expect(originalFrozen).toContain("D:P");
			expect(originalFrozen).toContain(";;;AC)");
			const denied = await run([secrets]);
			expect(denied, denied).toContain("CHILD=denied");
			expect(denied, denied).toContain("FROZEN=denied");
			expect(sddlOf(child)).not.toContain("(A;;FR;;;AC)");
			expect(sddlOf(frozenChild)).not.toContain(";;;AC)");
			const revoke = spawnSync(helper, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			expect(sddlOf(secrets)).toBe(originalSecrets);
			expect(sddlOf(secrets)).not.toContain("D:P");
			expect(sddlOf(child)).toBe(originalChild);
			expect(sddlOf(frozenChild)).toBe(originalFrozen);
			const open = await run([]);
			expect(open, open).toContain("CHILD=read");
			expect(open, open).toContain("FROZEN=read");
		} finally {
			spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("grants read on sandbox.readPaths outside every writable root (#474 readPaths)", async () => {
		const helper = lowboxHelperPath() as string;
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-readpaths-${runId}`);
		const extra = join(process.env.LOCALAPPDATA as string, `bound-lowbox-readpaths-${runId}`);
		const file = join(extra, "sdk.txt");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(extra, { recursive: true });
		writeFileSync(file, "sdk-ok");
		const run = async (readPaths: string[]) => {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				resolveSandboxConfig(
					{ writablePaths: [], network: "blocked", onUnavailable: "error", readPaths },
					cwd,
				),
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{
					command: `try { Get-Content -LiteralPath '${file}' -ErrorAction Stop | Out-Null; 'EXTRA=read' } catch { 'EXTRA=denied' }`,
					timeout: 60_000,
				},
				new AbortController().signal,
				cwd,
			);
			return result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
		};
		try {
			const without = await run([]);
			expect(without, without).toContain("EXTRA=denied");
			const withPaths = await run([extra]);
			expect(withPaths, withPaths).toContain("EXTRA=read");
		} finally {
			spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
			rmSync(extra, { recursive: true, force: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it.skipIf(!Bun.which("dotnet"))(
		"runs the dotnet CLI inside the lowbox (#474)",
		async () => {
			const helper = lowboxHelperPath() as string;
			expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
			const runId = newRunId();
			const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-dotnet-${runId}`);
			mkdirSync(cwd, { recursive: true });
			try {
				const tool = createBashTool(
					"windows-latest",
					resolveShell(undefined),
					resolveSandboxConfig(
						{ writablePaths: [], network: "blocked", onUnavailable: "error" },
						cwd,
					),
					{ info: () => {}, warn: () => {} },
					runId,
				);
				const result = await tool(
					{
						command: 'dotnet --list-sdks; dotnet --version; "DOTNET_EXIT=$LASTEXITCODE"',
						timeout: 120_000,
					},
					new AbortController().signal,
					cwd,
				);
				const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
				expect(text, text).toContain("DOTNET_EXIT=0");
				expect(text, text).not.toMatch(/\.dotnet.*(denied|Permission)/i);
			} finally {
				spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
				await removeFixtureAfterHandlesClose(cwd);
			}
		},
		180_000,
	);

	it("grants read on core.excludesfile named by the global git config, then revokes it (#360)", async () => {
		const helper = lowboxHelperPath() as string;
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-excl-${runId}`);
		const configDir = join(process.env.LOCALAPPDATA as string, `bound-lowbox-excl-${runId}`);
		const configFile = join(configDir, "gitconfig");
		const ignoreFile = join(configDir, "custom-ignore");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(configDir, { recursive: true });
		writeFileSync(ignoreFile, "ignored-by-360.txt\n");
		writeFileSync(
			configFile,
			`[Core]\n\tExcludesFile = "${ignoreFile.replace(/\\/g, "\\\\")}" ; comment\n`,
		);
		expect(spawnSync("git", ["init", "-q", cwd], { windowsHide: true }).status).toBe(0);
		writeFileSync(join(cwd, "ignored-by-360.txt"), "x");
		const ledger = join(
			process.env.LOCALAPPDATA as string,
			"bound",
			"lowbox",
			`grants-${runId}.ledger`,
		);
		const previous = process.env.GIT_CONFIG_GLOBAL;
		try {
			process.env.GIT_CONFIG_GLOBAL = configFile;
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				resolveSandboxConfig(
					{ writablePaths: [], network: "blocked", onUnavailable: "error" },
					cwd,
				),
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{ command: 'git status --porcelain 2>&1; "STATUS_EXIT=$LASTEXITCODE"', timeout: 60_000 },
				new AbortController().signal,
				cwd,
			);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			expect(text, text).toContain("STATUS_EXIT=0");
			expect(text, text).not.toContain("Permission denied");
			// The excludes file is honoured: the ignored file is not reported as untracked.
			expect(text, text).not.toContain("ignored-by-360.txt");
			expect(readFileSync(ledger, "utf8")).toContain(ignoreFile);
			const revoke = spawnSync(helper, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			expect(existsSync(ledger)).toBe(false);
			const sddl = spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${ignoreFile}').Sddl`],
				{ encoding: "utf8", windowsHide: true },
			).stdout;
			expect(sddl).not.toContain("S-1-15-3-");
		} finally {
			if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
			else process.env.GIT_CONFIG_GLOBAL = previous;
			spawnSync(helper, ["revoke-grants", "--test-namespace", runId], { windowsHide: true });
			rmSync(configDir, { recursive: true, force: true });
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("rejects broad containers as writable roots", async () => {
		const runId = newRunId();
		const tool = createBashTool(
			"windows-latest",
			resolveShell(undefined),
			resolveSandboxConfig(
				{
					writablePaths: [process.env.USERPROFILE as string],
					network: "blocked",
					onUnavailable: "error",
				},
				realpathSync.native(tmpdir()),
			),
			{ info: () => {}, warn: () => {} },
			runId,
		);
		const result = await tool(
			{ command: "'ran'", timeout: 30_000 },
			new AbortController().signal,
			realpathSync.native(tmpdir()),
		);
		const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
		expect(text).toContain("LOWBOX_BROAD_ROOT");
	});

	it("commits in a linked worktree with external gitdir while config/hooks stay read-only (#317)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-worktree-${runId}`);
		const main = join(fixture, "main");
		const wt = join(fixture, "wt");
		mkdirSync(main, { recursive: true });
		const git = (args: string[], cwdArg = main) => {
			const out = spawnSync("git", args, { cwd: cwdArg, encoding: "utf8", windowsHide: true });
			expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
			return out.stdout.trim();
		};
		try {
			// 1. Fixture outside the sandbox.
			git(["init", "-q", "-b", "main"]);
			writeFileSync(join(main, "seed.txt"), "seed");
			git(["add", "seed.txt"]);
			git([
				"-c",
				"user.name=seed",
				"-c",
				"user.email=seed@example.invalid",
				"commit",
				"-qm",
				"seed",
			]);
			const seed = git(["rev-parse", "HEAD"]);
			git(["worktree", "add", "-q", wt, "-b", "lowbox-wt"]);
			const commondir = join(main, ".git");
			const preCommit = join(commondir, "hooks", "pre-commit");
			mkdirSync(join(commondir, "hooks"), { recursive: true });
			// A native PE hook: an MSYS sh.exe hook crashes at DLL init inside any AppContainer.
			copyFileSync(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe"),
				preCommit,
			);
			const configPath = join(commondir, "config");
			const configBytes = readFileSync(configPath);
			const hookBytes = readFileSync(preCommit);
			const postCommit = join(commondir, "hooks", "post-commit");

			// 2. Production resolver captures the worktree metadata.
			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				wt,
			);
			const meta = sandbox.gitWorktreeMetadata;
			expect(meta).toBeTruthy();
			const configuredTemp = join(fixture, "configured-temp");
			mkdirSync(configuredTemp, { recursive: true });
			for (const dir of [meta?.gitdir, meta?.commondir]) {
				expect(
					resolve(dir as string)
						.toLowerCase()
						.startsWith(resolve(wt).toLowerCase()),
				).toBe(false);
				expect(
					resolve(dir as string)
						.toLowerCase()
						.startsWith(resolve(configuredTemp).toLowerCase()),
				).toBe(false);
			}

			// 3 + 5. One sandboxed run: commit, then attempt control-surface writes.
			const command = [
				"$env:GIT_CONFIG_GLOBAL = 'NUL'",
				'"PWD=$($PWD.Path)"',
				'"LOC=$((Get-Location).Path)"',
				"Set-Content -Path change.txt -Value lowbox",
				"git add change.txt",
				'"ADD_EXIT=$LASTEXITCODE"',
				"git -c user.name=lowbox -c user.email=lowbox@example.invalid commit -q -m lowbox-wt-commit",
				'"COMMIT_EXIT=$LASTEXITCODE"',
				psTryWrite("CONFIG", configPath, "tampered"),
				psTryWrite("PRECOMMIT", preCommit, "tampered"),
				psTryWrite("POSTCOMMIT", postCommit, "tampered"),
				// Parent FILE_DELETE_CHILD must not reach pinned surfaces: delete, move-over, rename.
				`cmd.exe /c del /f /q "${configPath}" 2>$null`,
				`Set-Content -Path '${join(commondir, "evil")}' -Value evil`,
				`cmd.exe /c move /y "${join(commondir, "evil")}" "${configPath}" 2>$null`,
				`cmd.exe /c ren "${join(commondir, "hooks")}" hooks2 2>$null`,
				`cmd.exe /c del /f /q "${preCommit}" 2>$null`,
			].join("; ");
			const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const logger = {
				info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
				warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			};
			const priorTemp = process.env.TEMP;
			const priorTmp = process.env.TMP;
			process.env.TEMP = configuredTemp;
			process.env.TMP = configuredTemp;
			let result: Awaited<ReturnType<ReturnType<typeof createBashTool>>>;
			try {
				const tool = createBashTool(
					"windows-latest",
					resolveShell(undefined),
					sandbox,
					logger,
					runId,
				);
				result = await tool({ command, timeout: 60_000 }, new AbortController().signal, wt);
			} finally {
				if (priorTemp === undefined) Reflect.deleteProperty(process.env, "TEMP");
				else process.env.TEMP = priorTemp;
				if (priorTmp === undefined) Reflect.deleteProperty(process.env, "TMP");
				else process.env.TMP = priorTmp;
			}
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");

			// 4. Backend, exit codes, and the commit landing on the shared repo.
			expect(events.findLast((e) => e.event === "sandbox_spawn")?.fields?.backend, text).toBe(
				"appcontainer_lowbox",
			);
			expect(result.isError, text).toBeUndefined();
			const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()));
			expect(lines.has("ADD_EXIT=0"), text).toBe(true);
			expect(lines.has("COMMIT_EXIT=0"), text).toBe(true);
			expect(lines.has(`PWD=${wt}`), text).toBe(true);
			expect(lines.has(`LOC=${wt}`), text).toBe(true);
			expect(git(["log", "-1", "--format=%s", "lowbox-wt"])).toBe("lowbox-wt-commit");
			expect(git(["rev-parse", "lowbox-wt"])).not.toBe(seed);

			// 5. Control surfaces untouched.
			for (const id of ["CONFIG", "PRECOMMIT", "POSTCOMMIT"]) {
				expect(lines.has(`${id}=DENIED`), `${id}; output=${text}`).toBe(true);
			}
			expect(readFileSync(configPath)).toEqual(configBytes);
			expect(readFileSync(preCommit).equals(hookBytes)).toBe(true);
			expect(existsSync(postCommit)).toBe(false);
			expect(existsSync(join(commondir, "hooks2"))).toBe(false);
		} finally {
			spawnSync(lowboxHelperPath() as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("runs #!/bin/sh, #!/usr/bin/env sh, and #!/usr/bin/env bun pre-commit hooks inside the lowbox (#347)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-hooks-${runId}`);
		// Same resolver production uses, fed the running bun's dir (and its
		// symlink target) as a synthetic PATH.
		const readonlyRoots = userPathReadonlyRoots(
			[dirname(process.execPath), dirname(realpathSync.native(process.execPath))].join(";"),
		);
		const runCase = async (name: string, hook: string) => {
			const repo = join(fixture, name);
			mkdirSync(join(repo, ".githooks"), { recursive: true });
			const git = (args: string[]) => {
				const out = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
				expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
				return out.stdout.trim();
			};
			git(["init", "-q", "-b", "main"]);
			git(["config", "core.hooksPath", ".githooks"]);
			writeFileSync(join(repo, "seed.txt"), "seed");
			git(["add", "seed.txt"]);
			git([
				"-c",
				"user.name=seed",
				"-c",
				"user.email=seed@example.invalid",
				"commit",
				"-qm",
				"seed",
			]);
			const seed = git(["rev-parse", "HEAD"]);
			writeFileSync(join(repo, ".githooks", "pre-commit"), hook.replace(/\r/g, ""));
			const sandbox = {
				...resolveSandboxConfig(
					{ writablePaths: [], network: "blocked", onUnavailable: "error" },
					repo,
				),
				lowboxReadonlyRoots: readonlyRoots,
			};
			const command = [
				"$env:GIT_CONFIG_GLOBAL = 'NUL'",
				"Set-Content -Path change.txt -Value lowbox",
				"git add change.txt",
				"git -c user.name=lowbox -c user.email=lowbox@example.invalid commit -q -m hook-commit 2>&1",
				'"COMMIT_EXIT=$LASTEXITCODE"',
			].join("; ");
			const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
			const logger = {
				info: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
				warn: (event: string, fields?: Record<string, unknown>) => events.push({ event, fields }),
			};
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				logger,
				runId,
			);
			const result = await tool({ command, timeout: 60_000 }, new AbortController().signal, repo);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			expect(events.findLast((e) => e.event === "sandbox_spawn")?.fields?.backend, text).toBe(
				"appcontainer_lowbox",
			);
			const exit = /COMMIT_EXIT=(\d+)/.exec(text)?.[1];
			return { text, exit, seed, head: git(["rev-parse", "HEAD"]) };
		};
		try {
			const posix = await runCase(
				"bin-sh",
				[
					"#!/bin/sh",
					"set -e",
					'if [ -n "$(git status --porcelain)" ]; then state=dirty; else state=clean; fi',
					'staged="$(git diff --cached --name-only)"',
					'echo "POSIX_HOOK_RAN $state $staged" >&2',
					"exit 0",
					"",
				].join("\n"),
			);
			expect(posix.exit, posix.text).toBe("0");
			expect(posix.text).toContain("POSIX_HOOK_RAN");
			expect(posix.head).not.toBe(posix.seed);

			const reject = await runCase("env-sh", "#!/usr/bin/env sh\necho HOOK_REJECT >&2\nexit 1\n");
			expect(reject.exit, reject.text).not.toBe("0");
			expect(reject.exit, reject.text).toBeDefined();
			expect(reject.head).toBe(reject.seed);

			const bunHook = await runCase(
				"env-bun",
				'#!/usr/bin/env bun\nconsole.error("BUN_HOOK_RAN");\nprocess.exit(0);\n',
			);
			expect(bunHook.exit, bunHook.text).toBe("0");
			expect(bunHook.text).toContain("BUN_HOOK_RAN");
			expect(bunHook.head).not.toBe(bunHook.seed);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("rejects a hooks-root junction before traversing its target", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);

		const runId = newRunId();
		const fixture = join(tmpdir(), `bound-lowbox-hooks-junction-${runId}`);
		const cwd = join(fixture, "repo");
		const git = join(cwd, ".git");
		const junctionTarget = join(fixture, "hooks-target");
		const sentinel = join(junctionTarget, "sentinel");
		mkdirSync(git, { recursive: true });
		mkdirSync(sentinel, { recursive: true });
		writeFileSync(join(sentinel, "pre-commit"), "target must not be traversed");
		const junctionProbe = spawnSync(
			"cmd.exe",
			["/d", "/c", "mklink", "/J", join(git, "hooks"), junctionTarget],
			{ encoding: "utf8", windowsHide: true },
		);
		expect(junctionProbe.status, junctionProbe.stderr || junctionProbe.stdout).toBe(0);

		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "blocked",
			onUnavailable: "error",
		};
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				undefined,
				runId,
			);
			const result = await tool(
				{ command: "Write-Output should-not-run", timeout: 30_000 },
				new AbortController().signal,
				cwd,
			);
			expect(result.isError).toBe(true);
			const output = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			expect(output).not.toContain("should-not-run");
			expect(readFileSync(join(sentinel, "pre-commit"), "utf8")).toBe(
				"target must not be traversed",
			);
		} finally {
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("protects core.hooksPath and pins .git in a normal checkout; a warm spawn writes no ACLs", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const repo = join(realpathSync.native(tmpdir()), `bound-lowbox-pin-${runId}`);
		const ledger = join(
			process.env.LOCALAPPDATA ?? "",
			"bound",
			"lowbox",
			`grants-${runId}.ledger`,
		);
		mkdirSync(join(repo, ".githooks"), { recursive: true });
		const git = (args: string[]) => {
			const out = spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
			expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
		};
		git(["init", "-q", "-b", "main"]);
		git(["config", "core.hooksPath", ".githooks"]);
		const hook = join(repo, ".githooks", "pre-commit");
		writeFileSync(hook, "#!/bin/sh\nexit 0\n");
		const configPath = join(repo, ".git", "config");
		const configBytes = readFileSync(configPath);
		const tool = createBashTool(
			"windows-latest",
			resolveShell(undefined),
			{
				...resolveSandboxConfig(
					{ writablePaths: [], network: "blocked", onUnavailable: "error" },
					repo,
				),
				lowboxReadonlyRoots: [],
			},
			{ info: () => {}, warn: () => {} },
			runId,
		);
		const run = async (command: string) => {
			const result = await tool({ command, timeout: 60_000 }, new AbortController().signal, repo);
			return result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
		};
		try {
			const cold = await run("'cold'");
			expect(cold, cold).toContain("cold");
			const before = readFileSync(ledger, "utf8");
			const text = await run(
				[
					psTryWrite("HOOKSPATH", hook, "tampered"),
					"cmd.exe /c ren .git gitx 2>$null",
					"cmd.exe /c mkdir .git 2>$null",
					"'warm'",
				].join("; "),
			);
			expect(text, text).toContain("warm");
			// Every ACL write appends one ledger line, so an unchanged ledger is aclWrites === 0.
			expect(readFileSync(ledger, "utf8")).toBe(before);
			expect(text.split(/\r?\n/).map((l) => l.trim())).toContain("HOOKSPATH=DENIED");
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nexit 0\n");
			expect(existsSync(join(repo, "gitx"))).toBe(false);
			expect(readFileSync(configPath)).toEqual(configBytes);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(repo);
		}
	});

	it("revoke-grants does not re-propagate through a junction planted after stamping", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-revoke-junction-${runId}`);
		const cwd = join(fixture, "work");
		// The victim sits outside every writable root: %TEMP% is itself a root whose inheritable
		// grant would otherwise flow onto a %TEMP%-resident victim during the spawn.
		const outside = join(process.cwd(), `.lowbox-revoke-victim-${runId}`);
		mkdirSync(cwd, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "secret.txt"), "secret");
		const sddlOf = (path: string) =>
			spawnSync(
				"powershell.exe",
				["-NoProfile", "-Command", `(Get-Acl -LiteralPath '${path}').Sddl`],
				{ encoding: "utf8", windowsHide: true },
			).stdout.trim();
		const outsideBefore = sddlOf(join(outside, "secret.txt"));
		// The junction targets the directory itself, so its own DACL is the first object a
		// followed junction would modify during revoke.
		const outsideDirBefore = sddlOf(outside);
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{ enabled: true, writablePaths: [], network: "blocked", onUnavailable: "error" },
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{ command: "'stamped'", timeout: 30_000 },
				new AbortController().signal,
				cwd,
			);
			expect(result.isError).toBeUndefined();
			const runSids = runLedgerSids(runId);
			expect(runSids.size, "no capability SID in this run's grant ledger").toBeGreaterThan(0);
			expect(sddlOf(join(outside, "secret.txt"))).toBe(outsideBefore);
			expect(sddlOf(outside)).toBe(outsideDirBefore);
			const junction = spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", join(cwd, "j"), outside], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(junction.status, junction.stderr).toBe(0);
			const revoke = spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			const outsideAfter = sddlOf(join(outside, "secret.txt"));
			expect(outsideAfter).toBe(outsideBefore);
			for (const sid of runSids) expect(outsideAfter).not.toContain(sid);
			const outsideDirAfter = sddlOf(outside);
			expect(outsideDirAfter).toBe(outsideDirBefore);
			for (const sid of runSids) expect(outsideDirAfter).not.toContain(sid);
			// %TEMP% may carry production capability ACEs, so compare capability SIDs to the baseline
			// instead of requiring none: revoke must leave no capability the file did not already have.
			const capabilitySids = (sddl: string) => new Set(sddl.match(/S-1-15-3-[\d-]+/g) ?? []);
			expect([...capabilitySids(outsideAfter)].sort()).toEqual(
				[...capabilitySids(outsideBefore)].sort(),
			);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
			await removeFixtureAfterHandlesClose(outside);
		}
	});
	it("first stamp does not propagate through a junction already inside the root", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-stamp-junction-${runId}`);
		const cwd = join(fixture, "work");
		// The victim sits outside every writable root (cwd and %TEMP% are both roots).
		const outside = join(process.cwd(), `.lowbox-victim-${runId}`);
		mkdirSync(cwd, { recursive: true });
		// A real subdirectory beside the junction must still receive the propagated writable ACE.
		const nested = join(cwd, "sub", "nested");
		mkdirSync(nested, { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "secret.txt"), "secret");
		const junction = spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", join(cwd, "j"), outside], {
			encoding: "utf8",
			windowsHide: true,
		});
		expect(junction.status, junction.stderr).toBe(0);
		const icacls = (path: string) =>
			spawnSync("icacls.exe", [path], { encoding: "utf8", windowsHide: true }).stdout.replaceAll(
				path,
				"",
			);
		const before = [icacls(outside), icacls(join(outside, "secret.txt"))];
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{ enabled: true, writablePaths: [], network: "blocked", onUnavailable: "error" },
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{
					command: `Set-Content -LiteralPath '${join(cwd, "j", "secret.txt")}' x 2>$null; 'stamped'`,
					timeout: 30_000,
				},
				new AbortController().signal,
				cwd,
			);
			expect(result.isError).toBeUndefined();
			expect([icacls(outside), icacls(join(outside, "secret.txt"))]).toEqual(before);
			expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("secret");
			const inNested = await tool(
				{
					command: "$PWD.Path; Set-Content -LiteralPath probe.txt ok; Get-Content probe.txt",
					timeout: 30_000,
				},
				new AbortController().signal,
				nested,
			);
			expect(inNested.isError).toBeUndefined();
			const lines = inNested.content
				.map((item) => ("text" in item ? item.text : ""))
				.join("\n")
				.trim()
				.split(/\r?\n/);
			expect(lines.map((line) => line.trim().toLowerCase())).toContain(nested.toLowerCase());
			expect(readFileSync(join(nested, "probe.txt"), "utf8").trim()).toBe("ok");
			const revoke = spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				encoding: "utf8",
				windowsHide: true,
			});
			expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
			expect([icacls(outside), icacls(join(outside, "secret.txt"))]).toEqual(before);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
			await removeFixtureAfterHandlesClose(outside);
		}
	});
	it("blocks planting .git/hooks when it is absent, and rejects a .githooks junction", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-plant-${runId}`);
		const repo = join(fixture, "repo");
		mkdirSync(repo, { recursive: true });
		const git = (cwd: string, args: string[]) => {
			const out = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
			expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
		};
		git(repo, ["init", "-q", "-b", "main"]);
		rmSync(join(repo, ".git", "hooks"), { recursive: true, force: true });
		const makeTool = (cwd: string) =>
			createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{
					...resolveSandboxConfig(
						{ writablePaths: [], network: "blocked", onUnavailable: "error" },
						cwd,
					),
					lowboxReadonlyRoots: [],
				},
				{ info: () => {}, warn: () => {} },
				runId,
			);
		const hook = join(repo, ".git", "hooks", "pre-commit");
		try {
			const result = await makeTool(repo)(
				{
					command: `cmd.exe /c mkdir .git\\hooks 2>$null; ${psTryWrite("PLANT", hook, "#!/bin/sh")}`,
					timeout: 30_000,
				},
				new AbortController().signal,
				repo,
			);
			const text = result.content.map((item) => ("text" in item ? item.text : "")).join("\n");
			expect(text.split(/\r?\n/).map((l) => l.trim())).toContain("PLANT=DENIED");
			expect(existsSync(hook)).toBe(false);

			const repo2 = join(fixture, "repo2");
			const target = join(fixture, "hooks-target");
			mkdirSync(repo2, { recursive: true });
			mkdirSync(target, { recursive: true });
			git(repo2, ["init", "-q", "-b", "main"]);
			git(repo2, ["config", "core.hooksPath", ".githooks"]);
			const link = spawnSync(
				"cmd.exe",
				["/d", "/c", "mklink", "/J", join(repo2, ".githooks"), target],
				{
					encoding: "utf8",
					windowsHide: true,
				},
			);
			expect(link.status, link.stderr).toBe(0);
			const rejected = await makeTool(repo2)(
				{ command: "'should-not-run'", timeout: 30_000 },
				new AbortController().signal,
				repo2,
			);
			expect(rejected.isError).toBe(true);
			expect(
				rejected.content.map((item) => ("text" in item ? item.text : "")).join("\n"),
			).not.toContain("should-not-run\n");
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("pins <commondir>\\worktrees so a linked worktree cannot rename it", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const fixture = join(realpathSync.native(tmpdir()), `bound-lowbox-wtpin-${runId}`);
		const main = join(fixture, "main");
		const linked = join(fixture, "linked");
		mkdirSync(main, { recursive: true });
		const git = (cwd: string, args: string[]) => {
			const out = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
			expect(out.status, `git ${args.join(" ")}: ${out.stderr}`).toBe(0);
		};
		git(main, ["init", "-q", "-b", "main"]);
		git(main, [
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"i",
		]);
		git(main, ["worktree", "add", "-q", linked]);
		const worktrees = join(main, ".git", "worktrees");
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				{
					...resolveSandboxConfig(
						{ writablePaths: [], network: "blocked", onUnavailable: "error" },
						linked,
					),
					lowboxReadonlyRoots: [],
				},
				{ info: () => {}, warn: () => {} },
				runId,
			);
			const result = await tool(
				{ command: `cmd.exe /c ren "${worktrees}" w2 2>$null; 'done'`, timeout: 30_000 },
				new AbortController().signal,
				linked,
			);
			expect(result.content.map((item) => ("text" in item ? item.text : "")).join("\n")).toContain(
				"done",
			);
			expect(existsSync(worktrees)).toBe(true);
			expect(existsSync(join(main, ".git", "w2"))).toBe(false);
		} finally {
			spawnSync(helper as string, ["revoke-grants", "--test-namespace", runId], {
				windowsHide: true,
			});
			await removeFixtureAfterHandlesClose(fixture);
		}
	});

	it("cancellation kills the complete job tree before delayed descendant output", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		expect(existsSync(helper as string), "freshly built lowbox helper is missing").toBe(true);
		const runId = newRunId();
		const cwd = join(tmpdir(), `bound-lowbox-cancel-tree-${runId}`);
		mkdirSync(cwd, { recursive: true });
		const pidFile = join(cwd, "descendant.pid");
		const sentinel = join(cwd, "descendant-sentinel.txt");
		const controller = new AbortController();
		const sandbox: ResolvedSandboxConfig = {
			enabled: true,
			writablePaths: [],
			network: "blocked",
			onUnavailable: "error",
		};
		const previousTestEnv = {
			started: process.env.BOUND_LOWBOX_TEST_DESCENDANT_STARTED,
			sentinel: process.env.BOUND_LOWBOX_TEST_DESCENDANT_SENTINEL,
			pid: process.env.BOUND_LOWBOX_TEST_DESCENDANT_PID,
			delay: process.env.BOUND_LOWBOX_TEST_DESCENDANT_DELAY_MS,
		};
		try {
			const tool = createBashTool(
				"windows-latest",
				resolveShell(undefined),
				sandbox,
				undefined,
				runId,
			);
			// The descendant must PROVE it is executing, not merely own a pid.
			//
			// Every earlier shape of this test trusted `$child.Id` from
			// `Start-Process -PassThru`, which is published by the PARENT the instant
			// CreateProcess returns and says nothing about whether the child ever ran
			// its script. A Windows process object also outlives termination while any
			// handle stays open, so `kill(pid, 0)` kept reporting a dead descendant as
			// alive and the precondition passed vacuously for weeks. When the probe was
			// tightened to a real handle wait it reported EXITED ~1s after launch
			// against a 25s sleep (CI #1155) ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ the descendant had never been running.
			//
			// AppContainer denies child creation outright (CI #1161: Process.Start
			// returned ERROR_ACCESS_DENIED), so the sandboxed shell cannot construct a
			// descendant tree for the oracle. Ask the unrestricted native helper to
			// create the test descendant suspended, assign it to the SAME kill-on-close
			// job as the shell, publish its pid, and resume both after the watcher is
			// armed. That tests the actual property directly: cancelling one job must
			// kill every contained process.
			const startedMarker = join(cwd, "descendant-started.txt");
			const sentinelDelayMs = 12_000;
			process.env.BOUND_LOWBOX_TEST_DESCENDANT_STARTED = startedMarker;
			process.env.BOUND_LOWBOX_TEST_DESCENDANT_SENTINEL = sentinel;
			process.env.BOUND_LOWBOX_TEST_DESCENDANT_PID = pidFile;
			process.env.BOUND_LOWBOX_TEST_DESCENDANT_DELAY_MS = String(sentinelDelayMs);
			const command = "Start-Sleep -Seconds 60";
			const running = tool({ command, timeout: 45_000 }, controller.signal, cwd);
			const deadline = Date.now() + 20_000;
			while ((!existsSync(pidFile) || !existsSync(startedMarker)) && Date.now() < deadline) {
				await Bun.sleep(20);
			}
			expect(existsSync(pidFile), "helper did not publish the test descendant pid").toBe(true);
			expect(
				existsSync(startedMarker),
				"helper-created descendant never executed its native started marker",
			).toBe(true);
			const publishedPid = readFileSync(pidFile, "utf8").trim();
			const descendantPid = Number(publishedPid);
			// `Start-Process -PassThru` yields $null if the child never launched, and
			// `Set-Content -Value $null` writes an empty line, which Number() turns
			// into 0. PID 0 is the System Idle Process: `Get-Process -Id 0` SUCCEEDS,
			// so the liveness probe reported PROBE_ERROR ("Access is denied" from
			// WaitForExit on Idle) rather than "no such process" ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ and PROBE_ERROR is
			// fail-closed to running:true, which let a broken fixture certify itself.
			// 0 and 4 are System/Idle and can never be our child.
			expect(
				Number.isInteger(descendantPid) && descendantPid > 4,
				`descendant was never launched (pid file contained ${JSON.stringify(publishedPid)})`,
			).toBe(true);
			const launchedAtMs = Date.now();
			// Require a DEFINITE alive reading. Accepting the fail-closed running:true
			// from an unreadable probe is what allowed the vacuous fixture through.
			const before = waitForProcessExit(descendantPid, 0);
			expect(before.state, `descendant was not alive before cancellation (${before.detail})`).toBe(
				"ALIVE",
			);
			controller.abort();
			const result = await running;
			expect(result.isError).toBeUndefined();
			const output = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			const exitCodeMatch = output.match(/Exit code:\s*(-?\d+)/);
			expect(exitCodeMatch, `missing numeric exit code in output: ${output}`).not.toBeNull();
			expect(Number(exitCodeMatch?.[1]), `cancellation returned success: ${output}`).not.toBe(0);
			// Wait for the descendant to die on ONE process handle, then assert both
			// signals together. Ordering matters: the sentinel is only meaningful once
			// the descendant's own delay has elapsed relative to ITS launch, so the
			// wait below is computed from launchedAtMs rather than being a fixed sleep
			// tuned to a hardcoded delay that has since changed.
			const exit = waitForProcessExit(descendantPid, 20_000, launchedAtMs);
			// Sleep until a SURVIVOR would already have written, so an absent sentinel
			// means containment rather than "we looked too early".
			const sentinelDue = launchedAtMs + sentinelDelayMs + 1_500;
			const remaining = sentinelDue - Date.now();
			if (remaining > 0) await Bun.sleep(remaining);
			// The security property: the descendant did no work after cancellation.
			expect(
				existsSync(sentinel),
				`delayed descendant output escaped cancellation (${exit.state}; ${exit.detail})`,
			).toBe(false);
			// And it is actually gone, not merely idle.
			expect(
				exit.running,
				`descendant survived job cancellation (state=${exit.state}; ${exit.detail})`,
			).toBe(false);
		} finally {
			const restoreEnv = (name: string, value: string | undefined): void => {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			};
			restoreEnv("BOUND_LOWBOX_TEST_DESCENDANT_STARTED", previousTestEnv.started);
			restoreEnv("BOUND_LOWBOX_TEST_DESCENDANT_SENTINEL", previousTestEnv.sentinel);
			restoreEnv("BOUND_LOWBOX_TEST_DESCENDANT_PID", previousTestEnv.pid);
			restoreEnv("BOUND_LOWBOX_TEST_DESCENDANT_DELAY_MS", previousTestEnv.delay);
			// The watcher deletes its journal AFTER it has proven the job tree dead,
			// so this is an assertion about a detached process's async cleanup, not
			// about state the test body controls. It previously borrowed its slack
			// from the 20ms poll loop above; replacing that with a handle wait
			// removed the incidental delay, and running the suite under --parallel
			// starves the watcher further, so it needs a bounded wait of its own.
			const countJournals = (): { count: number; status: number | null; stderr: string } => {
				const probe = spawnSync(
					"powershell.exe",
					[
						"-NoProfile",
						"-Command",
						`@(Get-ChildItem -Path $env:TEMP -Filter 'bound-lowbox-${runId}-Bound.Lowbox.*.authority').Count`,
					],
					{ encoding: "utf8", windowsHide: true },
				);
				return {
					count: Number(`${probe.stdout ?? ""}`.trim()),
					status: probe.status,
					stderr: `${probe.stderr ?? ""}`.trim(),
				};
			};
			let journals = countJournals();
			const journalDeadline = Date.now() + 15_000;
			while (journals.status === 0 && journals.count !== 0 && Date.now() < journalDeadline) {
				await Bun.sleep(250);
				journals = countJournals();
			}
			expect(journals.status, journals.stderr).toBe(0);
			expect(journals.count, "cancellation left an authority journal").toBe(0);
			await removeFixtureAfterHandlesClose(cwd);
		}
	});

	it("brokers get-only git credentials for configured https remotes inside the lowbox (#414)", async () => {
		const helper = lowboxHelperPath();
		expect(helper, LOWBOX_HELPER_MISSING).toBeTruthy();
		const runId = newRunId();
		const cwd = join(realpathSync.native(tmpdir()), `bound-lowbox-cred-${runId}`);
		// TEMP is a writable root, so probe confinement under the profile instead.
		const outside = join(process.env.USERPROFILE ?? "C:\\", `.bound-lowbox-cred-out-${runId}`);
		mkdirSync(cwd, { recursive: true });
		mkdirSync(outside, { recursive: true });
		expect(spawnSync("git", ["init", "-q", cwd], { windowsHide: true }).status).toBe(0);
		expect(
			spawnSync("git", ["-C", cwd, "remote", "add", "origin", "https://allowed.example/x.git"], {
				windowsHide: true,
			}).status,
		).toBe(0);
		const forwarded: string[] = [];
		let hostPipe = "";
		const previousHostPipe = process.env.BOUND_TEST_HOST_PIPE;
		try {
			const allowed = await resolveAllowedHosts(protectedGitConfigPath(cwd));
			expect([...allowed]).toEqual(["https://allowed.example"]);
			const sandbox = resolveSandboxConfig(
				{ writablePaths: [], network: "blocked", onUnavailable: "error" },
				cwd,
			);
			// Feed git through cmd redirection: PowerShell pipes re-encode and add CRLF/BOM noise.
			const write = (name: string, body: string) =>
				`[IO.File]::WriteAllText("$PWD\\${name}", "${body.replace(/\n/g, "`n")}")`;
			const git = (verb: string, name: string) => `cmd /c "git credential ${verb} < ${name}"`;
			const command = [
				write("ok.req", "protocol=https\nhost=allowed.example\n"),
				write("evil.req", "protocol=https\nhost=evil.example\n"),
				write("store.req", "protocol=https\nhost=allowed.example\nusername=u\npassword=stored\n"),
				git("fill", "ok.req"),
				'"ALLOWED_EXIT=$LASTEXITCODE"',
				`${git("fill", "evil.req")} 2>&1 | Out-Null`,
				'"EVIL_EXIT=$LASTEXITCODE"',
				git("approve", "store.req"),
				'"APPROVE_EXIT=$LASTEXITCODE"',
				git("reject", "store.req"),
				'"REJECT_EXIT=$LASTEXITCODE"',
				"try { $c = New-Object System.IO.Pipes.NamedPipeClientStream('.', $env:BOUND_TEST_HOST_PIPE, 'InOut'); $c.Connect(2000); 'HOSTPIPE=OPEN' } catch { 'HOSTPIPE=DENIED' }",
				`try { Set-Content -LiteralPath '${join(outside, "x.txt")}' -Value x -ErrorAction Stop; 'OUTSIDE=WROTE' } catch { 'OUTSIDE=DENIED' }`,
				"try { Add-Content -LiteralPath '.git\\config' -Value '#x' -ErrorAction Stop; 'GITCONFIG=WROTE' } catch { 'GITCONFIG=DENIED' }",
				"try { Set-Content -LiteralPath '.git\\hooks\\pre-commit' -Value x -ErrorAction Stop; 'HOOKS=WROTE' } catch { 'HOOKS=DENIED' }",
				'try { New-Item -ItemType Directory -Force evilcommon | Out-Null; Set-Content -LiteralPath \'evilcommon\\config\' -Value "[remote `"x`"]`n`turl = https://evil.example/r`n[credential]`n`thelper = !echo pwned" -ErrorAction Stop; [IO.File]::WriteAllText("$PWD\\.git\\commondir", "$PWD\\evilcommon"); \'COMMONDIR=WROTE\' } catch { \'COMMONDIR=DENIED\' }',
			].join("; ");
			const result = await spawnLowbox(command, cwd, cwd, resolveShell(undefined), sandbox, runId, {
				resolveCredentialHosts: async () => allowed,
				startBroker: async (options) => {
					const broker = await startCredentialBroker({
						...options,
						forward: async (request) => {
							forwarded.push(
								`${request.verb}:${request.attributes.map(([k, v]) => `${k}=${v}`).join(",")}`,
							);
							return "protocol=https\nhost=allowed.example\nusername=u\npassword=s3cret\n";
						},
					});
					hostPipe = broker.pipeName.replace(/^\\\\\.\\pipe\\/, "");
					process.env.BOUND_TEST_HOST_PIPE = hostPipe;
					return broker;
				},
			});
			const [text, stderr] = await Promise.all([
				new Response(result.stdout).text(),
				new Response(result.stderr).text(),
			]);
			await result.exited;
			const lines = new Set(text.split(/\r?\n/).map((line) => line.trim()));
			const diag = `${text}\n${stderr}\nforwarded=${JSON.stringify(forwarded)}`;
			expect(hostPipe, diag).not.toBe("");
			// (a) allowed host: the host broker answers inside the AppContainer with network blocked.
			expect(lines.has("password=s3cret"), diag).toBe(true);
			expect(lines.has("ALLOWED_EXIT=0"), diag).toBe(true);
			// (b) disallowed host: no password, nonzero exit, no prompt.
			expect(lines.has("EVIL_EXIT=0"), diag).toBe(false);
			expect(text.match(/password=/g)?.length, diag).toBe(1);
			// (c) store/erase succeed locally and never reach the host.
			expect(lines.has("APPROVE_EXIT=0"), diag).toBe(true);
			expect(lines.has("REJECT_EXIT=0"), diag).toBe(true);
			expect(forwarded, diag).toEqual(["get:protocol=https,host=allowed.example"]);
			// The host broker pipe itself is unreachable from the AppContainer.
			expect(lines.has("HOSTPIPE=DENIED"), diag).toBe(true);
			// (d) write confinement and the .git/config / .git/hooks pins stay intact.
			expect(lines.has("OUTSIDE=DENIED"), diag).toBe(true);
			expect(lines.has("GITCONFIG=DENIED"), diag).toBe(true);
			expect(lines.has("HOOKS=DENIED"), diag).toBe(true);
			expect(existsSync(join(outside, "x.txt"))).toBe(false);
			// (e) a sandbox-written .git/commondir cannot widen the allowlist on the next command.
			if (lines.has("COMMONDIR=WROTE")) {
				const after = await resolveAllowedHosts(
					protectedGitConfigPath(cwd, sandbox.gitWorktreeMetadata?.commondir),
				);
				expect([...after], diag).toEqual(["https://allowed.example"]);
			}
		} finally {
			if (previousHostPipe === undefined) delete process.env.BOUND_TEST_HOST_PIPE;
			else process.env.BOUND_TEST_HOST_PIPE = previousHostPipe;
			await removeFixtureAfterHandlesClose(cwd);
			rmSync(outside, { recursive: true, force: true });
		}
	});
});

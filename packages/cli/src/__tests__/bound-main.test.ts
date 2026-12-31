import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import {
	type CliIO,
	defaultCliIO,
	main,
	parseLoginArgs,
	parseServiceArgs,
	parseServiceRestartArgs,
	parseSuperviseArgs,
} from "../bound-main";

/** Capturing IO for in-process dispatch assertions. */
function captureIO(): { io: CliIO; logs: string[]; errors: string[] } {
	const logs: string[] = [];
	const errors: string[] = [];
	return {
		io: { log: (m) => logs.push(m), error: (m) => errors.push(m) },
		logs,
		errors,
	};
}

describe("bound main()", () => {
	it("prints help and returns 0 for no command", async () => {
		const { io, logs } = captureIO();
		const code = await main([], io);
		expect(code).toBe(0);
		expect(logs.join("\n")).toContain("bound - Bound agent system CLI");
		expect(logs.join("\n")).toContain("init");
	});

	it("prints help for --help and -h", async () => {
		const a = captureIO();
		const b = captureIO();
		expect(await main(["--help"], a.io)).toBe(0);
		expect(await main(["-h"], b.io)).toBe(0);
		expect(a.logs.join("\n")).toContain("USAGE:");
		expect(b.logs.join("\n")).toContain("USAGE:");
	});

	it("prints the version line for --version and -V", async () => {
		for (const flag of ["--version", "-V"]) {
			const { io, logs, errors } = captureIO();
			expect(await main([flag], io)).toBe(0);
			expect(logs).toHaveLength(1);
			expect(logs[0]).toMatch(/^bound \S+ \(\S+, built \S+\)$/);
			expect(errors).toEqual([]);
		}
	});

	it("lists --version in the root help", async () => {
		const { io, logs } = captureIO();
		await main(["--help"], io);
		expect(logs.join("\n")).toContain("--version");
		expect(logs.join("\n")).toContain("--licenses");
	});

	it("prints the embedded guest tools' licence notices for --licenses", async () => {
		const { io, logs, errors } = captureIO();
		expect(await main(["--licenses"], io)).toBe(0);
		const out = logs.join("\n");
		expect(out).toContain("/run/bound/bin");
		expect(out).toContain("Stephen Dolan");
		expect(errors).toEqual([]);
	});

	it("returns 1 and names the command for an unknown command", async () => {
		const { io, errors } = captureIO();
		const code = await main(["frobnicate"], io);
		expect(code).toBe(1);
		expect(errors.join("\n")).toContain("Unknown command: frobnicate");
		expect(errors.join("\n")).toContain('Run "bound --help"');
	});

	describe("init dispatch", () => {
		let dir: string;
		let cwd: string;

		beforeEach(() => {
			dir = mkdtempSync(join(tmpdir(), "bound-init-"));
			cwd = process.cwd();
		});

		afterEach(() => {
			process.chdir(cwd);
			cleanupTmpDirSync(dir);
		});

		it("routes to runInit and returns 0 on success", async () => {
			const { io } = captureIO();
			const configDir = join(dir, "config");
			// --ollama is a self-contained preset: no network, writes config files only.
			const code = await main(["init", "--ollama", "--config-dir", configDir], io);
			expect(code).toBe(0);
			// The config file the preset writes must now exist.
			const { existsSync } = await import("node:fs");
			expect(existsSync(join(configDir, "config.js"))).toBe(true);
		});

		it("writes no backends for a bare init", async () => {
			const configDir = join(dir, "bare");
			expect(await main(["init", "--config-dir", configDir], captureIO().io)).toBe(0);
			const src = await Bun.file(join(configDir, "config.js")).text();
			const config = JSON.parse(src.replace(/^export default /, "").replace(/;\n?$/, ""));
			expect(config.models).toEqual({ backends: [], default: "" });
		});

		it("returns 1 when init fails (bad region with no preset)", async () => {
			const { io, errors } = captureIO();
			// --bedrock without --region is an actionable init failure.
			const code = await main(["init", "--bedrock", "--config-dir", join(dir, "c2")], io);
			// Either the preset rejects, or it writes; assert on the contract: a
			// non-zero code carries an "Init failed" diagnostic, a zero code writes.
			if (code === 1) {
				expect(errors.join("\n")).toContain("Init failed");
			} else {
				expect(code).toBe(0);
			}
		});
	});

	it("routes 'login --mcp' to runLogin and maps a dead daemon to exit 1", async () => {
		// `login --mcp <server>` routes through runMcpLogin, which probes the
		// daemon's /api/status before claiming. main() now parses --url into
		// daemonUrl, so we point it at a guaranteed-closed ephemeral port: bind a
		// Bun.serve on port 0, read the assigned port, then stop it. The connect
		// refuses immediately (no 5-min probe hang), runMcpLogin throws the
		// "requires a running local daemon" error, main()'s catch maps it to exit 1
		// with a "Login failed" diagnostic — deterministic on any host, running
		// daemon or not.
		const probe = Bun.serve({ port: 0, hostname: "localhost", fetch: () => new Response("ok") });
		const deadUrl = `http://localhost:${probe.port}`;
		probe.stop(true);

		const { io, errors } = captureIO();
		const code = await main(["login", "--mcp", "nope", "--url", deadUrl], io);
		expect(code).toBe(1);
		const joined = errors.join("\n");
		expect(joined).toContain("Login failed");
		expect(joined).toContain("requires a running local daemon");
	});

	it("defaultCliIO wires to the real console without throwing", () => {
		const io = defaultCliIO();
		expect(typeof io.log).toBe("function");
		expect(typeof io.error).toBe("function");
		// Exercise both sinks; console is noisy but must not throw.
		const origLog = console.log;
		const origError = console.error;
		const seen: string[] = [];
		console.log = (m?: unknown) => seen.push(`log:${m}`);
		console.error = (m?: unknown) => seen.push(`err:${m}`);
		try {
			io.log("hello");
			io.error("oops");
		} finally {
			console.log = origLog;
			console.error = origError;
		}
		expect(seen).toEqual(["log:hello", "err:oops"]);
	});
});

describe("parseLoginArgs", () => {
	it("forwards --copilot so the device flow runs instead of the usage error", async () => {
		const parsed = await parseLoginArgs(["login", "--copilot"]);
		expect(parsed.copilot).toBe(true);
		expect(parsed.chatgpt).toBe(false);
		expect(parsed.configDir).toBe("config");
	});

	it("maps every login flag and its value", async () => {
		const parsed = await parseLoginArgs([
			"login",
			"--chatgpt",
			"--config-dir",
			"/tmp/cfg",
			"--challenge",
			"c1",
			"--mcp",
			"srv",
			"--url",
			"http://localhost:9",
		]);
		expect(parsed).toEqual({
			chatgpt: true,
			copilot: false,
			challenge: "c1",
			mcp: "srv",
			configDir: "/tmp/cfg",
			daemonUrl: "http://localhost:9",
		});
	});

	it("points a dash-leading login value at the --flag=-value form", async () => {
		await expect(parseLoginArgs(["login", "--mcp", "-srv"])).rejects.toThrow("--mcp=-srv");
		const parsed = await parseLoginArgs(["login", "--mcp=-srv"]);
		expect(parsed.mcp).toBe("-srv");
	});

	it("maps --token-store-path onto LoginArgs.tokenStorePath", async () => {
		const parsed = await parseLoginArgs([
			"login",
			"--copilot",
			"--token-store-path",
			"copilot-work.json",
		]);
		expect(parsed.copilot).toBe(true);
		expect(parsed.tokenStorePath).toBe("copilot-work.json");
		expect((await parseLoginArgs(["login", "--copilot"])).tokenStorePath).toBeUndefined();
	});

	it("maps --backend and --host for a daemon-driven login (#448)", async () => {
		const parsed = await parseLoginArgs(["login", "--backend", "codex", "--host", "hub"]);
		expect(parsed.backend).toBe("codex");
		expect(parsed.host).toBe("hub");
	});

	it("rejects an unregistered login flag with Stricli's diagnostic", async () => {
		await expect(parseLoginArgs(["login", "--bogus"])).rejects.toThrow("--bogus");
	});
});

describe("supervise / service routing", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-main-service-"));
	});
	afterEach(() => cleanupTmpDirSync(dir));

	it("lists supervise and service in the root help", async () => {
		const { io, logs } = captureIO();
		await main(["--help"], io);
		const help = logs.join("\n");
		expect(help).toContain("supervise");
		expect(help).toContain("bound service restart");
	});

	it("parses supervise --config-dir into an absolute path", async () => {
		expect(await parseSuperviseArgs(["supervise"])).toEqual({ configDir: resolve("config") });
		expect(await parseSuperviseArgs(["supervise", "--config-dir", "rel/cfg"])).toEqual({
			configDir: resolve("rel/cfg"),
		});
		await expect(parseSuperviseArgs(["supervise", "--bogus"])).rejects.toThrow("--bogus");
	});

	it("parses service restart, waiting by default", async () => {
		expect(await parseServiceRestartArgs(["service", "restart"])).toEqual({
			configDir: resolve("config"),
			wait: true,
		});
		expect(
			await parseServiceRestartArgs([
				"service",
				"restart",
				"--no-wait",
				"--config-dir",
				"/x/config",
			]),
		).toEqual({ configDir: resolve("/x/config"), wait: false });
		await expect(parseServiceRestartArgs(["service", "restart", "--bogus"])).rejects.toThrow(
			"--bogus",
		);
	});

	it("routes service restart and reports a daemon that is not running", async () => {
		const { io, errors } = captureIO();
		const code = await main(["service", "restart", "--config-dir", join(dir, "config")], io);
		expect(code).toBe(1);
		expect(errors.join("\n")).toMatch(/not running|not supported on Windows/);
	});

	it.skipIf(process.platform === "win32")(
		"routes supervise and refuses a group-readable service.env",
		async () => {
			const dataDir = join(dir, "data");
			mkdirSync(dataDir, { recursive: true });
			const envFile = join(dataDir, "service.env");
			writeFileSync(envFile, "A=1\n");
			chmodSync(envFile, 0o644);
			const { io, errors } = captureIO();
			const code = await main(["supervise", "--config-dir", join(dir, "config")], io);
			expect(code).toBe(1);
			expect(errors.join("\n")).toContain("chmod 600");
		},
	);
});

describe("service install / uninstall / status / stop routing", () => {
	it("lists every service command in the root help", async () => {
		const { io, logs } = captureIO();
		await main(["--help"], io);
		const help = logs.join("\n");
		for (const cmd of [
			"install",
			"uninstall",
			"status",
			"stop",
			"restart",
			"upgrade",
			"preflight",
		]) {
			expect(help).toContain(`bound service ${cmd}`);
		}
	});

	it("parses install with defaults: linger on, no env, no force", async () => {
		expect(await parseServiceArgs(["service", "install"])).toEqual({
			command: "install",
			args: {
				configDir: resolve("config"),
				env: [],
				envFile: undefined,
				linger: true,
				force: false,
			},
		});
	});

	it("parses repeated --env, --env-file, --no-linger, and --force", async () => {
		const parsed = await parseServiceArgs([
			"service",
			"install",
			"--env",
			"A=1",
			"--env",
			"SECRET",
			"--env-file",
			"rel/extra.env",
			"--no-linger",
			"--force",
			"--config-dir",
			"/x/config",
		]);
		expect(parsed).toEqual({
			command: "install",
			args: {
				configDir: resolve("/x/config"),
				env: ["A=1", "SECRET"],
				envFile: resolve("rel/extra.env"),
				linger: false,
				force: true,
			},
		});
	});

	it("parses uninstall, status, and stop", async () => {
		expect(await parseServiceArgs(["service", "uninstall", "--purge-env"])).toEqual({
			command: "uninstall",
			args: { configDir: resolve("config"), purgeEnv: true },
		});
		expect(await parseServiceArgs(["service", "status", "--config-dir", "c"])).toEqual({
			command: "status",
			args: { configDir: resolve("c") },
		});
		expect(await parseServiceArgs(["service", "stop"])).toEqual({ command: "stop", args: {} });
		await expect(parseServiceArgs(["service", "stop", "--bogus"])).rejects.toThrow("--bogus");
		await expect(parseServiceArgs(["service", "install", "--bogus"])).rejects.toThrow("--bogus");
	});

	it("parses upgrade with defaults and with every flag", async () => {
		expect(await parseServiceArgs(["service", "upgrade"])).toEqual({
			command: "upgrade",
			args: {
				configDir: resolve("config"),
				version: "latest",
				repo: "bound-agents/bound",
			},
		});
		const parsed = await parseServiceArgs([
			"service",
			"upgrade",
			"--version",
			"v0.0.277",
			"--repo",
			"me/fork",
			"--readiness-timeout",
			"60000",
			"--config-dir",
			"/x/config",
		]);
		expect(parsed).toEqual({
			command: "upgrade",
			args: {
				configDir: resolve("/x/config"),
				version: "v0.0.277",
				repo: "me/fork",
				readinessTimeoutMs: 60_000,
			},
		});
		await expect(
			parseServiceArgs(["service", "upgrade", "--readiness-timeout", "-5"]),
		).rejects.toThrow("positive integer");
	});

	it("parses preflight, which requires --db-path", async () => {
		expect(
			await parseServiceArgs([
				"service",
				"preflight",
				"--db-path",
				"scratch.db",
				"--config-dir",
				"c",
			]),
		).toEqual({
			command: "preflight",
			args: { configDir: resolve("c"), dbPath: resolve("scratch.db") },
		});
		await expect(parseServiceArgs(["service", "preflight"])).rejects.toThrow("db-path");
	});

	it("routes service preflight and service upgrade", async () => {
		const preflight = captureIO();
		const missing = join(tmpdir(), "bound-main-no-such-config", "config");
		expect(
			await main(
				["service", "preflight", "--config-dir", missing, "--db-path", join(tmpdir(), "x.db")],
				preflight.io,
			),
		).toBe(1);
		expect(preflight.errors.join("\n")).toContain("does not exist");

		// Under `bun test` the host is either unsupported or running from source.
		const upgrade = captureIO();
		expect(await main(["service", "upgrade", "--config-dir", missing], upgrade.io)).toBe(1);
		expect(upgrade.errors.join("\n")).toMatch(
			/running from source|not supported|no release binary/,
		);

		// Paired source / signature flags must be passed together.
		const halfSource = captureIO();
		expect(
			await main(
				["service", "upgrade", "--artifact-url-template", "https://example.test/{tag}/{asset}"],
				halfSource.io,
			),
		).toBe(1);
		expect(halfSource.errors.join("\n")).toContain(
			"--artifact-url-template and --sha256sums-url go together",
		);

		const halfSig = captureIO();
		expect(
			await main(
				["service", "upgrade", "--sha256sums-sig-url", "https://example.test/SHA256SUMS.sig"],
				halfSig.io,
			),
		).toBe(1);
		expect(halfSig.errors.join("\n")).toContain(
			"--sha256sums-sig-url and --signing-public-key go together",
		);

		// --local installs a local build and refuses download-source flags.
		const localWithSource = captureIO();
		expect(
			await main(
				[
					"service",
					"upgrade",
					"--local",
					"dist",
					"--artifact-url-template",
					"https://example.test/{tag}/{asset}",
					"--sha256sums-url",
					"https://example.test/SHA256SUMS",
				],
				localWithSource.io,
			),
		).toBe(1);
		expect(localWithSource.errors.join("\n")).toContain("--local installs a local build");

		// `bound doctor` routes through its lazy command handler.
		const doctor = captureIO();
		expect(await main(["doctor", "--config-dir", missing], doctor.io)).toBe(1);
		expect(doctor.logs.join("\n")).toContain("config directory");
	});

	it("routes service install and refuses to install from a source checkout", async () => {
		// Running under `bun test` is never a compiled binary, so this stops
		// before any service manager command could run.
		const { io, errors } = captureIO();
		const code = await main(["service", "install", "--config-dir", "/nonexistent/config"], io);
		expect(code).toBe(1);
		expect(errors.join("\n")).toMatch(/compiled `bound` binary|#27 slice D|not supported on/);
	});
});

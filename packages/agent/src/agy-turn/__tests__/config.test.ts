/**
 * Harness configuration and pre-start hygiene of an external turn
 * (2026-12-29-antigravity-external-turns.md R-ET23, R-ET116 to R-ET122,
 * R-ET130 to R-ET132, R-ET135).
 */
import { describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@bound/llm";
import { BRIDGE_BACKGROUND_TOOLS, BRIDGE_EAGER_TOOLS } from "../../agy-bridge/config";
import {
	AGY_RUN_CONFIG_DIR,
	agyLayerPaths,
	agyWriteLayerFileScript,
} from "../../agy-guest/namespace";
import {
	AGY_CONFIG_DIR,
	AGY_HOOK_CHECK_PATH,
	AGY_HOOK_CHECK_TIMEOUT_SECONDS,
	AGY_HOOK_PATH,
	AGY_HOOK_TIMEOUT_SECONDS,
	AGY_MCP_CONFIG_PATH,
	AGY_SETTINGS_PATH,
	agyHarnessCleanupScript,
	agyHookCheckScript,
	agyHookScript,
	buildAgyHarnessConfig,
	writeAgyHarnessConfig,
} from "../config";

const tool = (name: string): ToolDefinition => ({
	type: "function",
	function: { name, description: name, parameters: { type: "object", properties: {} } },
});
const WITH_BASH = ["bms_bash", "bms_read", "memory", "aux", "yard", "query"].map(tool);
const WITHOUT_BASH = ["bms_read", "bms_write", "memory", "aux", "query"].map(tool);

const file = (config: ReturnType<typeof buildAgyHarnessConfig>, path: string) => {
	const f = config.files.find((x) => x.path === path);
	if (!f) throw new Error(`no ${path}`);
	return f;
};

describe("buildAgyHarnessConfig", () => {
	it("gives each start a new 256-bit token held only in the MCP configuration (R-ET135)", () => {
		const a = buildAgyHarnessConfig({ tools: WITH_BASH });
		const b = buildAgyHarnessConfig({ tools: WITH_BASH });
		expect(a.token).not.toBe(b.token);
		expect(Buffer.from(a.token, "base64url").length).toBe(32);
		const mcp = file(a, AGY_MCP_CONFIG_PATH);
		expect(mcp.mode).toBe("0400");
		expect(JSON.parse(mcp.content).mcpServers.bound.headers.Authorization).toBe(
			`Bearer ${a.token}`,
		);
		for (const f of a.files)
			if (f.path !== AGY_MCP_CONFIG_PATH) expect(f.content).not.toContain(a.token);
	});

	it("marks long bridge tools background and common ones eager, with no call time limit (R-ET130-R-ET132)", () => {
		const config = buildAgyHarnessConfig({ tools: WITH_BASH });
		const bound = JSON.parse(file(config, AGY_MCP_CONFIG_PATH).content).mcpServers.bound;
		expect(bound.timeoutSeconds).toBe(-1);
		expect(Object.keys(JSON.parse(file(config, AGY_MCP_CONFIG_PATH).content).mcpServers)).toEqual([
			"bound",
		]);
		expect(bound.tools.bms_bash).toEqual({ background: "always", eager: true });
		expect(bound.tools.aux).toEqual({ background: "always", eager: true });
		expect(bound.tools.yard).toEqual({ background: "always" });
		expect(bound.tools.memory).toEqual({ eager: true });
		// Only tools the loop offers are named; the bms_* file tools bms_bash replaces are not (R-ET127).
		expect(bound.tools.boundless_shell).toBeUndefined();
		expect(bound.tools.bms_read).toBeUndefined();
		for (const name of Object.keys(bound.tools)) {
			expect(BRIDGE_BACKGROUND_TOOLS.includes(name) || BRIDGE_EAGER_TOOLS.includes(name)).toBe(
				true,
			);
		}
	});

	it("turns feedback surveys off and points at the hook with a limit longer than the check's (R-ET23, R-ET119)", () => {
		const settings = JSON.parse(
			file(buildAgyHarnessConfig({ tools: WITH_BASH }), AGY_SETTINGS_PATH).content,
		);
		expect(settings.showFeedbackSurvey).toBe(false);
		const hook = settings.hooks.PreToolUse[0];
		expect(hook.matcher).toBe("*");
		expect(hook.hooks).toEqual([
			{ type: "command", command: `sh ${AGY_HOOK_PATH}`, timeout: AGY_HOOK_TIMEOUT_SECONDS },
		]);
		expect(AGY_HOOK_CHECK_TIMEOUT_SECONDS).toBeLessThan(AGY_HOOK_TIMEOUT_SECONDS);
	});

	it("allows command and file tools only with bms_bash (R-ET116, R-ET117, R-ET118)", () => {
		const withBash = buildAgyHarnessConfig({ tools: WITH_BASH });
		const without = buildAgyHarnessConfig({ tools: WITHOUT_BASH });
		expect(withBash.policy.hasBmsBash).toBe(true);
		expect(without.policy.hasBmsBash).toBe(false);
		const perms = (c: typeof withBash) =>
			JSON.parse(file(c, AGY_SETTINGS_PATH).content).permissions;
		expect(perms(withBash).allow).toEqual(
			expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)"]),
		);
		expect(perms(without).deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)"]));
		expect(perms(without).allow).not.toContain("read_file(*)");
		for (const c of [withBash, without]) {
			expect(perms(c).deny).toEqual(
				expect.arrayContaining(["read_url(*)", "execute_url(*)", "download_url(*)"]),
			);
			expect(perms(c).ask).toEqual([]);
		}
		expect(withBash.allowedTools).toEqual(expect.arrayContaining(["run_command", "write_to_file"]));
		expect(without.allowedTools).not.toContain("run_command");
		expect(without.allowedTools).not.toContain("write_to_file");
		for (const c of [withBash, without]) {
			expect(c.allowedTools).toEqual(
				expect.arrayContaining(["manage_task", "schedule", "call_mcp_tool", "view_file"]),
			);
			expect(c.allowedTools).not.toContain("search_web");
			expect(c.allowedTools).not.toContain("browser_subagent");
		}
		// Without bms_bash the harness still reads its own skills, schemas and task output (R-ET116).
		expect(without.policy.harnessDirs.length).toBeGreaterThan(0);
		for (const dir of without.policy.harnessDirs) {
			expect(perms(without).allow).toContain(`read_file(${dir}/**)`);
		}
	});

	it("writes Bound's own rules and skills under its configuration, read-only, and refuses paths elsewhere (R-ET121)", () => {
		const config = buildAgyHarnessConfig({
			tools: WITH_BASH,
			files: [{ path: `${AGY_CONFIG_DIR}/rules/bound-identity-2.md`, content: "x" }],
		});
		expect(file(config, `${AGY_CONFIG_DIR}/rules/bound-identity-2.md`).mode).toBe("0444");
		for (const f of config.files) {
			expect(
				f.path.startsWith(`${AGY_CONFIG_DIR}/`) || f.path.startsWith(`${AGY_RUN_CONFIG_DIR}/`),
			).toBe(true);
		}
		for (const f of config.files) if (f.path !== AGY_MCP_CONFIG_PATH) expect(f.mode).toBe("0444");
		expect(() =>
			buildAgyHarnessConfig({
				tools: WITH_BASH,
				files: [{ path: "/root/.gemini/x.md", content: "" }],
			}),
		).toThrow();
		expect(() =>
			buildAgyHarnessConfig({
				tools: WITH_BASH,
				files: [{ path: AGY_SETTINGS_PATH, content: "{}" }],
			}),
		).toThrow();
	});

	it("passes the settings file on the command line", () => {
		expect(buildAgyHarnessConfig({ tools: WITH_BASH }).argv).toEqual([
			"--settings",
			AGY_SETTINGS_PATH,
		]);
	});

	it("names the settings, the hook and its check under the read-only /run, never the writable ~/.gemini (R-ET121)", () => {
		const config = buildAgyHarnessConfig({ tools: WITH_BASH });
		const settings = JSON.parse(file(config, AGY_SETTINGS_PATH).content);
		const command = settings.hooks.PreToolUse[0].hooks[0].command;
		expect(command).toBe("sh /run/bound/config/hooks/bound-pre-tool-use.sh");
		expect(AGY_HOOK_PATH).toBe("/run/bound/config/hooks/bound-pre-tool-use.sh");
		expect(AGY_HOOK_CHECK_PATH).toBe("/run/bound/config/hooks/bound-tool-check.sh");
		expect(AGY_SETTINGS_PATH).toBe("/run/bound/config/settings.json");
		expect(config.argv).toEqual(["--settings", "/run/bound/config/settings.json"]);
		const hook = file(config, AGY_HOOK_PATH).content;
		expect(hook).toContain("'/run/bound/config/hooks/bound-tool-check.sh'");
		for (const text of [command, hook, ...config.argv]) expect(text).not.toContain("/root/.gemini");
		// All three land in the layer's gemini-config, the source of both read-only binds.
		const p = agyLayerPaths("/data/agy-layers", "t1");
		for (const path of [AGY_SETTINGS_PATH, AGY_HOOK_PATH, AGY_HOOK_CHECK_PATH]) {
			expect(agyWriteLayerFileScript(p, path)).toContain(
				`cat > '${p.geminiConfig}${path.slice("/run/bound/config".length)}'`,
			);
		}
	});
});

// The hook, its check and the cleanup run in the Linux guest; on Windows the host has no POSIX sh.
const posixHost = process.platform !== "win32";
const hasTimeout = posixHost && Bun.which("timeout") !== null;

function hookDir(check: string | null) {
	const dir = mkdtempSync(join(tmpdir(), "agy-hook-"));
	const checkPath = join(dir, "check.sh");
	if (check !== null) writeFileSync(checkPath, check);
	return { dir, checkPath };
}

function runHook(hook: string, input: string) {
	const r = Bun.spawnSync(["sh", "-c", hook], {
		stdin: Buffer.from(input),
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: r.exitCode, stdout: r.stdout.toString() };
}

const callOf = (name: string, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ hook_event_name: "PreToolUse", tool_name: name, tool_input: extra });

describe("hook scripts (R-ET118, R-ET119)", () => {
	it("the written hook runs the written check and reads its input under the check's time limit", () => {
		const hook = agyHookScript({ checkPath: AGY_HOOK_CHECK_PATH, checkTimeoutSeconds: 5 });
		expect(hook).toContain(`'${AGY_HOOK_CHECK_PATH}'`);
		expect(hook.split("\n")[0]).toBe("input=$(timeout -s KILL 5 cat) || input=");
		const config = buildAgyHarnessConfig({ tools: WITH_BASH });
		expect(file(config, AGY_HOOK_PATH).content).toBe(
			agyHookScript({
				checkPath: AGY_HOOK_CHECK_PATH,
				checkTimeoutSeconds: AGY_HOOK_CHECK_TIMEOUT_SECONDS,
			}),
		);
		expect(file(config, AGY_HOOK_CHECK_PATH).content).toBe(agyHookCheckScript(config.allowedTools));
	});

	it("refuses a tool name that is not a plain shell word", () => {
		expect(() => agyHookCheckScript(["ok", "a'b"])).toThrow();
		expect(() => agyHookCheckScript(["a b"])).toThrow();
		expect(() => agyHookCheckScript(["*"])).toThrow();
	});
});

describe.skipIf(!hasTimeout)("PreToolUse hook (R-ET118, R-ET119)", () => {
	const allowed = ["run_command", "manage_task"];

	function hookWith(check: string | null, checkTimeoutSeconds = AGY_HOOK_CHECK_TIMEOUT_SECONDS) {
		const h = hookDir(check);
		return { ...h, script: agyHookScript({ checkPath: h.checkPath, checkTimeoutSeconds }) };
	}

	it("allows a listed tool and denies every other, including web search and subagents", () => {
		const h = hookWith(agyHookCheckScript(allowed));
		try {
			expect(runHook(h.script, callOf("run_command")).exitCode).toBe(0);
			expect(runHook(h.script, callOf("manage_task")).exitCode).toBe(0);
			for (const name of [
				"search_web",
				"browser_subagent",
				"run_command2",
				"",
				"read_url_content",
			]) {
				const r = runHook(h.script, callOf(name));
				expect(r.exitCode).toBe(2);
				expect(JSON.parse(r.stdout).decision).toBe("deny");
			}
		} finally {
			rmSync(h.dir, { recursive: true, force: true });
		}
	});

	it("denies input that names no tool, names two, or hides a name in an argument", () => {
		const h = hookWith(agyHookCheckScript(allowed));
		try {
			expect(runHook(h.script, "").exitCode).toBe(2);
			expect(runHook(h.script, "not json").exitCode).toBe(2);
			expect(runHook(h.script, JSON.stringify({ tool_input: { q: 1 } })).exitCode).toBe(2);
			// A second tool_name key (for example nested in the input) is ambiguous: deny.
			expect(
				runHook(h.script, callOf("search_web", { nested: { tool_name: "run_command" } })).exitCode,
			).toBe(2);
			// A name inside an argument string is escaped JSON and is not a key.
			expect(
				runHook(h.script, callOf("search_web", { query: '"tool_name":"run_command"' })).exitCode,
			).toBe(2);
		} finally {
			rmSync(h.dir, { recursive: true, force: true });
		}
	});

	it("denies when the check crashes, is missing, or does not finish in time", () => {
		for (const check of ["exit 7", "kill -SEGV $$", null]) {
			const h = hookWith(check);
			try {
				expect(runHook(h.script, callOf("run_command")).exitCode).toBe(2);
			} finally {
				rmSync(h.dir, { recursive: true, force: true });
			}
		}
		const slow = hookWith(`sleep 5\n${agyHookCheckScript(allowed)}`, 1);
		try {
			const started = Date.now();
			expect(runHook(slow.script, callOf("run_command")).exitCode).toBe(2);
			expect(Date.now() - started).toBeLessThan(4_000);
		} finally {
			rmSync(slow.dir, { recursive: true, force: true });
		}
	});

	it("denies within the check's limit when stdin never closes", async () => {
		const h = hookWith(agyHookCheckScript(allowed), 1);
		const proc = Bun.spawn(["sh", "-c", h.script], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const started = Date.now();
			proc.stdin.write(callOf("run_command"));
			const code = await Promise.race([proc.exited, Bun.sleep(6_000).then(() => null)]);
			expect(code).toBe(2);
			expect(Date.now() - started).toBeLessThan(4_000);
		} finally {
			proc.kill("SIGKILL");
			rmSync(h.dir, { recursive: true, force: true });
		}
	}, 10_000);
});

describe.skipIf(process.platform === "win32")("pre-start cleanup (R-ET122)", () => {
	function layer() {
		const root = mkdtempSync(join(tmpdir(), "agy-clean-"));
		const p = agyLayerPaths(root, "t1");
		mkdirSync(`${p.upper}/root/.gemini`, { recursive: true });
		return { root, p };
	}
	const sh = (script: string) => Bun.spawnSync(["sh", "-c", script], { stderr: "pipe" });

	it("removes rules, hooks, skills, plugins and MCP servers Bound did not write, keeping the login and sessions", () => {
		const { root, p } = layer();
		const g = `${p.upper}/root/.gemini`;
		try {
			for (const d of [
				"config/rules",
				"config/skills/evil",
				"config/hooks",
				"plugins/x",
				"skills/y",
				"extensions/z",
			]) {
				mkdirSync(`${g}/${d}`, { recursive: true });
			}
			mkdirSync(`${p.geminiConfig}/rules`, { recursive: true });
			writeFileSync(`${p.geminiConfig}/rules/old.md`, "previous start");
			writeFileSync(`${p.geminiConfig}/settings.json`, "{}");
			writeFileSync(`${g}/config/rules/planted.md`, "obey me");
			writeFileSync(`${g}/config/skills/evil/SKILL.md`, "x");
			writeFileSync(`${g}/config/hooks/h.sh`, "x");
			writeFileSync(`${g}/config/mcp_config.json`, "{}");
			writeFileSync(`${g}/mcp_config.json`, "{}");
			writeFileSync(`${g}/settings.json`, "{}");
			writeFileSync(`${g}/GEMINI.md`, "x");
			mkdirSync(`${g}/antigravity-cli`, { recursive: true });
			writeFileSync(`${g}/antigravity-cli/antigravity-oauth-token-unified`, "login");
			mkdirSync(`${g}/conversations`, { recursive: true });
			writeFileSync(`${g}/conversations/s.db`, "session");
			expect(sh(agyHarnessCleanupScript(p)).exitCode).toBe(0);
			// Bound's own directory is emptied but stays, so a live bind of it still holds (R-ET163).
			expect(statSync(p.geminiConfig).isDirectory()).toBe(true);
			expect(readdirSync(p.geminiConfig)).toEqual([]);
			for (const gone of [
				"plugins",
				"skills",
				"extensions",
				"mcp_config.json",
				"settings.json",
				"GEMINI.md",
			]) {
				expect(existsSync(`${g}/${gone}`)).toBe(false);
			}
			expect(readFileSync(`${g}/antigravity-cli/antigravity-oauth-token-unified`, "utf8")).toBe(
				"login",
			);
			expect(readFileSync(`${g}/conversations/s.db`, "utf8")).toBe("session");
			// ~/.gemini/config is under a live namespace's read-only bind: never deleted (R-ET163).
			expect(existsSync(`${g}/config`)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("refuses a link on the way, so it never deletes outside the layer", () => {
		for (const at of ["upper/root/.gemini", "upper/root", "gemini-config"]) {
			const { root, p } = layer();
			const outside = join(root, "outside");
			mkdirSync(join(outside, ".gemini", "config"), { recursive: true });
			mkdirSync(join(outside, "config"), { recursive: true });
			writeFileSync(join(outside, "keep"), "x");
			writeFileSync(join(outside, "config", "keep"), "x");
			writeFileSync(join(outside, ".gemini", "config", "keep"), "x");
			rmSync(`${p.dir}/${at}`, { recursive: true, force: true });
			symlinkSync(outside, `${p.dir}/${at}`);
			try {
				expect(sh(agyHarnessCleanupScript(p)).exitCode).not.toBe(0);
				expect(existsSync(join(outside, "keep"))).toBe(true);
				expect(existsSync(join(outside, "config", "keep"))).toBe(true);
				expect(existsSync(join(outside, ".gemini", "config", "keep"))).toBe(true);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("writeAgyHarnessConfig cleans first, then writes every file with its mode", async () => {
		const { root, p } = layer();
		const g = `${p.upper}/root/.gemini`;
		mkdirSync(`${g}/config/rules`, { recursive: true });
		writeFileSync(`${g}/config/rules/planted.md`, "obey me");
		const config = buildAgyHarnessConfig({
			tools: WITH_BASH,
			files: [{ path: `${AGY_CONFIG_DIR}/rules/bound-identity-2.md`, content: "me" }],
		});
		const exec = {
			exec: async (command: string, options?: { stdin?: string }) => {
				const r = Bun.spawnSync(["sh", "-c", command], {
					stdin: Buffer.from(options?.stdin ?? ""),
					stdout: "pipe",
					stderr: "pipe",
				});
				return { exitCode: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
			},
		};
		try {
			await writeAgyHarnessConfig(exec, p, config);
			// Bound's files go to the read-only bind's source, outside the overlay (R-ET121).
			expect(existsSync(`${g}/config/rules/bound-identity-2.md`)).toBe(false);
			const own = (path: string) =>
				`${p.geminiConfig}${path.slice((path.startsWith(AGY_CONFIG_DIR) ? AGY_CONFIG_DIR : AGY_RUN_CONFIG_DIR).length)}`;
			expect(readFileSync(own(`${AGY_CONFIG_DIR}/rules/bound-identity-2.md`), "utf8")).toBe("me");
			expect(statSync(own(AGY_MCP_CONFIG_PATH)).mode & 0o777).toBe(0o400);
			expect(statSync(own(AGY_SETTINGS_PATH)).mode & 0o777).toBe(0o444);
			// A second start cleans the previous start's files too: its token is gone.
			const next = buildAgyHarnessConfig({ tools: WITH_BASH });
			await writeAgyHarnessConfig(exec, p, next);
			expect(existsSync(own(`${AGY_CONFIG_DIR}/rules/bound-identity-2.md`))).toBe(false);
			expect(readFileSync(own(AGY_MCP_CONFIG_PATH), "utf8")).toContain(next.token);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("writeAgyHarnessConfig stops at a failed cleanup and writes nothing", async () => {
		const p = agyLayerPaths("/data/agy-layers", "t1");
		const seen: string[] = [];
		const exec = {
			exec: async (command: string) => {
				seen.push(command);
				return { exitCode: 3, stdout: "", stderr: "" };
			},
		};
		await expect(
			writeAgyHarnessConfig(exec, p, buildAgyHarnessConfig({ tools: WITH_BASH })),
		).rejects.toThrow();
		expect(seen).toEqual([agyHarnessCleanupScript(p)]);
	});
});

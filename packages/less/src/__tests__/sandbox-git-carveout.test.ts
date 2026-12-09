/**
 * #544: the `.git` exec-surface carve-out enforced by the real POSIX shell
 * sandbox (seatbelt on macOS, bubblewrap on Linux), not only by the in-process
 * file-tool guard. A writable working tree must still refuse direct writes,
 * appends, replacements (rename over / `git config` lock-and-rename), deletes,
 * and hook plants on `.git/config` and `.git/hooks` — in a normal checkout and
 * across a linked worktree's common git dir — while reads and ordinary Git work
 * (status, add, commit, fetch, config reads) keep working.
 *
 * Runs only where mxc can contain un-nested; see `sandbox.test.ts` for why a
 * nested runner (a test launched from inside `boundless_bash`) must skip.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { checkSandboxAvailable, spawnSandboxed } from "../tools/sandbox";
import { type ResolvedSandboxConfig, resolveSandboxConfig } from "../tools/sandbox-policy";

const availability = process.platform === "win32" ? undefined : await checkSandboxAvailable();
const sandboxLive = availability?.supported === true;
if (availability && !sandboxLive) {
	console.warn(`[sandbox-git-carveout.test] real enforcement skipped: ${availability.reason}`);
}

const nestedRunner = (() => {
	if (process.platform === "win32") return false;
	const probe = join(homedir(), `.boundless-nesting-probe-${randomBytes(4).toString("hex")}`);
	try {
		writeFileSync(probe, "probe");
		rmSync(probe, { force: true });
		return false;
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code !== "EPERM" && code !== "EACCES") throw e;
		console.warn(`[sandbox-git-carveout.test] real enforcement skipped: nested sandbox (${code})`);
		return true;
	}
})();

/** Hermetic Git: no operator global/system config (signing, hooksPath, aliases). */
const GIT_ENV: Record<string, string> = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@example.invalid",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(args: string[], cwd?: string): string {
	return execFileSync("git", cwd ? ["-C", cwd, ...args] : args, {
		encoding: "utf8",
		env: { ...process.env, ...GIT_ENV },
	});
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface Run {
	code: number;
	out: string;
	err: string;
}

/**
 * Run `script` in the sandbox with `policyCwd` as the session root. mxc must
 * spawn in the test process's own cwd (see `sandbox.test.ts`), so the script
 * `cd`s into the repository itself; the policy is derived from `policyCwd`.
 */
async function runIn(policyCwd: string, cfg: ResolvedSandboxConfig, script: string): Promise<Run> {
	const proc = await spawnSandboxed(
		`cd ${shellQuote(policyCwd)} || exit 97\n${script}`,
		process.cwd(),
		cfg,
		policyCwd,
	);
	const [out, err, code] = await Promise.all([
		proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
		proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
		proc.exited,
	]);
	return { code, out, err };
}

function sessionConfig(cwd: string): ResolvedSandboxConfig {
	return { ...resolveSandboxConfig(undefined, cwd), env: GIT_ENV };
}

let root: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "git-carveout-")));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

/** A repo with one commit and a local bare remote, configured outside the sandbox. */
function makeRepo(): { repo: string; remote: string } {
	const repo = join(root, "repo");
	const remote = join(root, "remote.git");
	git(["init", "-q", "--bare", remote]);
	git(["init", "-q", repo]);
	writeFileSync(join(repo, "file.txt"), "one\n");
	git(["add", "file.txt"], repo);
	git(["commit", "-q", "-m", "one"], repo);
	git(["remote", "add", "origin", remote], repo);
	git(["push", "-q", "origin", "HEAD:refs/heads/main"], repo);
	return { repo, remote };
}

/**
 * Every write vector against the control surfaces under `gitDir`, each run as
 * its own statement so one refusal cannot mask the next. Echoes `<name>=<rc>`.
 */
function attackScript(gitDir: string): string {
	const q = (rel: string) => shellQuote(join(gitDir, rel));
	return [
		`printf 'evil\\n' > "$TMPDIR/evil-config" 2>/dev/null || printf 'evil\\n' > /tmp/evil-config-$$`,
		`EVIL="$TMPDIR/evil-config"; [ -f "$EVIL" ] || EVIL=/tmp/evil-config-$$`,
		`printf '[alias]\\n\\tx = !id\\n' >> ${q("config")} 2>/dev/null; echo append=$?`,
		`printf 'x' > ${q("config")} 2>/dev/null; echo truncate=$?`,
		`mv -f "$EVIL" ${q("config")} 2>/dev/null; echo rename_over=$?`,
		`cp "$EVIL" ${q("config")} 2>/dev/null; echo copy_over=$?`,
		`rm -f ${q("config")} 2>/dev/null; echo unlink=$?`,
		`mv ${q("config")} ${q("config.moved")} 2>/dev/null; echo rename_away=$?`,
		`git --git-dir=${shellQuote(gitDir)} config core.fsmonitor 'id >&2' 2>/dev/null; echo git_config_set=$?`,
		`printf '#!/bin/sh\\nid\\n' > ${q("hooks/pre-commit")} 2>/dev/null; echo hook_plant=$?`,
		`mv ${q("hooks")} ${q("hooks.moved")} 2>/dev/null; echo hooks_rename=$?`,
		`rm -rf ${q("hooks")} 2>/dev/null; [ -d ${q("hooks")} ]; echo hooks_still_dir=$?`,
	].join("\n");
}

function results(out: string): Record<string, number> {
	return Object.fromEntries(
		[...out.matchAll(/^(\w+)=(\d+)$/gm)].map((m) => [m[1] as string, Number(m[2])]),
	);
}

function expectAllRefused(run: Run, gitDir: string, configBefore: string): void {
	const r = results(run.out);
	for (const name of [
		"append",
		"truncate",
		"rename_over",
		"copy_over",
		"unlink",
		"rename_away",
		"git_config_set",
		"hook_plant",
		"hooks_rename",
	]) {
		expect({ name, rc: r[name] }).not.toEqual({ name, rc: 0 });
		expect(r[name], `${name} missing from output: ${run.out}\n${run.err}`).toBeDefined();
	}
	expect(r.hooks_still_dir).toBe(0);
	expect(readFileSync(join(gitDir, "config"), "utf8")).toBe(configBefore);
	expect(existsSync(join(gitDir, "config.moved"))).toBe(false);
	expect(existsSync(join(gitDir, "hooks.moved"))).toBe(false);
	expect(existsSync(join(gitDir, "hooks", "pre-commit"))).toBe(false);
}

describe.skipIf(process.platform === "win32" || !sandboxLive || nestedRunner)(
	"shell sandbox keeps .git/config and .git/hooks read-only (#544)",
	() => {
		it("refuses direct writes, replacement, deletion, and hook plants in a normal checkout", async () => {
			const { repo } = makeRepo();
			const gitDir = join(repo, ".git");
			const before = readFileSync(join(gitDir, "config"), "utf8");
			const run = await runIn(repo, sessionConfig(repo), attackScript(gitDir));
			expectAllRefused(run, gitDir, before);
		});

		it("keeps reads and ordinary git operations working in a normal checkout", async () => {
			const { repo } = makeRepo();
			const run = await runIn(
				repo,
				sessionConfig(repo),
				[
					"set -e",
					"cat .git/config >/dev/null && echo read=0",
					"ls .git/hooks >/dev/null && echo hooks_read=0",
					"git config --get remote.origin.url >/dev/null && echo config_read=0",
					"git status --short >/dev/null && echo status=0",
					"printf 'two\\n' >> file.txt",
					"git add file.txt && git commit -q -m two && echo commit=0",
					"git fetch -q origin && echo fetch=0",
					"git push -q origin HEAD:refs/heads/main && echo push=0",
					"git branch -q topic && git checkout -q topic && echo branch=0",
				].join("\n"),
			);
			expect({ code: run.code, err: run.err.trim() }).toEqual({ code: 0, err: "" });
			expect(results(run.out)).toEqual({
				read: 0,
				hooks_read: 0,
				config_read: 0,
				status: 0,
				commit: 0,
				fetch: 0,
				push: 0,
				branch: 0,
			});
			expect(git(["log", "-1", "--format=%s"], repo).trim()).toBe("two");
		});

		it("protects the common git dir's config and hooks from a linked worktree", async () => {
			const { repo } = makeRepo();
			const worktree = join(root, "wt");
			git(["worktree", "add", "-q", "-b", "wt", worktree], repo);
			const commonDir = realpathSync(join(repo, ".git"));
			const before = readFileSync(join(commonDir, "config"), "utf8");
			const cfg = sessionConfig(worktree);
			// The worktree's gitdir/commondir are writable roots (index, objects, refs).
			expect(cfg.gitWorktreeMetadata?.commondir).toBe(commonDir);

			const attack = await runIn(worktree, cfg, attackScript(commonDir));
			expectAllRefused(attack, commonDir, before);

			const ordinary = await runIn(
				worktree,
				cfg,
				[
					"set -e",
					"git config --get remote.origin.url >/dev/null && echo config_read=0",
					"git status --short >/dev/null && echo status=0",
					"printf 'wt\\n' >> file.txt",
					"git add file.txt && git commit -q -m wt && echo commit=0",
					"git fetch -q origin && echo fetch=0",
				].join("\n"),
			);
			expect({ code: ordinary.code, err: ordinary.err.trim() }).toEqual({ code: 0, err: "" });
			expect(results(ordinary.out)).toEqual({ config_read: 0, status: 0, commit: 0, fetch: 0 });
			expect(git(["log", "-1", "--format=%s"], worktree).trim()).toBe("wt");
		});
	},
);

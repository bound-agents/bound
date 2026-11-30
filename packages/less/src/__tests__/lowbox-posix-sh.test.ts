import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compilerCandidates } from "../../../../scripts/build-lowbox-helper";

const isWindows = process.platform === "win32";
const nativeDir = join(import.meta.dir, "..", "native");

let work = "";
let tool = "";
let sh = "";
let env = "";
const extraDirs: string[] = [];

function compile(): void {
	const src = join(work, "posix-tool.cpp");
	writeFileSync(
		src,
		`#include "lowbox-posix-sh.hpp"
#include <cstdio>
#include <cwchar>
int wmain(int argc, wchar_t** argv) {
  if (argc >= 3 && wcscmp(argv[1], L"--materialize") == 0) {
    std::wstring out;
    if (!lowbox_posix::materializePosixShimDir(argv[2], out)) return 3;
    std::string s = lowbox_posix::detail::toUtf8(out);
    fputs(s.c_str(), stdout);
    return 0;
  }
  if (argc >= 3 && wcscmp(argv[1], L"--path-env") == 0) {
    std::string s = lowbox_posix::detail::toUtf8(lowbox_posix::buildLowboxChildPathEnv(argv[2]));
    fputs(s.c_str(), stdout);
    return 0;
  }
  int r = lowbox_posix::maybeDispatchPosixTool(argc, argv);
  return r >= 0 ? r : 99;
}
`,
	);
	tool = join(work, "posix-tool.exe");
	let lastError: unknown;
	for (const c of compilerCandidates({ platform: process.platform, env: process.env })) {
		try {
			execFileSync(
				c.command,
				[
					...c.argsPrefix,
					"/nologo",
					"/std:c++17",
					"/EHsc",
					"/O1",
					`/I${nativeDir}`,
					src,
					`/Fe:${tool}`,
				],
				{ cwd: work, stdio: "pipe", env: { ...process.env, ...c.env } },
			);
			lastError = undefined;
			break;
		} catch (error) {
			lastError = error;
		}
	}
	if (lastError) throw lastError;
	for (const n of ["sh", "bash", "env"]) copyFileSync(tool, join(work, `${n}.exe`));
	sh = join(work, "sh.exe");
	env = join(work, "env.exe");
}

interface RunOpts {
	input?: string;
	env?: Record<string, string | undefined>;
	cwd?: string;
}
function run(exe: string, args: string[], opts: RunOpts = {}) {
	const r = spawnSync(exe, args, {
		input: opts.input ?? "",
		env: opts.env ?? process.env,
		cwd: opts.cwd ?? work,
		encoding: "utf8",
		timeout: 60_000,
	});
	return { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status };
}
const shc = (script: string, args: string[] = [], opts: RunOpts = {}) =>
	run(sh, ["-c", script, "sh", ...args], opts);

describe.skipIf(!isWindows)("lowbox POSIX sh/env", () => {
	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "posix-sh-"));
		compile();
	}, 240_000);
	afterAll(() => {
		for (const d of [work, ...extraDirs]) if (d) rmSync(d, { recursive: true, force: true });
	});

	it("expands variables and parameter operators", () => {
		const r = shc(
			'x=hello; u=; echo "$x ${x} ${#x} ${u:-d1} ${u-d2}|${nope:=set} $nope ${x:+alt} ${u+plus}"; p=a/b/c.tar.gz; echo ${p#*/} ${p##*/} ${p%.*} ${p%%.*}; echo $0 $1 $# $?',
			["one"],
		);
		expect(r.out).toBe(
			"hello hello 5 d1 |set set alt plus\nb/c.tar.gz c.tar.gz a/b/c.tar a/b/c\nsh one 1 0\n",
		);
		expect(shc("echo ${u:?missing}").code).toBe(1);
	});

	it('preserves "$@" as separate arguments and supports $* and substitutions', () => {
		const r = shc(
			'for a in "$@"; do echo "[$a]"; done; echo "$*"; echo $(echo sub) `echo tick` $((2*(3+4) - 1)) $((1<<40))',
			["a b", "c"],
		);
		expect(r.out).toBe("[a b]\n[c]\na b c\nsub tick 13 1099511627776\n");
		expect(shc('f() { echo $#; }; f "$@"').out).toBe("0\n");
	});

	it("runs pipelines and control flow", () => {
		const r = shc(`
printf 'b\\na\\nb\\n' | grep b | wc -l
if false; then echo no; elif true; then echo elif; else echo else; fi
i=0; while [ $i -lt 3 ]; do i=$((i+1)); [ $i -eq 2 ] && continue; echo w$i; done
until true; do echo never; done
for x in 1 2 3; do [ $x = 3 ] && break; echo f$x; done
case "foo.txt" in *.md) echo md;; *.txt|*.text) echo txt;; esac
! false && echo bang
( exit 3 ); echo sub=$?
{ echo grp; } | cat
`);
		expect(r.out.replace(/ +/g, "")).toBe("2\nelif\nw1\nw3\nf1\nf2\ntxt\nbang\nsub=3\ngrp\n");
	});

	it("supports functions with local and return", () => {
		const r = shc('v=outer; f() { local v=inner; echo "$v $1"; return 4; }; f arg; echo "$? $v"');
		expect(r.out).toBe("inner arg\n4 outer\n");
	});

	it("honors set -e and set -u", () => {
		const e = shc("set -e; echo a; false; echo b");
		expect(e.out).toBe("a\n");
		expect(e.code).toBe(1);
		expect(shc("set -e; false || true; if false; then :; fi; echo ok").out).toBe("ok\n");
		const u = shc("set -u; echo $undefined_var; echo after");
		expect(u.code).not.toBe(0);
		expect(u.out).toBe("");
	});

	it("handles redirections, /dev/null, and heredocs", () => {
		const r = shc(`
echo one > out.txt; echo two >> out.txt; cat < out.txt
echo err 2>/dev/null 1>&2
echo both > /dev/null
ls_missing_cmd 2>/dev/null || echo missing
x=val
cat <<EOF
h $x
EOF
cat <<'EOF'
q $x
EOF
cat <<-EOF
	tab $x
	EOF
echo e >&2
`);
		expect(r.out).toBe("one\ntwo\nmissing\nh val\nq $x\ntab val\n");
		expect(r.err).toBe("e\n");
	});

	it("evaluates test, [ and [[, command -v, and trap EXIT", () => {
		const r = shc(`
[ -z "" ] && [ -n x ] && [ a = a ] && [ 3 -gt 2 ] && [ ! 1 -eq 2 ] && echo t1
test -d . -a -f out-missing || echo t2
[[ foo.c == *.c && 1 -lt 2 ]] && echo t3
command -v echo
command -v definitely-not-here || echo nf
trap 'echo bye' EXIT
exit 5
`);
		expect(r.out).toBe("t1\nt2\nt3\necho\nnf\nbye\n");
		expect(r.code).toBe(5);
	});

	it("runs env -i -u -C -S and KEY=VAL", () => {
		const d = join(work, "envdir");
		mkdirSync(d, { recursive: true });
		const r = run(env, ["-i", "A=1", "B=2"]);
		expect(r.out.replace(/\r/g, "")).toBe("A=1\nB=2\n");
		const u = run(env, ["-u", "KEEP", "--", sh, "-c", 'echo "[$KEEP][$NEW]"'], {
			env: { ...process.env, KEEP: "k" },
		});
		expect(u.out).toBe("[][]\n");
		const c = run(env, ["-C", d, "NEW=n", "sh", "-c", 'echo "$NEW $(basename "$(pwd)")"']);
		expect(c.out).toBe("n envdir\n");
		const s = run(env, ["-S", "sh -c 'echo split'"]);
		expect(s.out).toBe("split\n");
		expect(run(env, ["no-such-command-xyz"]).code).toBe(127);
	});

	it("materializes the shim dir and rewrites Git\\cmd to mingw64\\bin", () => {
		const m = run(tool, ["--materialize", tool]);
		expect(m.code).toBe(0);
		const shim = m.out.trim();
		extraDirs.push(shim);
		expect(shim).toMatch(/bound-lowbox-posix-[0-9a-f]{16}$/);
		for (const n of ["sh", "bash", "env"]) expect(existsSync(join(shim, `${n}.exe`))).toBe(true);
		expect(run(tool, ["--materialize", tool]).out.trim()).toBe(shim);
		const acl = spawnSync("icacls", [shim], { encoding: "utf8" }).stdout ?? "";
		expect(acl).toContain("APPLICATION PACKAGES");
		expect(run(join(shim, "sh.exe"), ["-c", "echo shim"]).out).toBe("shim\n");

		const git = join(work, "FakeGit");
		mkdirSync(join(git, "cmd"), { recursive: true });
		mkdirSync(join(git, "mingw64", "bin"), { recursive: true });
		writeFileSync(join(git, "mingw64", "bin", "git.exe"), "");
		const p = run(tool, ["--path-env", shim], {
			env: { ...process.env, PATH: `${join(git, "cmd")};C:\\Windows\\System32;${shim}` },
		});
		expect(p.out).toBe(`${shim};${join(git, "mingw64", "bin")};C:\\Windows\\System32`);
	});

	it("runs real git commit hooks through the shim (#!/bin/sh and #!/usr/bin/env sh)", () => {
		const whichGit = spawnSync("where", ["git"], { encoding: "utf8" })
			.stdout?.split(/\r?\n/)[0]
			?.trim();
		if (!whichGit) return;
		const shim = run(tool, ["--materialize", tool]).out.trim();
		const pathEnv = run(tool, ["--path-env", shim], {
			env: { ...process.env, PATH: `${dirname(whichGit)};${process.env.PATH ?? ""}` },
		}).out;
		const gitExe = pathEnv
			.split(";")
			.map((d) => join(d, "git.exe"))
			.find((p) => existsSync(p));
		expect(gitExe).toBeDefined();
		const repo = join(work, "repo");
		mkdirSync(repo, { recursive: true });
		const childEnv = { ...process.env, Path: undefined, PATH: pathEnv };
		const git = (...args: string[]) =>
			spawnSync(
				gitExe as string,
				["-c", "user.name=t", "-c", "user.email=t@e", "-c", "core.hooksPath=.git/hooks", ...args],
				{
					cwd: repo,
					env: childEnv,
					encoding: "utf8",
				},
			);
		expect(git("init", "-q").status).toBe(0);
		for (const [i, shebang] of ["#!/bin/sh", "#!/usr/bin/env sh"].entries()) {
			writeFileSync(
				join(repo, ".git", "hooks", "pre-commit"),
				`${shebang}\nset -e\necho "hook${i}:$BOUND_LOWBOX_POSIX_SH" >> hook.log\nexit 0\n`,
			);
			writeFileSync(join(repo, `f${i}.txt`), "x");
			expect(git("add", ".").status).toBe(0);
			const c = git("commit", "-q", "-m", `c${i}`);
			expect(c.stderr).toBe("");
			expect(c.status).toBe(0);
		}
		expect(readFileSync(join(repo, "hook.log"), "utf8")).toBe("hook0:1\nhook1:1\n");
		const blocked = (() => {
			writeFileSync(join(repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho no >&2\nexit 1\n");
			writeFileSync(join(repo, "f9.txt"), "x");
			git("add", ".");
			return git("commit", "-q", "-m", "blocked");
		})();
		expect(blocked.status).not.toBe(0);
	}, 120_000);
});

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Step {
	name?: string;
	uses?: string;
	if?: string;
	run?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
}

interface Job {
	needs?: string | string[];
	"runs-on"?: string;
	outputs?: Record<string, string>;
	permissions?: Record<string, string>;
	strategy?: { "fail-fast"?: boolean; matrix?: { include?: Array<Record<string, string>> } };
	steps: Step[];
}

interface Workflow {
	on: {
		push?: { tags?: string[] };
		workflow_dispatch?: {
			inputs?: Record<string, { required?: boolean; type?: string; default?: unknown }>;
		};
	};
	permissions?: Record<string, string>;
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	jobs: Record<string, Job>;
}

const text = readFileSync(join(import.meta.dir, "../../.github/workflows/release.yml"), "utf8");
const workflow = Bun.YAML.parse(text) as Workflow;
const { prepare, build, release } = workflow.jobs;

function step(job: Job, name: string): Step {
	const found = job.steps.find((s) => s.name === name);
	if (!found) throw new Error(`step "${name}" not found`);
	return found;
}

function needsOf(job: Job): string[] {
	return Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
}

describe("release workflow contract", () => {
	test("triggers on version tags and a manual dispatch with a required version", () => {
		expect(workflow.on.push?.tags).toContain("v*.*.*");
		const version = workflow.on.workflow_dispatch?.inputs?.version;
		expect(version?.required).toBe(true);
		expect(version?.type).toBe("string");
		expect(workflow.concurrency?.group).toContain("release-");
		expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
	});

	test("prepare validates the version, refuses existing tags on dispatch, and outputs tag/version/sha", () => {
		expect(Object.keys(prepare.outputs ?? {}).sort()).toEqual(["sha", "tag", "version"]);
		const resolve = step(prepare, "Resolve release version").run ?? "";
		expect(resolve).toContain("^v?[0-9]+\\.[0-9]+\\.[0-9]+$");
		expect(resolve).toContain('git ls-remote --tags origin "refs/tags/$TAG"');
		expect(resolve).toMatch(/workflow_dispatch[\s\S]*ls-remote[\s\S]*exit 1/);
	});

	test("dispatch exposes a force boolean that defaults to false", () => {
		const force = workflow.on.workflow_dispatch?.inputs?.force;
		expect(force?.type).toBe("boolean");
		expect(force?.default).toBe(false);
		expect(force?.required).toBe(false);
	});

	test("limits each release job to its own token permissions", () => {
		expect(workflow.permissions).toEqual({});
		expect(prepare.permissions).toEqual({ contents: "read", actions: "read" });
		expect(build.permissions).toEqual({ contents: "read", packages: "write" });
		expect(workflow.jobs["docker-manifest"].permissions).toEqual({
			contents: "read",
			packages: "write",
		});
		expect(release.permissions).toEqual({
			contents: "write",
			"id-token": "write",
			attestations: "write",
		});
	});

	test("prepare requires a successful CI run on the release SHA before any build", () => {
		const names = prepare.steps.map((s) => s.name);
		const gate = step(prepare, "Require green CI on the release commit");
		expect(names.indexOf(gate.name)).toBeGreaterThan(names.indexOf("Resolve release version"));
		expect(gate.env?.GH_TOKEN).toBe("${{ github.token }}");
		// Gate the exact SHA that prepare publishes as the release commit.
		expect(gate.env?.SHA).toBe("${{ steps.resolve.outputs.sha }}");
		const run = gate.run ?? "";
		expect(run).toContain("set -euo pipefail");
		expect(run).toContain(
			'gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?head_sha=${SHA}&per_page=100"',
		);
		expect(run).toContain('.status == "completed" and .conclusion == "success"');
		// Every build job waits on prepare, so the gate runs before any build.
		for (const job of [build, release, workflow.jobs["docker-manifest"]]) {
			expect(needsOf(job)).toContain("prepare");
		}
	});

	test("CI gate fails fast without polling and names the SHA, run, and conclusion", () => {
		const run = step(prepare, "Require green CI on the release commit").run ?? "";
		expect(run).not.toMatch(/\bsleep\b|\bwhile\b|gh run watch/);
		expect(run).toMatch(
			/\.status != "completed"[\s\S]*::error::CI has not finished for \$SHA[\s\S]*exit 1/,
		);
		expect(run).toContain("concluded \\(.conclusion)");
		expect(run).toContain("::error::no successful CI run for $SHA: $latest");
		expect(run).toContain("::error::no CI run was found for $SHA");
		// The success check precedes both failure branches.
		expect(run.indexOf('"$green" -gt 0')).toBeLessThan(run.indexOf("CI has not finished"));
	});

	test("only a forced dispatch bypasses the CI gate, with a loud warning", () => {
		const gate = step(prepare, "Require green CI on the release commit");
		expect(gate.if).toBeUndefined();
		expect(gate.env?.FORCE).toBe(
			"${{ github.event_name == 'workflow_dispatch' && inputs.force == true }}",
		);
		const run = gate.run ?? "";
		expect(run).toMatch(
			/\[ "\$EVENT_NAME" = "workflow_dispatch" \] && \[ "\$FORCE" = "true" \]; then\s+echo "::warning::[^"]*SKIPPING[^"]*"\s+exit 0/,
		);
		expect(run.indexOf("::warning::")).toBeLessThan(run.indexOf("gh api"));
	});

	test("builds exactly four targets on their pinned runners", () => {
		expect(needsOf(build)).toEqual(["prepare"]);
		expect(build.strategy?.["fail-fast"]).toBe(false);
		const include = build.strategy?.matrix?.include ?? [];
		expect(include.map((t) => [t.target, t.runner])).toEqual([
			["linux-amd64", "ubuntu-24.04"],
			["linux-arm64", "ubuntu-24.04-arm"],
			["darwin-arm64", "macos-latest"],
			["windows-x64", "windows-2022"],
		]);
		const checkout = build.steps.find((s) => s.uses?.startsWith("actions/checkout"));
		expect(checkout?.with?.ref).toBe("${{ needs.prepare.outputs.sha }}");
		expect(step(build, "Build").env?.BOUND_RELEASE_VERSION).toBe(
			"${{ needs.prepare.outputs.version }}",
		);
	});

	test("gates apt, bubblewrap, and every Docker step to Linux; stages Tree-sitter addons on every OS", () => {
		const linuxOnly = build.steps.filter(
			(s) => s.uses?.startsWith("docker/") || /apt-get|docker |binaries\//.test(s.run ?? ""),
		);
		expect(linuxOnly.length).toBeGreaterThanOrEqual(8);
		for (const s of linuxOnly) {
			expect(s.if ?? "", s.name ?? s.uses).toContain("runner.os == 'Linux'");
		}
		// tree-sitter-kotlin has no prebuilds, so Windows and macOS stage the
		// postinstall build too (#429).
		expect(step(build, "Audit and stage Tree-sitter native addons").if).toBeUndefined();
	});

	test("reads the release tag from prepare, never github.ref_name, after the prepare job", () => {
		for (const [name, job] of Object.entries(workflow.jobs)) {
			if (name === "prepare") continue;
			expect(JSON.stringify(job), name).not.toContain("github.ref_name");
		}
		expect(step(build, "Build and push platform image").with?.tags).toContain(
			"needs.prepare.outputs.tag",
		);
		const manifest = workflow.jobs["docker-manifest"];
		expect(needsOf(manifest)).toEqual(["prepare", "build"]);
		expect(JSON.stringify(manifest)).toContain("value=${{ needs.prepare.outputs.tag }}");
	});

	test("smoke-probes each OS from a bare environment before staging", () => {
		const mxc = step(build, "Smoke-test compiled mxc sandbox");
		expect(mxc.if).toBe("runner.os != 'Windows'");
		expect(mxc.run).toContain('env -i HOME="$HOME" TMPDIR="$RUNNER_TEMP" PATH=/usr/bin:/bin');
		expect(mxc.run).toContain("dist/mxc-sandbox-probe");

		const treeSitter = step(build, "Smoke-test compiled Tree-sitter native addons");
		expect(treeSitter.if).toBeUndefined();
		expect(treeSitter.run).toContain("tree-sitter-native-probe.exe");
		expect(treeSitter.run).toContain("SYSTEMROOT=");
		expect(treeSitter.run).toContain("WINDIR=");

		const unkernel = step(build, "Smoke-test compiled unkernel executor");
		expect(unkernel.if).toBeUndefined();
		expect(unkernel.run).toContain("dist/unkernel-sandbox-probe.exe");
		expect(unkernel.run).toContain('dist/unkernel-sandbox-probe"');
		expect(unkernel.run).toContain("SYSTEMROOT=");
		expect(step(build, "Assert build outputs exist").run).toContain(
			"expected=(bound boundctl boundless tree-sitter-native-probe unkernel-sandbox-probe query-worker-probe)",
		);

		const queryWorker = step(build, "Smoke-test compiled query worker");
		expect(queryWorker.if).toBeUndefined();
		expect(queryWorker.run).toContain("dist/query-worker-probe.exe");
		expect(queryWorker.run).toContain('dist/query-worker-probe"');
		expect(queryWorker.run).toContain("SYSTEMROOT=");

		const oracle = step(build, "Windows AppContainer lowbox oracle");
		expect(oracle.if).toBe("runner.os == 'Windows'");
		expect(oracle.env?.BOUND_LOWBOX_HELPER).toBe("${{ github.workspace }}\\dist\\bound-lowbox.exe");

		const version = step(build, "Smoke-test --version on every binary");
		expect(version.if).toBeUndefined();
		expect(version.run).toContain("for bin in bound boundctl boundless");
		expect(version.run).toContain("--version");
		expect(version.run).toContain('"$bin $VERSION "*)');

		const names = build.steps.map((s) => s.name);
		const rename = names.indexOf("Rename binaries for release");
		for (const probe of [mxc, treeSitter, unkernel, queryWorker, oracle, version]) {
			expect(names.indexOf(probe.name)).toBeLessThan(rename);
		}
	});

	test("stages all three binaries per target plus the Windows lowbox helper", () => {
		const rename = step(build, "Rename binaries for release").run ?? "";
		expect(rename).toContain("for bin in bound boundctl boundless");
		expect(rename).toContain('cp dist/bound-lowbox.exe "dist/bound-lowbox-${TARGET}.exe"');
		expect(text).not.toContain("lowbox-helper.exe");
		const upload = step(build, "Upload release binaries");
		expect(upload.with?.path).toBe("dist/*-${{ matrix.target }}*");
		expect(upload.with?.["if-no-files-found"]).toBe("error");
	});

	test("release verifies 14 files, checksums them, and tags the prepared commit", () => {
		expect(needsOf(release)).toEqual(["prepare", "build", "docker-manifest"]);
		const verify = step(release, "Verify artifacts and write SHA256SUMS").run ?? "";
		expect(verify).toContain("-ne 14 ]");
		expect(verify).toContain("bound-lowbox-windows-x64.exe");
		expect(verify).toMatch(
			/-ne 14[\s\S]*sha256sum -- \* > SHA256SUMS[\s\S]*sha256sum -c SHA256SUMS/,
		);
		const gh = step(release, "Create GitHub release");
		expect(gh.uses).toMatch(/^softprops\/action-gh-release@[a-f0-9]{40}$/);
		expect(gh.with?.tag_name).toBe("${{ needs.prepare.outputs.tag }}");
		expect(gh.with?.target_commitish).toBe("${{ needs.prepare.outputs.sha }}");
		expect(gh.with?.files).toBe("dist/*");
	});

	test("attests the exact release file set after checksums and before publishing", () => {
		const attest = step(release, "Attest release assets");
		const publish = step(release, "Create GitHub release");
		expect(attest.uses).toMatch(/^actions\/attest@[a-f0-9]{40}$/);
		expect(attest.with?.["subject-path"]).toBe("dist/*");
		expect(attest.with?.["subject-path"]).toBe(publish.with?.files);
		const names = release.steps.map((s) => s.name);
		expect(names.indexOf(attest.name)).toBeGreaterThan(
			names.indexOf("Verify artifacts and write SHA256SUMS"),
		);
		expect(names.indexOf(attest.name)).toBeLessThan(names.indexOf(publish.name));
		expect(attest.if).toBeUndefined();
		expect(publish.if).toBeUndefined();
		expect(attest).not.toHaveProperty("continue-on-error");
		expect(publish).not.toHaveProperty("continue-on-error");
	});
});

// Executes the gate's shell against a stubbed `gh` so the jq/branch logic is
// exercised on real API-shaped responses, not only matched as text.
const canRunGate =
	process.platform !== "win32" && Bun.which("bash") !== null && Bun.which("jq") !== null;

describe.skipIf(!canRunGate)("release CI gate script", () => {
	const script = step(prepare, "Require green CI on the release commit").run ?? "";
	const SHA = "0123456789abcdef0123456789abcdef01234567";

	function runGate(
		runs: unknown[] | null,
		opts: { event?: string; force?: string } = {},
	): { code: number; out: string; calledGh: boolean } {
		const dir = mkdtempSync(join(tmpdir(), "release-gate-"));
		try {
			const marker = join(dir, "gh-called");
			const gh = join(dir, "gh");
			const body = runs === null ? null : JSON.stringify({ workflow_runs: runs });
			writeFileSync(
				gh,
				body === null
					? `#!/bin/sh\ntouch '${marker}'\necho 'HTTP 502' >&2\nexit 1\n`
					: `#!/bin/sh\ntouch '${marker}'\n[ "$2" = "repos/o/r/actions/workflows/ci.yml/runs?head_sha=${SHA}&per_page=100" ] || { echo "bad url $2" >&2; exit 2; }\ncat <<'JSON'\n${body}\nJSON\n`,
			);
			chmodSync(gh, 0o755);
			const proc = Bun.spawnSync(["bash", "-c", script], {
				env: {
					PATH: `${dir}:${process.env.PATH ?? ""}`,
					GITHUB_REPOSITORY: "o/r",
					GH_TOKEN: "x",
					EVENT_NAME: opts.event ?? "push",
					FORCE: opts.force ?? "false",
					SHA,
				},
			});
			const out = `${proc.stdout.toString()}${proc.stderr.toString()}`;
			let calledGh = true;
			try {
				readFileSync(marker);
			} catch {
				calledGh = false;
			}
			return { code: proc.exitCode ?? -1, out, calledGh };
		} finally {
			// POSIX-only suite (skipped on win32), so plain rmSync cannot hit EBUSY.
			rmSync(dir, { recursive: true, force: true });
		}
	}

	const run = (status: string, conclusion: string | null, n: number) => ({
		status,
		conclusion,
		html_url: `https://example.test/runs/${n}`,
	});

	test("passes when any completed run succeeded", () => {
		const r = runGate([run("completed", "failure", 2), run("completed", "success", 1)]);
		expect(r.code).toBe(0);
		expect(r.out).toContain(`CI is green on ${SHA}`);
	});

	test("fails fast naming the unfinished run", () => {
		const r = runGate([run("in_progress", null, 3), run("completed", "failure", 2)]);
		expect(r.code).toBe(1);
		expect(r.out).toContain(
			`::error::CI has not finished for ${SHA}: https://example.test/runs/3 (in_progress)`,
		);
	});

	test("fails naming the newest run and its conclusion", () => {
		const r = runGate([run("completed", "failure", 5), run("completed", "cancelled", 4)]);
		expect(r.code).toBe(1);
		expect(r.out).toContain(
			`::error::no successful CI run for ${SHA}: https://example.test/runs/5 concluded failure`,
		);
	});

	test("fails when no CI run exists for the SHA", () => {
		const r = runGate([]);
		expect(r.code).toBe(1);
		expect(r.out).toContain(`::error::no CI run was found for ${SHA}`);
	});

	test("a failed API call stops the step", () => {
		const r = runGate(null);
		expect(r.code).not.toBe(0);
		expect(r.out).not.toContain("CI is green");
	});

	test("force skips the query only on a manual dispatch", () => {
		const forced = runGate([], { event: "workflow_dispatch", force: "true" });
		expect(forced.code).toBe(0);
		expect(forced.calledGh).toBe(false);
		expect(forced.out).toContain("::warning::force=true: SKIPPING");

		const tagPush = runGate([], { event: "push", force: "true" });
		expect(tagPush.code).toBe(1);
		expect(tagPush.calledGh).toBe(true);
	});
});

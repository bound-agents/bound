import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Step {
	name?: string;
	uses?: string;
	if?: string;
	"continue-on-error"?: boolean;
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

function assertImageAttestation(job: Job, name: string, digest: string): void {
	const attest = step(job, name);
	expect(attest.uses).toMatch(/^actions\/attest@[a-f0-9]{40}$/);
	expect(attest.if).toBeUndefined();
	expect(attest["continue-on-error"]).toBeUndefined();
	expect(attest.with?.["subject-digest"]).toBe(digest);
	expect(attest.with?.["push-to-registry"]).toBe(true);
}

function assertPublisher(job: Job): void {
	const run = step(job, "Publish official image tags").run ?? "";
	expect(run).toContain("--dry-run --prefer-index=false");
	expect(run).toContain('"sha256:$computed" = "$platform"');
	expect(run).toContain('"sha256:$computed" = "$DIGEST"');
	expect(run.indexOf('"sha256:$computed" = "$DIGEST"')).toBeLessThan(
		run.indexOf("create --prefer-index=false -t"),
	);
	expect(run).toContain('"$published" = "$expected"');
	expect(run).toContain('"$stale" -lt 5');
	expect(run).toContain('"$errors" -lt 12');
	expect(run).not.toContain("2>/dev/null");
}

function needsOf(job: Job): string[] {
	return Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
}

function assertReleaseCacheIsolation(jobs: Record<string, Job>): void {
	for (const [name, job] of Object.entries(jobs)) {
		for (const s of job.steps) {
			expect(s.uses ?? "", `${name}: shared Actions cache`).not.toMatch(/^actions\/cache(?:\/|@)/);
			for (const [key, value] of Object.entries(s.with ?? {})) {
				expect(`${key}: ${String(value)}`, `${name}: shared Docker cache`).not.toMatch(
					/\b(?:cache-from|cache-to)\s*:|\btype=gha\b/i,
				);
			}
			expect(s.run ?? "", `${name}: shared cache in shell step`).not.toMatch(/\btype=gha\b/);
		}
	}
}

function assertReleaseCheckoutRef(jobs: Record<string, Job>): void {
	for (const [name, job] of Object.entries(jobs)) {
		for (const s of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) {
			expect(s.with?.ref, `${name}: checkout must use the event SHA`).toBe("${{ github.sha }}");
		}
	}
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
		expect(build.permissions).toEqual({ contents: "read" });
		expect(workflow.jobs["linux-image"].permissions).toEqual({
			contents: "read",
			packages: "write",
			"id-token": "write",
			attestations: "write",
		});
		expect(workflow.jobs["docker-manifest"].permissions).toEqual({
			contents: "read",
			packages: "write",
			"id-token": "write",
			attestations: "write",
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
		for (const job of [
			build,
			release,
			workflow.jobs["linux-image"],
			workflow.jobs["docker-manifest"],
		]) {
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
		expect(checkout?.with?.ref).toBe("${{ github.sha }}");
		expect(step(build, "Build").env?.BOUND_RELEASE_VERSION).toBe(
			"${{ needs.prepare.outputs.version }}",
		);
	});

	test("setup-bun disables its default shared executable cache", () => {
		const setup = build.steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun@"));
		expect(setup?.with?.["no-cache"]).toBe(true);
	});

	test("every setup-buildx disables its default shared binary cache", () => {
		for (const [name, job] of Object.entries(workflow.jobs)) {
			for (const setup of job.steps.filter((s) =>
				s.uses?.startsWith("docker/setup-buildx-action@"),
			)) {
				expect(setup.with?.["cache-binary"], name).toBe(false);
			}
		}
		expect(
			workflow.jobs["linux-image"].steps.some((s) =>
				s.uses?.startsWith("docker/setup-buildx-action@"),
			),
		).toBe(true);
		expect(
			workflow.jobs["docker-manifest"].steps.some((s) =>
				s.uses?.startsWith("docker/setup-buildx-action@"),
			),
		).toBe(true);
	});

	test("release jobs use the event commit directly and never share Actions or Docker caches", () => {
		expect(step(prepare, "Resolve release version").env?.SHA).toBe("${{ github.sha }}");
		expect(step(prepare, "Resolve release version").run).toContain('echo "sha=$SHA"');
		assertReleaseCheckoutRef(workflow.jobs);
		assertReleaseCacheIsolation(workflow.jobs);
	});

	test("a shared cache or indirect checkout ref violates the release contract", () => {
		const cache = structuredClone(workflow.jobs);
		cache.build.steps.push({ uses: "actions/cache@v4", with: { path: "~/.bun" } });
		expect(() => assertReleaseCacheIsolation(cache)).toThrow();
		const docker = structuredClone(workflow.jobs);
		step(docker["linux-image"], "Build and push platform image").with!["cache-from"] =
			"type=gha,scope=linux-amd64";
		expect(() => assertReleaseCacheIsolation(docker)).toThrow();
		const indirect = structuredClone(workflow.jobs);
		indirect.build.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!.with!.ref =
			"${{ needs.prepare.outputs.sha }}";
		expect(() => assertReleaseCheckoutRef(indirect)).toThrow();
	});

	test("Linux-specific native prerequisites stay guarded and Tree-sitter staging runs on every OS", () => {
		for (const name of [
			"Install native addon build prerequisites",
			"Prepare Linux bubblewrap sandbox",
			"Stage binaries for Docker",
			"Upload Docker binaries",
		]) {
			expect(step(build, name).if).toBe("runner.os == 'Linux'");
		}
		expect(build.steps.some((s) => s.uses?.startsWith("docker/"))).toBe(false);
		// tree-sitter-kotlin has no prebuilds, so Windows and macOS stage the
		// postinstall build too (#429).
		expect(step(build, "Audit and stage Tree-sitter native addons").if).toBeUndefined();
	});

	test("reads the release tag from prepare, never github.ref_name, after the prepare job", () => {
		for (const [name, job] of Object.entries(workflow.jobs)) {
			if (name === "prepare") continue;
			expect(JSON.stringify(job), name).not.toContain("github.ref_name");
		}
		const manifest = workflow.jobs["docker-manifest"];
		expect(needsOf(manifest)).toEqual(["prepare", "linux-image"]);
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
		expect(upload.with?.overwrite).toBe(true);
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

	test("platform images are attested without a bypass before exporting digests", () => {
		const job = workflow.jobs["linux-image"];
		const image = step(job, "Build and push platform image");
		expect(image.with?.outputs).toContain("push-by-digest=true");
		expect(image.with?.outputs).toContain("name-canonical=true");
		expect(image.with).not.toHaveProperty("tags");
		const smoke = step(job, "Smoke-test native ABI in runtime image");
		expect(smoke.env?.IMAGE).toContain("steps.image.outputs.digest");
		const attest = step(job, "Attest platform image");
		assertImageAttestation(job, "Attest platform image", "${{ steps.image.outputs.digest }}");
		const upload = step(job, "Upload platform digest");
		expect(upload.with?.overwrite).toBe(true);
		expect(step(job, "Save platform digest").run).toContain("sha256:");
		const names = job.steps.map((s) => s.name);
		expect(names.indexOf(smoke.name)).toBeLessThan(names.indexOf(attest.name));
		expect(names.indexOf(attest.name)).toBeLessThan(names.indexOf(upload.name));
	});

	test("removing any platform or index attestation guard, digest check, or artifact overwrite is detected", () => {
		for (const [jobName, name, digest] of [
			["linux-image", "Attest platform image", "${{ steps.image.outputs.digest }}"],
			["docker-manifest", "Attest multi-arch manifest", "${{ steps.manifest.outputs.digest }}"],
		]) {
			const original = workflow.jobs[jobName];
			for (const change of [
				(s: Step) => {
					s.if = "always()";
				},
				(s: Step) => {
					s["continue-on-error"] = true;
				},
				(s: Step) => {
					delete s.with?.["subject-digest"];
				},
				(s: Step) => {
					delete s.with?.["push-to-registry"];
				},
			]) {
				const mutant = structuredClone(original);
				change(step(mutant, name));
				expect(
					() => assertImageAttestation(mutant, name, digest),
					`${jobName}: ${change.toString()}`,
				).toThrow();
			}
		}
		for (const name of ["Upload platform digest", "Upload release binaries"]) {
			const mutant = structuredClone(
				name === "Upload release binaries" ? build : workflow.jobs["linux-image"],
			);
			delete step(mutant, name).with?.overwrite;
			expect(() => expect(step(mutant, name).with?.overwrite).toBe(true), name).toThrow();
		}
		for (const removed of [
			'"sha256:$computed" = "$platform"',
			'"sha256:$computed" = "$DIGEST"',
			'"$published" = "$expected"',
		]) {
			const mutant = structuredClone(workflow.jobs["docker-manifest"]);
			const publish = step(mutant, "Publish official image tags");
			publish.run = publish.run?.replace(removed, "true");
			expect(() => assertPublisher(mutant), removed).toThrow();
		}
	});

	test("assembles and attests a staging manifest before moving any official tag", () => {
		const manifest = workflow.jobs["docker-manifest"];
		const create = step(manifest, "Create staging multi-arch manifest");
		const attest = step(manifest, "Attest multi-arch manifest");
		const publish = step(manifest, "Publish official image tags");
		expect(create.run).toContain("linux-amd64");
		expect(create.run).toContain("linux-arm64");
		expect(JSON.stringify(manifest)).toContain("github.run_attempt");
		assertImageAttestation(
			manifest,
			"Attest multi-arch manifest",
			"${{ steps.manifest.outputs.digest }}",
		);
		expect(attest.with?.["push-to-registry"]).toBe(true);
		expect(publish.run).toContain("@${DIGEST}");
		expect(publish.run).toContain("--prefer-index=false");
		expect(publish.run).toContain('verify_tag "$REPO:${VERSION#v}" "$DIGEST"');
		assertPublisher(manifest);
		expect(publish.run).toContain("$published");
		const names = manifest.steps.map((s) => s.name);
		expect(names.indexOf(create.name)).toBeLessThan(names.indexOf(attest.name));
		expect(names.indexOf(attest.name)).toBeLessThan(names.indexOf(publish.name));
		expect(publish.if).toBeUndefined();
		expect(publish["continue-on-error"]).toBeUndefined();
		expect(needsOf(release)).toContain("docker-manifest");
	});

	test.skipIf(process.platform === "win32" || Bun.which("bash") === null)(
		"image publication shell steps parse as Bash after Actions interpolation",
		() => {
			for (const name of [
				"Save platform digest",
				"Create staging multi-arch manifest",
				"Publish official image tags",
			]) {
				const job =
					name === "Save platform digest"
						? workflow.jobs["linux-image"]
						: workflow.jobs["docker-manifest"];
				const script = (step(job, name).run ?? "").replace(/\$\{\{[^}]*\}\}/g, "linux-amd64");
				const result = Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(script) });
				expect(result.exitCode, `${name}: ${result.stderr.toString()}`).toBe(0);
			}
		},
	);
	test("only Linux image workers receive registry and image attestation grants", () => {
		expect(build.permissions).toEqual({ contents: "read" });
		const image = workflow.jobs["linux-image"];
		expect(needsOf(image)).toEqual(["prepare", "build"]);
		expect(image.permissions).toEqual({
			contents: "read",
			packages: "write",
			"id-token": "write",
			attestations: "write",
		});
		expect(image.strategy?.matrix?.include?.map((x) => x.target)).toEqual([
			"linux-amd64",
			"linux-arm64",
		]);
		expect(needsOf(workflow.jobs["docker-manifest"])).toEqual(["prepare", "linux-image"]);
		expect(step(build, "Upload Docker binaries").with?.overwrite).toBe(true);
		expect(step(image, "Download Docker binaries").with?.name).toBe(
			"docker-binaries-${{ matrix.target }}",
		);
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

// Exercise the staging digest read against a stale-but-valid registry response.
describe.skipIf(process.platform === "win32" || Bun.which("bash") === null)(
	"release staging manifest read",
	() => {
		const script =
			step(workflow.jobs["docker-manifest"], "Create staging multi-arch manifest").run ?? "";
		const body = '{"schemaVersion":2,"manifests":[]}';
		const expected = `sha256:${createHash("sha256").update(body).digest("hex")}`;
		const stale = `sha256:${"a".repeat(64)}`;
		const platform = `sha256:${"b".repeat(64)}`;

		function stage(mode: "recover" | "exhaust" | "error" | "always-error"): {
			code: number;
			calls: string;
			output: string;
			digest: string;
		} {
			const dir = mkdtempSync(join(tmpdir(), "image-staging-"));
			try {
				mkdirSync(join(dir, "digests"));
				for (const arch of ["amd64", "arm64"]) {
					writeFileSync(join(dir, "digests", `image-digest-linux-${arch}`), platform);
				}
				const docker = join(dir, "docker");
				writeFileSync(
					docker,
					`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
if [[ " $* " == *" --dry-run "* ]]; then printf '%s' '${body}'; exit 0; fi
if [[ " $* " == *" inspect "* ]]; then
  count=$(cat "$COUNT" 2>/dev/null || printf 0)
  count=$((count + 1)); printf '%s' "$count" > "$COUNT"
  if [[ "$MODE" == "always-error" || ( "$MODE" == "error" && "$count" -le 7 ) ]]; then echo 'ERROR: unexpected status from HEAD request: 503 Service Unavailable' >&2; exit 1; fi
  if [[ "$MODE" == "exhaust" || "$count" -le 2 ]]; then printf '%s\\n' '${stale}'; else printf '%s\\n' '${expected}'; fi
fi
`,
				);
				chmodSync(docker, 0o755);
				const sleep = join(dir, "sleep");
				writeFileSync(sleep, "#!/bin/sh\nexit 0\n");
				chmodSync(sleep, 0o755);
				const calls = join(dir, "calls");
				const output = join(dir, "output");
				writeFileSync(output, "");
				const proc = Bun.spawnSync(["bash", "-c", script], {
					cwd: dir,
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH ?? ""}`,
						CALLS: calls,
						COUNT: join(dir, "count"),
						MODE: mode,
						REPO: "ghcr.io/o/r",
						STAGING: "ghcr.io/o/r:attest-test",
						GITHUB_OUTPUT: output,
					},
				});
				return {
					code: proc.exitCode ?? -1,
					calls: readFileSync(calls, "utf8"),
					output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
					digest: readFileSync(output, "utf8"),
				};
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}

		test("retries a valid stale staging digest and exports only the expected digest", () => {
			const r = stage("recover");
			expect(r.code, r.output).toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(3);
			expect(r.digest).toBe(`digest=${expected}\n`);
		});

		test("exhausts five stale staging reads without exporting a digest or publishing a tag", () => {
			const r = stage("exhaust");
			expect(r.code).not.toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(5);
			expect(r.calls.match(/ -t /g)?.length).toBe(1); // staging tag only
			expect(r.digest).toBe("");
		});

		test("rides out registry errors past the stale-read budget", () => {
			const r = stage("error");
			expect(r.code, r.output).toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(8);
			expect(r.digest).toBe(`digest=${expected}\n`);
		});

		test("a persistent registry error fails with the registry's message, not a mismatch", () => {
			const r = stage("always-error");
			expect(r.code).not.toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(12);
			expect(r.output).toContain("503 Service Unavailable");
			expect(r.output).not.toContain("digest mismatch");
			expect(r.digest).toBe("");
		});
	},
);

// Run the publishing step with a fake Docker CLI: the test observes actual
// shell execution and whether a tag was moved, not merely the YAML text.
describe.skipIf(process.platform === "win32" || Bun.which("bash") === null)(
	"release image tag publication",
	() => {
		const script = step(workflow.jobs["docker-manifest"], "Publish official image tags").run ?? "";
		const digest = (body: string) => `sha256:${createHash("sha256").update(body).digest("hex")}`;
		const platformBody = '{"schemaVersion":2,"kind":"platform"}';
		const indexBody = '{"schemaVersion":2,"kind":"index"}';
		const platform = digest(platformBody);
		const index = digest(indexBody);

		function publish(mode: string): {
			code: number;
			calls: string;
			output: string;
			sleeps: number[];
		} {
			const dir = mkdtempSync(join(tmpdir(), "image-publish-"));
			try {
				const digests = join(dir, "digests");
				mkdirSync(digests);
				writeFileSync(join(digests, "image-digest-linux-amd64"), platform);
				writeFileSync(join(digests, "image-digest-linux-arm64"), platform);
				const docker = join(dir, "docker");
				writeFileSync(
					docker,
					`#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
if [[ " $* " == *" --dry-run "* ]]; then
  if [[ "$MODE" == "wrong-platform" && " $* " == *" --prefer-index=false "* ]]; then printf wrong; exit 0; fi
  if [[ "$MODE" == "wrong-index" && " $* " != *" --prefer-index=false "* ]]; then printf wrong; exit 0; fi
  if [[ " $* " == *" --prefer-index=false "* ]]; then printf '%s' '${platformBody}'; else printf '%s' '${indexBody}'; fi
elif [[ " $* " == *" inspect "* ]]; then
  count=$(cat "$COUNT" 2>/dev/null || printf 0)
  count=$((count + 1)); printf '%s' "$count" > "$COUNT"
  if [[ "$MODE" == "always-error" || ( "$MODE" == "error" && "$count" -le 7 ) ]]; then echo 'ERROR: unexpected status from HEAD request: 503 Service Unavailable' >&2; exit 1; fi
  if [[ "$MODE" == "empty" ]]; then exit 0; fi
  if [[ "$MODE" == "stale" && "$count" -le 2 ]] || [[ "$MODE" == "always-stale" ]]; then printf '%s\\n' 'sha256:stale';
  elif [[ " $* " == *"-amd64"* || " $* " == *"-arm64"* ]]; then printf '%s\\n' '${platform}';
  else printf '%s\\n' '${index}'; fi
fi
`,
				);
				chmodSync(docker, 0o755);
				const sleep = join(dir, "sleep");
				writeFileSync(sleep, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${join(dir, "sleeps")}'\n`);
				chmodSync(sleep, 0o755);
				const calls = join(dir, "calls");
				const proc = Bun.spawnSync(["bash", "-c", script], {
					cwd: dir,
					env: {
						...process.env,
						PATH: `${dir}:${process.env.PATH ?? ""}`,
						CALLS: calls,
						COUNT: join(dir, "count"),
						MODE: mode,
						REPO: "ghcr.io/o/r",
						VERSION: "v0.0.346",
						DIGEST: index,
						TAGS: "ghcr.io/o/r:0.0.346\nghcr.io/o/r:latest",
					},
				});
				return {
					code: proc.exitCode ?? -1,
					calls: readFileSync(calls, "utf8"),
					output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
					sleeps: (() => {
						try {
							return readFileSync(join(dir, "sleeps"), "utf8").trim().split("\n").map(Number);
						} catch {
							return [];
						}
					})(),
				};
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}

		test("refuses a changed platform preview before creating any official tag", () => {
			const r = publish("wrong-platform");
			expect(r.code).not.toBe(0);
			expect(r.calls).not.toContain(" -t ");
		});
		test("refuses a changed index preview before creating any official tag", () => {
			const r = publish("wrong-index");
			expect(r.code).not.toBe(0);
			expect(r.calls).not.toContain(" -t ");
		});
		test("moves all tags and retries transiently stale reads", () => {
			const r = publish("stale");
			expect(r.code, r.output).toBe(0);
			expect(r.calls).toContain(" -t ghcr.io/o/r:v0.0.346-amd64 ");
			expect(r.calls).toContain(" -t ghcr.io/o/r:0.0.346 ");
			expect(r.calls.match(/imagetools inspect/g)?.length).toBeGreaterThan(5);
		});
		test("fails after five stale reads rather than publishing a release", () => {
			const r = publish("always-stale");
			expect(r.code).not.toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(5);
			expect(r.output).toContain("digest mismatch: expected");
			expect(r.output).toContain("got sha256:stale");
			expect(r.calls).not.toContain(" -t ghcr.io/o/r:0.0.346 ");
		});
		test("retries an unreadable tag past five reads and then publishes", () => {
			const r = publish("error");
			expect(r.code, r.output).toBe(0);
			expect(r.calls).toContain(" -t ghcr.io/o/r:latest ");
			expect(r.sleeps.slice(0, 7)).toEqual([2, 4, 8, 16, 30, 30, 30]);
		});
		test("gives up on a persistent registry error within a bound and prints the error", () => {
			const r = publish("always-error");
			expect(r.code).not.toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(12);
			expect(r.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(300);
			expect(r.output).toContain(
				"::error::ghcr.io/o/r:v0.0.346-amd64 could not be read after 12 attempts: ERROR: unexpected status from HEAD request: 503 Service Unavailable",
			);
			expect(r.output).not.toContain("digest mismatch");
			expect(r.calls).not.toContain(" -t ghcr.io/o/r:v0.0.346-arm64 ");
		});
		test("an empty successful read counts as unreadable, not as a mismatch", () => {
			const r = publish("empty");
			expect(r.code).not.toBe(0);
			expect(r.calls.match(/imagetools inspect/g)?.length).toBe(12);
			expect(r.output).toContain("inspect returned no digest");
			expect(r.output).not.toContain("digest mismatch");
		});
	},
);

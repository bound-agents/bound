import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
	strategy?: { "fail-fast"?: boolean; matrix?: { include?: Array<Record<string, string>> } };
	steps: Step[];
}

interface Workflow {
	on: {
		push?: { tags?: string[] };
		workflow_dispatch?: { inputs?: Record<string, { required?: boolean; type?: string }> };
	};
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
			"expected=(bound boundctl boundless tree-sitter-native-probe unkernel-sandbox-probe)",
		);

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
		for (const probe of [mxc, treeSitter, unkernel, oracle, version]) {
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
		expect(needsOf(release)).toEqual(["prepare", "build"]);
		const verify = step(release, "Verify artifacts and write SHA256SUMS").run ?? "";
		expect(verify).toContain("-ne 14 ]");
		expect(verify).toContain("bound-lowbox-windows-x64.exe");
		expect(verify).toMatch(
			/-ne 14[\s\S]*sha256sum -- \* > SHA256SUMS[\s\S]*sha256sum -c SHA256SUMS/,
		);
		const gh = step(release, "Create GitHub release");
		expect(gh.uses).toBe("softprops/action-gh-release@v2");
		expect(gh.with?.tag_name).toBe("${{ needs.prepare.outputs.tag }}");
		expect(gh.with?.target_commitish).toBe("${{ needs.prepare.outputs.sha }}");
		expect(gh.with?.files).toBe("dist/*");
	});
});

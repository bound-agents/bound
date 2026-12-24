import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

interface Step {
	name?: string;
	uses?: string;
	run?: string;
	if?: string;
	env?: Record<string, string>;
	with?: Record<string, string>;
	"timeout-minutes"?: number;
}

interface Job {
	name: string;
	"runs-on": string;
	needs?: string;
	env?: Record<string, string>;
	strategy?: {
		"fail-fast": boolean;
		matrix: { include: { shard: string; packages: string }[] };
	};
	steps: Step[];
}

const root = join(import.meta.dir, "../..");
const { jobs } = Bun.YAML.parse(await Bun.file(join(root, ".github/workflows/ci.yml")).text()) as {
	jobs: Record<string, Job>;
};
const setup = jobs["windows-test-setup"];
const probes = jobs["windows-test-probes"];
const units = jobs["windows-test"];
const step = (job: Job, name: string) => job.steps.find((s) => s.name === name);

// Run this independently in Lint, so dropping a shard cannot drop the guard.
const expected = readdirSync(join(root, "packages"), { withFileTypes: true })
	.filter(
		(entry) =>
			entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")),
	)
	.map((entry) => entry.name);
expected.push("scripts");

test("every workspace package and the root scripts suite are assigned to exactly one Windows shard", () => {
	const shards = units.strategy?.matrix.include ?? [];
	expect(shards.length).toBeGreaterThan(1);
	expect(new Set(shards.map(({ shard }) => shard)).size).toBe(shards.length);
	expect(shards.flatMap(({ packages }) => packages.trim().split(/\s+/)).sort()).toEqual(
		expected.sort(),
	);
	expect(units.env?.TEST_PACKAGES).toBe("${{ matrix.packages }}");
	expect(step(units, "Unit tests")?.run).toContain("for pkg in $TEST_PACKAGES; do");
	expect(units.strategy?.["fail-fast"]).toBe(false);
});

describe("Windows CI setup and shard contract", () => {
	test("runs the Windows-only gates once, and the query probe once per OS", () => {
		expect(probes["runs-on"]).toBe("windows-2022");
		expect(units["runs-on"]).toBe("windows-2022");
		expect(probes.strategy).toBeUndefined();
		for (const name of [
			"Mandatory Windows AppContainer lowbox oracle",
			"Windows installer integration (PowerShell 5.1)",
			"Smoke-test compiled query worker on Windows",
		]) {
			expect(step(probes, name)?.run).toBeTruthy();
			expect(
				Object.values(jobs)
					.flatMap((job) => job.steps)
					.filter((s) => s.name === name),
			).toHaveLength(1);
		}
		const oracle = step(probes, "Mandatory Windows AppContainer lowbox oracle");
		expect(oracle?.run).toBe(
			"bun test packages/less/src/__tests__/windows-lowbox-oracle.test.ts --timeout 30000",
		);
		const helper = "${{ github.workspace }}\\dist\\bound-lowbox.exe";
		expect(oracle?.env?.BOUND_LOWBOX_HELPER).toBe(helper);
		expect(units.env?.BOUND_LOWBOX_HELPER).toBe(helper);
		expect(step(jobs.test, "Smoke-test compiled query worker")?.run).toBeTruthy();
		expect(step(units, "Unit tests")?.run).toBe(step(jobs.test, "Unit tests")?.run);
		expect(step(units, "Unit tests")?.run).toContain(
			"--path-ignore-patterns='**/windows-lowbox-oracle.test.ts'",
		);
	});

	test("restores the runtime produced by setup and publishes unique shard diagnostics", () => {
		expect(setup.env?.BOUND_WINDOWS_CI_RUNTIME).toBe("build");
		expect(setup["runs-on"]).toBe("windows-2022");
		expect(setup.strategy).toBeUndefined();
		const upload = step(setup, "Upload Windows test runtime");
		expect(upload?.with?.name).toBe("windows-test-runtime");
		expect(upload?.with?.path?.trim().split(/\s+/)).toEqual([
			"dist/bound-lowbox.exe",
			"dist/bound-service.exe",
			"dist/ci-tree-sitter-kotlin.node",
		]);
		for (const job of [units, probes]) {
			expect(job.needs).toBe("windows-test-setup");
			expect(job.env?.BOUND_WINDOWS_CI_RUNTIME).toBe("restore");
			const download = step(job, "Download Windows test runtime");
			const install = step(job, "Install dependencies");
			expect(download?.with?.name).toBe(upload?.with?.name);
			expect(download?.with?.path).toBe("dist");
			if (!download || !install) throw new Error(`Missing restore or install step in ${job.name}`);
			expect(job.steps.indexOf(download)).toBeLessThan(job.steps.indexOf(install));
		}
		expect(step(units, "Unit tests")?.["timeout-minutes"]).toBe(30);
		for (const name of ["Test summary", "Upload test results"]) {
			expect(step(units, name)?.if).toBe("${{ !cancelled() }}");
		}
		expect(step(units, "Upload test results")?.with?.name).toContain("matrix.shard");
	});
});

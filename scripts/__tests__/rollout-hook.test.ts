import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeDockerState } from "./fixtures/fake-docker";

// Runs the `upgrade.sh` published in the container guide against a fake
// `docker` CLI, so the documented script itself is what gets tested.

const root = join(import.meta.dir, "../..");
const guide = readFileSync(
	join(root, "packages/docs/src/content/docs/operations/run-in-container.md"),
	"utf8",
);
const fakeDocker = join(import.meta.dir, "fixtures/fake-docker.ts");

const BASE = "ghcr.io/bound-agents/bound";
const DERIVED = "bound-rollout";

/** The documented upgrade.sh, with the list indentation removed. */
function documentedScript(): string {
	const start = guide.indexOf("Create `/srv/bound/upgrade.sh`");
	expect(start).toBeGreaterThan(-1);
	const match = /```bash\n([\s\S]*?)\n\s*```/.exec(guide.slice(start));
	if (match?.[1] === undefined) throw new Error("upgrade.sh block not found");
	return match[1]
		.split("\n")
		.map((line) => line.replace(/^ {3}/, ""))
		.join("\n");
}

type Mutation = (script: string) => string;

/** Replaces one guard in the script, failing if the guard text is gone. */
function mutation(from: string, to: string): Mutation {
	return (script) => {
		if (!script.includes(from)) throw new Error(`guard not found in upgrade.sh: ${from}`);
		return script.replace(from, to);
	};
}

/** Each deletion guard removed on its own. */
const WITHOUT = {
	containerImages: mutation(' || contains "$protected" "$id"', ""),
	activeImage: mutation('if [ "$active" != "$NEW_IMAGE" ]; then', "if false; then"),
	unknownRollback: mutation('if [ -z "$ROLLBACK_IMAGE" ]; then', "if false; then"),
};

interface Run {
	code: number;
	stderr: string;
}

interface Harness {
	dir: string;
	state: () => FakeDockerState;
	setState: (s: FakeDockerState) => void;
	upgrade: (version: string) => Run;
	outcome: () => { version: string; ok: boolean; error?: string };
	owned: () => string[];
	cleanupLog: () => string;
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(
	opts: { direct?: boolean; keep?: string; mutate?: Mutation; set?: Record<string, string> } = {},
): Harness {
	const dir = mkdtempSync(join(tmpdir(), "rollout-hook-"));
	dirs.push(dir);
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(dir, "data"), { recursive: true });
	writeFileSync(
		join(bin, "docker"),
		`#!/bin/sh\nexec "${process.execPath}" "${fakeDocker}" "$@"\n`,
	);
	writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
	chmodSync(join(bin, "docker"), 0o755);
	chmodSync(join(bin, "sleep"), 0o755);
	if (Bun.which("timeout") === null) {
		// macOS has no timeout(1); the hook's images (BusyBox, coreutils) do.
		writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift\nexec "$@"\n');
		chmodSync(join(bin, "timeout"), 0o755);
	}

	let script = documentedScript().replaceAll("/srv/bound", dir);
	script = script.replace(/^HEALTH_TIMEOUT=300$/m, "HEALTH_TIMEOUT=4");
	if (opts.direct)
		script = script.replace(/^IMAGE_REPO="bound-rollout"$/m, 'IMAGE_REPO="$BASE_REPO"');
	if (opts.keep) script = script.replace(/^KEEP_IMAGES=""$/m, `KEEP_IMAGES="${opts.keep}"`);
	for (const [key, value] of Object.entries(opts.set ?? {}))
		script = script.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`);
	if (opts.mutate) script = opts.mutate(script);
	const scriptPath = join(dir, "upgrade.sh");
	writeFileSync(scriptPath, script);

	const repo = opts.direct ? BASE : DERIVED;
	const statePath = join(dir, "docker-state.json");
	const versions = ["0.0.1", "0.0.2", "0.0.3", "0.0.4", "0.0.5", "0.0.6", "0.0.7", "0.0.8"];
	const initial: FakeDockerState = {
		images: {
			[`${BASE}:0.0.1`]: "sha256:base1",
			[`${repo}:0.0.1`]: "sha256:running1",
			"postgres:16": "sha256:postgres",
		},
		containers: {
			bound: {
				id: "c-bound",
				ref: `${repo}:0.0.1`,
				imageId: "sha256:running1",
				version: "0.0.1",
				status: "running",
			},
		},
		composeRepo: repo,
		baseRepo: BASE,
		registry: versions.map((v) => `${BASE}:${v}`),
		healthy: versions.slice(0, 5),
		logs: {
			"0.0.6": [
				"\u001b[31m[bound] starting 0.0.6\u001b[0m",
				'error: disk I/O error, open "/app/logs/bound.log"',
				"    at createLogger (/app/src/logger.ts:40:11)",
				"    at main (/app/src/start.ts:12:3)",
				"",
			].join("\n"),
		},
		rmFail: [],
		calls: [],
		nextId: 0,
	};
	writeFileSync(statePath, JSON.stringify(initial));
	const outcomePath = join(dir, "data/rollout-outcome.json");

	return {
		dir,
		state: () => JSON.parse(readFileSync(statePath, "utf8")) as FakeDockerState,
		setState: (s) => writeFileSync(statePath, JSON.stringify(s)),
		upgrade: (version) => {
			// Bound deletes the outcome file once it has read it.
			rmSync(outcomePath, { recursive: true, force: true });
			const proc = Bun.spawnSync(["sh", scriptPath], {
				env: {
					PATH: `${bin}:${process.env.PATH ?? ""}`,
					FAKE_DOCKER_STATE: statePath,
					BOUND_ROLLOUT_VERSION: version,
					BOUND_ROLLOUT_TAG: `v${version}`,
					BOUND_ROLLOUT_OUTCOME_FILE: outcomePath,
				},
			});
			return { code: proc.exitCode, stderr: proc.stderr.toString() };
		},
		outcome: () => JSON.parse(readFileSync(outcomePath, "utf8")),
		owned: () =>
			readFileSync(join(dir, "rollout/owned-images"), "utf8")
				.split("\n")
				.filter((l) => l !== ""),
		cleanupLog: () => readFileSync(join(dir, "rollout/cleanup.log"), "utf8"),
	};
}

/** A healthy upgrade whose cleanup deleted or kept everything without a failed removal. */
function upgradeOk(h: Harness, version: string): void {
	const run = h.upgrade(version);
	expect(run.code).toBe(0);
	expect(run.stderr).toBe("");
	expect(h.outcome()).toEqual({ version, ok: true });
	expect(h.cleanupLog()).not.toContain("failed:");
}

/** The outcome error of an upgrade that must fail and roll back. */
function failedUpgrade(h: Harness, version: string): string {
	expect(h.upgrade(version).code).toBe(0);
	const outcome = h.outcome();
	expect(outcome.ok).toBe(false);
	expect(outcome.version).toBe(version);
	return outcome.error ?? "";
}

function boundImages(s: FakeDockerState): string[] {
	return Object.keys(s.images)
		.filter((r) => r.startsWith(`${BASE}:`) || r.startsWith(`${DERIVED}:`))
		.sort();
}

function expectNoForceOrPrune(s: FakeDockerState): void {
	for (const call of s.calls) {
		expect(call).not.toMatch(/prune/);
		if (call.startsWith("image rm")) expect(call).not.toMatch(/(^| )(-f|--force)( |$)/);
	}
}

// Each scenario has one guard as the only thing keeping an image, and reports
// whether that image survived.

/** A stopped container uses an otherwise obsolete owned image that also carries an unrelated tag. */
function containerImageKept(mutate?: Mutation): boolean {
	const h = harness({ mutate });
	const s = h.state();
	// With another tag on the image, `docker image rm` would untag it instead of refusing.
	s.images["example/debug:1"] = "sha256:base1";
	s.containers.debug = {
		id: "c-debug",
		ref: "example/debug:1",
		imageId: "sha256:base1",
		version: "0.0.1",
		status: "exited",
	};
	h.setState(s);
	for (const version of ["0.0.2", "0.0.3"]) {
		expect(h.upgrade(version).code).toBe(0);
		expect(h.outcome()).toEqual({ version, ok: true });
	}
	return h.state().images[`${BASE}:0.0.1`] !== undefined;
}

/** The service was pointed at another image, so the healthy container is not the one deployed. */
function imagesKeptForUnexpectedActive(mutate?: Mutation): boolean {
	const h = harness({ mutate });
	for (const version of ["0.0.2", "0.0.3"]) {
		expect(h.upgrade(version).code).toBe(0);
		expect(h.outcome()).toEqual({ version, ok: true });
	}
	const s = h.state();
	s.composeRepo = "example/other";
	h.setState(s);
	expect(h.upgrade("0.0.4").code).toBe(0);
	const after = h.state();
	return (
		after.images[`${DERIVED}:0.0.2`] !== undefined && after.images[`${BASE}:0.0.2`] !== undefined
	);
}

/** No container ran before the upgrade, and owned-images already lists older releases. */
function imagesKeptForUnknownRollback(mutate?: Mutation): boolean {
	const h = harness({ mutate });
	const s = h.state();
	delete s.containers.bound;
	h.setState(s);
	mkdirSync(join(h.dir, "rollout"), { recursive: true });
	writeFileSync(join(h.dir, "rollout/owned-images"), `${DERIVED}:0.0.1\n${BASE}:0.0.1\n`);
	expect(h.upgrade("0.0.2").code).toBe(0);
	expect(h.outcome()).toEqual({ version: "0.0.2", ok: true });
	const after = h.state();
	return (
		after.images[`${DERIVED}:0.0.1`] !== undefined && after.images[`${BASE}:0.0.1`] !== undefined
	);
}

describe.skipIf(process.platform === "win32" || Bun.which("sh") === null)(
	"documented rollout hook upgrade.sh",
	() => {
		test("repeated derived-image upgrades keep rollback, pins, container images and unrelated images", () => {
			const h = harness({ keep: `${DERIVED}:0.0.2` });
			let s = h.state();
			// A stopped container still uses the 0.0.1 base image.
			s.containers.debug = {
				id: "c-debug",
				ref: `${BASE}:0.0.1`,
				imageId: "sha256:base1",
				version: "0.0.1",
				status: "exited",
			};
			h.setState(s);

			for (const version of ["0.0.2", "0.0.3", "0.0.4", "0.0.5"]) {
				upgradeOk(h, version);
				expect(boundImages(h.state()).length).toBeLessThanOrEqual(6);
			}

			s = h.state();
			expect(boundImages(s)).toEqual(
				[
					`${BASE}:0.0.1`,
					`${BASE}:0.0.4`,
					`${BASE}:0.0.5`,
					`${DERIVED}:0.0.2`,
					`${DERIVED}:0.0.4`,
					`${DERIVED}:0.0.5`,
				].sort(),
			);
			expect(s.images["postgres:16"]).toBe("sha256:postgres");
			expect(s.containers.bound?.ref).toBe(`${DERIVED}:0.0.5`);
			expect(h.cleanupLog()).toContain(`removed: ${DERIVED}:0.0.3`);
			expect(h.owned()).not.toContain(`${DERIVED}:0.0.3`);
			expectNoForceOrPrune(s);
		}, 120_000);

		test("repeated direct-pull upgrades keep only the active and previous releases", () => {
			const h = harness({ direct: true });
			for (const version of ["0.0.2", "0.0.3", "0.0.4", "0.0.5"]) upgradeOk(h, version);
			const s = h.state();
			expect(boundImages(s)).toEqual([`${BASE}:0.0.4`, `${BASE}:0.0.5`]);
			expect(s.images["postgres:16"]).toBe("sha256:postgres");
			expectNoForceOrPrune(s);
		}, 120_000);

		test("rerunning the hook for the deployed version keeps the older rollback release", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			upgradeOk(h, "0.0.3");
			upgradeOk(h, "0.0.3");
			expect(boundImages(h.state())).toEqual(
				[`${BASE}:0.0.2`, `${BASE}:0.0.3`, `${DERIVED}:0.0.2`, `${DERIVED}:0.0.3`].sort(),
			);
			upgradeOk(h, "0.0.4");
			expect(boundImages(h.state())).toEqual(
				[`${BASE}:0.0.3`, `${BASE}:0.0.4`, `${DERIVED}:0.0.3`, `${DERIVED}:0.0.4`].sort(),
			);
		}, 120_000);

		test("a failed upgrade keeps every image, rolls back, and reports the error message", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			upgradeOk(h, "0.0.3");
			const before = boundImages(h.state());
			const logBefore = h.cleanupLog();

			const error = failedUpgrade(h, "0.0.6");
			expect(error).toContain(`new container ${DERIVED}:0.0.6 failed healthcheck`);
			expect(error).toContain("health=unhealthy");
			expect(error).not.toContain("at createLogger");
			expect(error).not.toContain("\u001b");
			expect(error).toContain('error: disk I/O error, open "/app/logs/bound.log"');
			const s = h.state();
			expect(s.containers.bound?.ref).toBe(`${DERIVED}:0.0.3`);
			for (const ref of before) expect(s.images[ref]).toBeDefined();
			expect(h.cleanupLog()).toBe(logBefore);

			// The next healthy upgrade cleans up after the failed one.
			upgradeOk(h, "0.0.4");
			expect(boundImages(h.state())).toEqual(
				[`${BASE}:0.0.3`, `${BASE}:0.0.4`, `${DERIVED}:0.0.3`, `${DERIVED}:0.0.4`].sort(),
			);
		}, 120_000);

		test("a failed outcome keeps the newest log text and the container state", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const s = h.state();
			s.logs["0.0.6"] = `${"x".repeat(2500)}\nerror: the real failure\n`;
			s.logs["0.0.7"] = [
				...Array.from(
					{ length: 7 },
					(_, i) =>
						`{"level":30,"time":1766880000000,"pid":1,"hostname":"bound","msg":"${`step ${i} `.repeat(30)}"}`,
				),
				"error: the newest failure",
			].join("\n");
			s.logs["0.0.8"] = `error: ${"y".repeat(3000)} the end of one long line\n`;
			h.setState(s);

			for (const [version, newest] of [
				["0.0.6", "error: the real failure"],
				["0.0.7", "error: the newest failure"],
				["0.0.8", "the end of one long line"],
			] as const) {
				const error = failedUpgrade(h, version);
				expect(error).toContain(newest);
				expect(error).toContain(`new container ${DERIVED}:${version} failed healthcheck`);
				expect(error).toContain("status=restarting");
				expect(error).toContain("health=unhealthy");
				expect(error.length).toBeLessThanOrEqual(2000);
				expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
			}
		}, 120_000);

		test("credentials in URLs are hidden from the failure text", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const s = h.state();
			s.logs["0.0.6"] = "error: fetch https://bot:s3cret-token@registry.example/v2/bound failed\n";
			h.setState(s);
			const error = failedUpgrade(h, "0.0.6");
			expect(error).toContain("https://***@registry.example/v2/bound");
			expect(error).not.toContain("s3cret");
		}, 120_000);

		test("a failed upgrade saves the container's full log, keeping the newest five", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const logs = join(h.dir, "rollout/failed-logs");
			mkdirSync(logs, { recursive: true });
			for (let i = 0; i < 6; i++) {
				const file = join(logs, `old-${i}.log`);
				writeFileSync(file, "old");
				const when = new Date(Date.UTC(2020, 0, 1 + i));
				utimesSync(file, when, when);
			}

			const error = failedUpgrade(h, "0.0.6");
			const files = readdirSync(logs).sort();
			expect(files.length).toBe(5);
			expect(files).not.toContain("old-0.log");
			expect(files).not.toContain("old-1.log");
			const saved = files.filter((f) => f.startsWith("0.0.6-"));
			expect(saved.length).toBe(1);
			const path = join(logs, saved[0] ?? "");
			// The saved log is complete, stack frames included.
			expect(readFileSync(path, "utf8")).toContain("at createLogger");
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(statSync(logs).mode & 0o777).toBe(0o700);
			expect(error).toContain(`full log in ${path}`);
			expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
		}, 120_000);

		test("a failure to save the container log does not block the rollback", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			writeFileSync(join(h.dir, "rollout/failed-logs"), "not a directory");
			const error = failedUpgrade(h, "0.0.6");
			expect(error).toContain("could not save its full log");
			expect(error).toContain("error: disk I/O error");
			expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
		}, 120_000);

		test("a cleanup failure is reported without changing a successful outcome", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const s = h.state();
			s.rmFail = [`${DERIVED}:0.0.1`];
			h.setState(s);

			const run = h.upgrade("0.0.3");
			expect(run.code).toBe(0);
			expect(run.stderr).toContain("image cleanup failed");
			expect(h.outcome()).toEqual({ version: "0.0.3", ok: true });
			expect(h.cleanupLog()).toContain(`failed: ${DERIVED}:0.0.1: `);
			expect(h.cleanupLog()).toContain("simulated failure");
			expect(h.cleanupLog()).toContain(`removed: ${BASE}:0.0.1`);
			expect(h.owned()).toContain(`${DERIVED}:0.0.1`);
		}, 120_000);

		test("an empty version or an untagged entry never disables cleanup", () => {
			const h = harness();
			const run = h.upgrade("");
			expect(run.code).toBe(0);
			expect(h.outcome().ok).toBe(false);
			expect(h.owned()).toEqual([]);
			expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.1`);

			// `docker image ls` lists a tagless image as `repo:<none>`.
			writeFileSync(
				join(h.dir, "rollout/owned-images"),
				`${DERIVED}:<none>\n${BASE}:<none>\n${DERIVED}:\n\n`,
			);
			upgradeOk(h, "0.0.2");
			upgradeOk(h, "0.0.3");
			expect(h.cleanupLog()).toContain(`removed: ${DERIVED}:0.0.1`);
			expect(h.owned().filter((ref) => ref.includes("<none>") || ref.endsWith(":"))).toEqual([]);
		}, 120_000);

		test("cleanup is skipped when ownership is ambiguous", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			writeFileSync(join(h.dir, "rollout/owned-images"), `${h.owned().join("\n")}\npostgres:16\n`);
			const before = boundImages(h.state());

			expect(h.upgrade("0.0.3").code).toBe(0);
			expect(h.outcome()).toEqual({ version: "0.0.3", ok: true });
			expect(h.cleanupLog()).toContain("skipped:");
			const s = h.state();
			for (const ref of before) expect(s.images[ref]).toBeDefined();
			expect(s.images["postgres:16"]).toBe("sha256:postgres");
		}, 120_000);

		test("the first run with no earlier container removes nothing", () => {
			const h = harness();
			const s = h.state();
			delete s.containers.bound;
			h.setState(s);
			upgradeOk(h, "0.0.2");
			expect(h.cleanupLog()).toContain("skipped: the image before this upgrade is unknown");
			expect(existsSync(join(h.dir, "rollout/owned-images"))).toBe(true);
			expect(h.state().images[`${DERIVED}:0.0.1`]).toBeDefined();
		}, 120_000);

		test("the outcome is written before the full log is saved", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const error = failedUpgrade(h, "0.0.6");
			expect(h.state().fullLogSawOutcome).toEqual([true]);
			expect(error).toContain("full log in ");
			expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
		}, 120_000);

		test("the saved log keeps only the newest LOG_MAX_KB", () => {
			const h = harness({ set: { LOG_MAX_KB: "64" } });
			upgradeOk(h, "0.0.2");
			const s = h.state();
			s.logs["0.0.6"] = `${"info: a crash-looping line\n".repeat(12_000)}error: the real failure\n`;
			h.setState(s);
			failedUpgrade(h, "0.0.6");
			const logs = join(h.dir, "rollout/failed-logs");
			const [saved] = readdirSync(logs);
			const text = readFileSync(join(logs, saved ?? ""), "utf8");
			expect(text.length).toBeLessThanOrEqual(64 * 1024);
			expect(text.endsWith("error: the real failure\n")).toBe(true);
		}, 120_000);

		test("low free space skips saving the log and the rollback goes ahead", () => {
			const h = harness({ set: { LOG_MIN_FREE_KB: "999999999999" } });
			upgradeOk(h, "0.0.2");
			const error = failedUpgrade(h, "0.0.6");
			expect(error).toContain("could not save its full log");
			expect(error).toContain("error: disk I/O error");
			const logs = join(h.dir, "rollout/failed-logs");
			expect(existsSync(logs) ? readdirSync(logs) : []).toEqual([]);
			expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
		}, 120_000);

		test("a state directory that cannot be created skips cleanup and still reports the outcome", () => {
			const h = harness();
			writeFileSync(join(h.dir, "rollout"), "not a directory");
			const run = h.upgrade("0.0.2");
			expect(run.code).toBe(0);
			expect(run.stderr).toContain("image cleanup skipped");
			expect(h.outcome()).toEqual({ version: "0.0.2", ok: true });
			expect(h.state().images[`${DERIVED}:0.0.1`]).toBeDefined();
		}, 120_000);

		test.skipIf(process.getuid?.() === 0)(
			"an unwritable state directory keeps owned-images, reports it, and a later run cleans up",
			() => {
				const h = harness();
				upgradeOk(h, "0.0.2");
				const state = join(h.dir, "rollout");
				const owned = h.owned();
				const rollback = readFileSync(join(state, "rollback-image"), "utf8");
				const before = boundImages(h.state());
				chmodSync(state, 0o555);
				try {
					const run = h.upgrade("0.0.3");
					expect(run.code).toBe(0);
					expect(run.stderr).toContain(`image cleanup skipped: cannot write to ${state}`);
					expect(h.outcome()).toEqual({ version: "0.0.3", ok: true });
					expect(h.owned()).toEqual(owned);
					expect(readFileSync(join(state, "rollback-image"), "utf8")).toBe(rollback);
					const s = h.state();
					for (const ref of before) expect(s.images[ref]).toBeDefined();
				} finally {
					chmodSync(state, 0o755);
				}
				upgradeOk(h, "0.0.4");
				expect(h.state().images[`${DERIVED}:0.0.1`]).toBeUndefined();
				expect(h.state().images[`${DERIVED}:0.0.2`]).toBeUndefined();
				expect(h.owned()).not.toContain(`${DERIVED}:0.0.1`);
			},
			120_000,
		);

		test("a failed owned-images update keeps the old list and is reported", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			const block = join(h.dir, "rollout/owned-images.tmp");
			const s = h.state();
			// The first removal makes the replacement file impossible to write.
			s.blockOnRm = block;
			h.setState(s);
			const run = h.upgrade("0.0.3");
			expect(run.code).toBe(0);
			expect(run.stderr).toContain("image cleanup failed");
			expect(h.outcome()).toEqual({ version: "0.0.3", ok: true });
			expect(h.cleanupLog()).toContain("could not update");
			expect(h.owned()).toContain(`${DERIVED}:0.0.1`);
			expect(h.owned()).toContain(`${DERIVED}:0.0.3`);

			rmSync(block, { recursive: true, force: true });
			const after = h.state();
			delete after.blockOnRm;
			h.setState(after);
			upgradeOk(h, "0.0.4");
			expect(h.owned()).not.toContain(`${DERIVED}:0.0.1`);
			expect(h.state().images[`${DERIVED}:0.0.2`]).toBeUndefined();
		}, 120_000);

		test.skipIf(process.getuid?.() === 0)(
			"an outcome that cannot be written leaves no file and the rollback goes ahead",
			() => {
				const h = harness();
				upgradeOk(h, "0.0.2");
				const data = join(h.dir, "data");
				rmSync(join(data, "rollout-outcome.json"));
				chmodSync(data, 0o555);
				try {
					const run = h.upgrade("0.0.6");
					expect(run.code).toBe(0);
					expect(run.stderr).toContain("could not write the rollout outcome");
					expect(readdirSync(data)).toEqual([]);
				} finally {
					chmodSync(data, 0o755);
				}
				expect(h.state().containers.bound?.ref).toBe(`${DERIVED}:0.0.2`);
			},
			120_000,
		);

		test("a rollback-image record for another deployment is ignored", () => {
			const h = harness();
			upgradeOk(h, "0.0.2");
			upgradeOk(h, "0.0.3");
			writeFileSync(join(h.dir, "rollout/rollback-image"), `${DERIVED}:0.0.9 ${DERIVED}:0.0.1\n`);
			upgradeOk(h, "0.0.3");
			expect(h.cleanupLog()).toContain("skipped: the image before this upgrade is unknown");
			expect(h.state().images[`${DERIVED}:0.0.2`]).toBeDefined();
		}, 120_000);

		describe("each deletion guard is the only thing keeping an image", () => {
			test("images used by containers", () => {
				expect(containerImageKept()).toBe(true);
				expect(containerImageKept(WITHOUT.containerImages)).toBe(false);
			}, 120_000);

			test("the active image check", () => {
				expect(imagesKeptForUnexpectedActive()).toBe(true);
				expect(imagesKeptForUnexpectedActive(WITHOUT.activeImage)).toBe(false);
			}, 120_000);

			test("the unknown rollback image check", () => {
				expect(imagesKeptForUnknownRollback()).toBe(true);
				expect(imagesKeptForUnknownRollback(WITHOUT.unknownRollback)).toBe(false);
			}, 120_000);
		});
	},
);

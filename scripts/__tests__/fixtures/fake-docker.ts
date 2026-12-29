/**
 * A stand-in `docker` CLI for the rollout hook test. It implements the
 * commands the documented `upgrade.sh` runs and keeps its state in the JSON
 * file named by `FAKE_DOCKER_STATE`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

interface FakeContainer {
	id: string;
	ref: string;
	imageId: string;
	version: string;
	status: string;
}

export interface FakeDockerState {
	/** Local image references and their image IDs. */
	images: Record<string, string>;
	containers: Record<string, FakeContainer>;
	/** Repository the compose service's `image:` uses. */
	composeRepo: string;
	/** Repository of the published image (the derived build's base). */
	baseRepo: string;
	/** References the registry can serve. */
	registry: string[];
	/** Versions whose container becomes healthy. */
	healthy: string[];
	/** Container log output per version. */
	logs: Record<string, string>;
	/** References whose removal fails. */
	rmFail: string[];
	calls: string[];
	/** For each full `docker logs` (no `--tail`), whether the outcome file existed then. */
	fullLogSawOutcome?: boolean[];
	/** A directory to create when an image removal succeeds. */
	blockOnRm?: string;
	nextId: number;
}

function newId(s: FakeDockerState): string {
	s.nextId += 1;
	return `sha256:${s.nextId.toString(16).padStart(64, "0")}`;
}

function fail(message: string): number {
	process.stderr.write(`${message}\n`);
	return 1;
}

function splitArgs(args: string[]): { format: string; targets: string[] } {
	let format = "";
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg.startsWith("--format=")) format = arg.slice("--format=".length);
		else if (arg === "--format") {
			i += 1;
			format = args[i] ?? "";
		} else if (!arg.startsWith("-")) targets.push(arg);
	}
	return { format, targets };
}

function render(format: string, fields: Record<string, string>): string {
	return format
		.replace(/\{\{if \.State\.Health\}\}|\{\{end\}\}/g, "")
		.replace(/\{\{\s*(\.[A-Za-z.]+)\s*\}\}/g, (_, key: string) => fields[key] ?? "<no value>");
}

function findContainer(s: FakeDockerState, target: string): FakeContainer | undefined {
	return s.containers[target] ?? Object.values(s.containers).find((c) => c.id === target);
}

function inspect(s: FakeDockerState, args: string[]): number {
	const { format, targets } = splitArgs(args);
	let code = 0;
	for (const target of targets) {
		const c = findContainer(s, target);
		if (c === undefined) {
			code = fail(`Error: No such object: ${target}`);
			continue;
		}
		const health = s.healthy.includes(c.version) ? "healthy" : "unhealthy";
		const fields = {
			".Config.Image": c.ref,
			".Image": c.imageId,
			".State.Status": c.status,
			".State.ExitCode": c.status === "running" ? "0" : "1",
			".State.Health.Status": health,
		};
		process.stdout.write(`${render(format, fields)}\n`);
	}
	return code;
}

function imageInspect(s: FakeDockerState, args: string[]): number {
	const { format, targets } = splitArgs(args);
	let code = 0;
	for (const ref of targets) {
		const id = s.images[ref];
		if (id === undefined) code = fail(`Error: No such image: ${ref}`);
		else process.stdout.write(`${render(format, { ".Id": id })}\n`);
	}
	return code;
}

function imageRm(s: FakeDockerState, args: string[]): number {
	if (args.some((a) => a === "-f" || a === "--force")) return fail("fake docker: forced removal");
	let code = 0;
	for (const ref of args.filter((a) => !a.startsWith("-"))) {
		const id = s.images[ref];
		if (s.rmFail.includes(ref))
			code = fail(`Error response from daemon: simulated failure: ${ref}`);
		else if (id === undefined) code = fail(`Error: No such image: ${ref}`);
		else {
			const otherTags = Object.entries(s.images).filter(([r, i]) => i === id && r !== ref);
			const user = Object.values(s.containers).find((c) => c.imageId === id);
			if (otherTags.length === 0 && user !== undefined) {
				code = fail(
					`Error response from daemon: conflict: unable to remove repository reference "${ref}" (must force) - container ${user.id} is using its referenced image`,
				);
			} else {
				delete s.images[ref];
				if (s.blockOnRm !== undefined) mkdirSync(s.blockOnRm, { recursive: true });
				process.stdout.write(`Untagged: ${ref}\n`);
			}
		}
	}
	return code;
}

function pull(s: FakeDockerState, ref: string): number {
	if (!s.registry.includes(ref))
		return fail(`Error response from daemon: manifest unknown: ${ref}`);
	s.images[ref] ??= newId(s);
	return 0;
}

function build(s: FakeDockerState, version: string, refresh: boolean): number {
	const base = `${s.baseRepo}:${version}`;
	if (refresh || s.images[base] === undefined) {
		const code = pull(s, base);
		if (code !== 0) return code;
	}
	if (s.composeRepo !== s.baseRepo) s.images[`${s.composeRepo}:${version}`] = newId(s);
	return 0;
}
function compose(s: FakeDockerState, args: string[]): number {
	const version = process.env.BOUND_VERSION ?? "latest";
	const ref = `${s.composeRepo}:${version}`;
	if (args.includes("build")) return build(s, version, args.includes("--pull"));
	if (args.includes("pull")) return pull(s, ref);
	if (!args.includes("up")) return fail(`fake docker: unsupported compose ${args.join(" ")}`);
	if (s.images[ref] === undefined) {
		const code = s.composeRepo === s.baseRepo ? pull(s, ref) : build(s, version, false);
		if (code !== 0) return code;
	}
	const imageId = s.images[ref] ?? "";
	s.containers.bound = {
		id: s.containers.bound?.id ?? newId(s),
		ref,
		imageId,
		version,
		status: s.healthy.includes(version) ? "running" : "restarting",
	};
	return 0;
}

function run(s: FakeDockerState, argv: string[]): number {
	const [command = "", ...rest] = argv;
	switch (command) {
		case "inspect":
			return inspect(s, rest);
		case "image":
			if (rest[0] === "inspect") return imageInspect(s, rest.slice(1));
			if (rest[0] === "rm") return imageRm(s, rest.slice(1));
			return fail(`fake docker: unsupported image ${rest[0] ?? ""}`);
		case "ps":
			for (const c of Object.values(s.containers)) process.stdout.write(`${c.id}\n`);
			return 0;
		case "logs": {
			const c = findContainer(s, rest[rest.length - 1] ?? "");
			if (c === undefined) return fail("Error: No such container");
			if (!rest.includes("--tail")) {
				const outcome = process.env.BOUND_ROLLOUT_OUTCOME_FILE ?? "";
				s.fullLogSawOutcome = [...(s.fullLogSawOutcome ?? []), existsSync(outcome)];
			}
			process.stdout.write(s.logs[c.version] ?? "");
			return 0;
		}
		case "pull":
			return pull(s, rest[0] ?? "");
		case "compose":
			return compose(s, rest);
		default:
			return fail(`fake docker: unsupported command ${command}`);
	}
}

if (import.meta.main) {
	const statePath = process.env.FAKE_DOCKER_STATE ?? "";
	const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeDockerState;
	const argv = process.argv.slice(2);
	state.calls.push(argv.join(" "));
	const code = run(state, argv);
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	process.exitCode = code;
}

// From the worktree root: bun packages/less/scripts/bench-query-pane.tsx

import { heapStats } from "bun:jsc";
import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { Message } from "@bound/shared";
import { formatQueryTsv, QUERY_RESULT_METADATA_KEY } from "@bound/shared/query-result";

const width = 120;
const height = 40;
const rounds = 5;
const scrollSteps = 32;
const workloads = {
	control: { rows: 16, cols: 3, multiline: false },
	narrow: { rows: 1000, cols: 3, multiline: false },
	wide: { rows: 1000, cols: 48, multiline: false },
	multiline: { rows: 1000, cols: 3, multiline: true },
};
type Workload = keyof typeof workloads;

class TerminalInput extends PassThrough {
	readonly isTTY = true;
	setRawMode() {
		return this;
	}
}

class TerminalOutput extends Writable {
	readonly isTTY = true;
	readonly columns = width;
	readonly rows = height;
	onFrame?: (text: string) => void;

	override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
		this.onFrame?.(chunk.toString());
		done();
	}

	until(check: (frame: string) => boolean, action: () => void) {
		return new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.onFrame = undefined;
				reject(new Error("Expected query pane frame was not written"));
			}, 15_000);
			this.onFrame = (text) => {
				const now = performance.now();
				if (!check(stripVTControlCharacters(text))) return;
				clearTimeout(timer);
				this.onFrame = undefined;
				resolve(now);
			};
			try {
				action();
			} catch (error) {
				clearTimeout(timer);
				this.onFrame = undefined;
				reject(error);
			}
		});
	}
}

function fixture(workload: Workload): Message {
	const { rows, cols, multiline } = workloads[workload];
	const names = Array.from({ length: cols }, (_, c) => `c${c}`);
	const data = Array.from({ length: rows }, (_, r) =>
		names.map((_, c) => {
			if (c === 0) return r;
			if (c === cols - 1) {
				return multiline ? `first ${r}\n\tsecond ${r}\n\nlast ${r}` : `last ${r}`;
			}
			return c % 4 === 1 ? null : c % 4 === 2 ? "7" : c;
		}),
	);
	const { text, metadata } = formatQueryTsv(names, data, rows === 1000 ? { rowCap: rows } : {});
	if (Buffer.byteLength(text) >= 256 * 1024) throw new Error("Fixture exceeds tool-result cap");
	return {
		id: "bench-result",
		thread_id: "bench",
		role: "tool_result",
		content: `${text}\n\n[duration: 0.010s]`,
		model_id: null,
		tool_name: "bench-call",
		created_at: "2026-12-23T00:00:00Z",
		modified_at: null,
		host_origin: "bench",
		deleted: 0,
		exit_code: 0,
		metadata: JSON.stringify({ [QUERY_RESULT_METADATA_KEY]: metadata }),
	};
}

function cpuMs(start: NodeJS.CpuUsage) {
	const { user, system } = process.cpuUsage(start);
	return (user + system) / 1000;
}

const mib = (bytes: number) => bytes / (1024 * 1024);

async function sample(workload: Workload) {
	// Resolve Chalk's color support before importing Ink, as for a truecolor TTY.
	process.env.FORCE_COLOR = "3";
	const { Text, render } = await import("ink");
	const { ToolResultInspectorOverlay } =
		await import("../src/tui/components/ToolResultInspectorOverlay");
	const message = fixture(workload);
	const stdin = new TerminalInput();
	const stdout = new TerminalOutput();
	const stderr = new TerminalOutput();
	const app = render(<Text>Transcript</Text>, {
		stdin,
		stdout,
		stderr,
		interactive: true,
		concurrent: false,
		incrementalRendering: false,
		isScreenReaderEnabled: false,
		patchConsole: false,
		exitOnCtrlC: false,
		maxFps: 1000,
		kittyKeyboard: { mode: "disabled" },
	});
	try {
		await app.waitUntilRenderFlush();
		Bun.gc(true);
		const baselineRss = process.memoryUsage.rss();
		const baselineHeap = heapStats().heapSize;
		// Node/Bun resourceUsage reports high-water RSS in KiB.
		const baselinePeak = process.resourceUsage().maxRSS / 1024;
		const openCpu = process.cpuUsage();
		const openStart = performance.now();
		const openEnd = await stdout.until(
			(frame) => frame.includes(`row 1 of ${workloads[workload].rows}`),
			() =>
				app.rerender(
					<ToolResultInspectorOverlay
						message={message}
						target={{ kind: "truncated", text: message.content }}
						toolName="query"
						width={width}
						height={height}
						onClose={() => {}}
						loadOffload={async () => ({ status: "missing", reason: "unused" })}
					/>,
				),
		);
		const openCpuMs = cpuMs(openCpu);
		const openRss = process.memoryUsage.rss();
		const openHeap = heapStats().heapSize;
		const peakRssDelta = process.resourceUsage().maxRSS / 1024 - baselinePeak;
		const scrollMs = [];
		const scrollCpu = process.cpuUsage();
		for (let i = 0; i < scrollSteps; i++) {
			const down = i % 2 === 0;
			const start = performance.now();
			const end = await stdout.until(
				(frame) => frame.includes(down ? "2–31 of " : "1–30 of "),
				() => stdin.write(down ? "j" : "k"),
			);
			scrollMs.push(end - start);
		}
		const scrollCpuMs = cpuMs(scrollCpu) / scrollSteps;
		await stdout.until(
			(frame) => frame.includes(`last ${workloads[workload].rows - 1}`),
			() => stdin.write("G"),
		);
		return {
			"open ms": openEnd - openStart,
			"open CPU ms": openCpuMs,
			"scroll p50 ms": percentile(scrollMs, 0.5),
			"scroll p95 ms": percentile(scrollMs, 0.95),
			"scroll CPU ms/key": scrollCpuMs,
			"heap Δ MiB": mib(openHeap - baselineHeap),
			"RSS Δ MiB": mib(openRss - baselineRss),
			"peak RSS Δ MiB": peakRssDelta,
		};
	} finally {
		app.unmount();
		await app.waitUntilExit();
		stdin.destroy();
		stdout.destroy();
		stderr.destroy();
	}
}

function percentile(values: number[], fraction: number) {
	return values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}

type Sample = Awaited<ReturnType<typeof sample>>;
const cases = Object.keys(workloads) as Workload[];
const child = process.argv[2];
if (child !== undefined) {
	if (!cases.includes(child as Workload)) throw new Error(`Unknown workload: ${child}`);
	console.log(JSON.stringify(await sample(child as Workload)));
} else {
	// Each sample has an independent heap/RSS baseline. Cycle case order each round.
	const samples = new Map(cases.map((name) => [name, [] as Sample[]]));
	for (let round = 0; round < rounds; round++) {
		for (let i = 0; i < cases.length; i++) {
			const name = cases[(round + i) % cases.length];
			const result = Bun.spawnSync([process.execPath, import.meta.path, name]);
			if (!result.success) throw new Error(`${name}: ${result.stderr.toString()}`);
			samples.get(name)?.push(JSON.parse(result.stdout.toString()) as Sample);
		}
	}
	console.log(
		`Bun ${Bun.version} · ${process.platform}/${process.arch} · ${width}×${height} · ${rounds} runs per case · ${scrollSteps} keys per run`,
	);
	console.table(
		cases.map((name) => {
			const runs = samples.get(name) ?? [];
			const keys = Object.keys(runs[0]) as (keyof Sample)[];
			return {
				workload: name,
				...Object.fromEntries(
					keys.map((key) => [
						key,
						percentile(
							runs.map((run) => run[key]),
							0.5,
						).toFixed(2),
					]),
				),
			};
		}),
	);
}

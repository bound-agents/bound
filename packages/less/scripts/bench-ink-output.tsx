// From the worktree root: bun packages/less/scripts/bench-ink-output.tsx --help
import { PassThrough, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { memo } from "react";

const { values } = parseArgs({
	options: {
		frames: { type: "string", default: "120" },
		warmup: { type: "string", default: "40" },
		rounds: { type: "string", default: "5" },
		"stock-only": { type: "boolean" },
		help: { type: "boolean" },
	},
});

if (values.help) {
	console.log(`Usage: bun packages/less/scripts/bench-ink-output.tsx [options]
  --frames N     measured frames per workload per round (default 120)
  --warmup N     unmeasured updates before each sample (default 40)
  --rounds N     paired rounds per workload (default 5)
  --stock-only  run stock Ink only`);
	process.exit(0);
}

function count(name: "frames" | "warmup" | "rounds") {
	const n = Number(values[name]);
	if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
	return n;
}

const frames = count("frames");
const warmup = count("warmup");
const rounds = count("rounds");
const rows = 48;
const columns = 144;
const visibleRows = rows - 2;
const historyLength = 128;
const scrollExtent = historyLength - visibleRows;
const glyphs = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const history = Array.from({ length: historyLength }, (_, i) => ({
	id: String(i).padStart(4, "0"),
	kind: i % 3 === 0 ? "tool" : "chat",
	body: `東京 → 新宿  café / cafe\u0301  🧑🏽‍💻  🇯🇵   ${i} ${
		[
			"render complete · transcript viewport",
			"waiting for input · ウィンドウ",
			"read package metadata · 結合文字",
		][i % 3]
	}`,
}));

// Chalk resolves its default color level at import time, even with a fake TTY.
process.env.FORCE_COLOR = "3";
const { Box, Text, render } = await import("ink");
const installInkOutputCache = values["stock-only"]
	? undefined
	: (await import("../src/tui/util/ink-output-cache")).installInkOutputCache;

const Row = memo(function Row({ row }: { row: (typeof history)[number] }) {
	const tool = row.kind === "tool";
	return (
		<Box height={1} flexShrink={0}>
			<Text dimColor>{row.id} </Text>
			<Text bold color={tool ? "yellow" : "cyan"}>
				{row.kind}{" "}
			</Text>
			<Text color={tool ? "#fab387" : "#cdd6f4"} wrap="truncate-end">
				{row.body}
			</Text>
		</Box>
	);
});

const Viewport = memo(function Viewport({ offset }: { offset: number }) {
	return (
		<Box height={visibleRows} flexShrink={0} flexDirection="column">
			{history.slice(offset, offset + visibleRows).map((row) => (
				<Row key={row.id} row={row} />
			))}
		</Box>
	);
});

const Spinner = memo(function Spinner({ tick }: { tick: number }) {
	return (
		<Text color="green" bold>
			{glyphs[tick % glyphs.length]} Running tool
		</Text>
	);
});

type Workload = "spinner" | "scroll";
type Variant = "stock" | "cached";

function frame(workload: Workload, step: number) {
	// Scroll one row at a time in both directions, retaining keyed overlapping rows.
	const offset =
		workload === "scroll" ? scrollExtent - Math.abs((step % (2 * scrollExtent)) - scrollExtent) : 0;
	return (
		<Box height={rows} width={columns} flexDirection="column">
			<Text inverse> Boundless · Conversation </Text>
			<Viewport offset={offset} />
			<Spinner tick={workload === "spinner" ? step : 0} />
		</Box>
	);
}

class TerminalOutput extends Writable {
	readonly isTTY = true;
	readonly columns = columns;
	readonly rows = rows;
	chunks: string[] = [];

	constructor() {
		super({ decodeStrings: false });
	}

	override _write(
		chunk: string | Buffer,
		_encoding: BufferEncoding,
		done: (error?: Error | null) => void,
	) {
		if (chunk.length > 0) this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
		done();
	}

	take() {
		const chunks = this.chunks;
		this.chunks = [];
		return chunks;
	}
}

async function sample(workload: Workload, variant: Variant) {
	const stdout = new TerminalOutput();
	const stdin = new PassThrough();
	const stderr = new TerminalOutput();
	const uninstall = variant === "cached" ? installInkOutputCache?.() : undefined;
	let instance: ReturnType<typeof render> | undefined;
	let rendered = 0;
	let inkMs = 0;
	const writes: string[][] = [];
	try {
		instance = render(frame(workload, 0), {
			stdin,
			stdout,
			stderr,
			interactive: true,
			debug: false,
			incrementalRendering: true,
			concurrent: false,
			isScreenReaderEnabled: false,
			patchConsole: false,
			exitOnCtrlC: false,
			maxFps: 15,
			kittyKeyboard: { mode: "disabled" },
			onRender: ({ renderTime }) => {
				rendered++;
				inkMs += renderTime;
			},
		});
		await instance.waitUntilRenderFlush();
		const initial = stdout.take();
		const initialText = initial.join("");
		if (
			!initialText.includes("\u001b[7m") ||
			!initialText.includes("🧑🏽‍💻") ||
			!initialText.includes("cafe\u0301")
		) {
			throw new Error("Initial frame did not contain the expected styled Unicode output");
		}
		writes.push(initial);

		const mounted = instance;
		async function update(step: number) {
			const before = rendered;
			mounted.rerender(frame(workload, step));
			// Drain the real interactive renderer, including both throttles, rather
			// than sleep at the UI's FPS or let several updates coalesce.
			await mounted.waitUntilRenderFlush();
			const chunks = stdout.take();
			if (rendered !== before + 1 || chunks.length === 0) {
				throw new Error(
					`${workload}/${variant} step ${step}: expected one render with terminal output, got ${rendered - before} renders and ${chunks.length} writes`,
				);
			}
			writes.push(chunks);
		}

		for (let step = 1; step <= warmup; step++) await update(step);
		inkMs = 0;
		const startCpu = process.cpuUsage();
		const startWall = performance.now();
		for (let step = warmup + 1; step <= warmup + frames; step++) await update(step);
		const wallMs = performance.now() - startWall;
		const cpu = process.cpuUsage(startCpu);
		const measuredInkMs = inkMs;

		// Encode and compare outside the timed interval. Keep frame boundaries so
		// a missing or shifted frame cannot be hidden by an equal final screen.
		const output = writes.map((chunks) => Buffer.from(chunks.join("")));
		const bytes = output.slice(warmup + 1).reduce((sum, bytes) => sum + bytes.length, 0);
		return { output, bytes, wallMs, inkMs: measuredInkMs, cpuMs: (cpu.user + cpu.system) / 1_000 };
	} finally {
		try {
			instance?.unmount();
			await instance?.waitUntilExit();
		} finally {
			uninstall?.();
			stdin.destroy();
			stdout.destroy();
			stderr.destroy();
		}
	}
}

type Sample = Awaited<ReturnType<typeof sample>>;

function assertParity(workload: Workload, round: number, stock: Buffer[], cached: Buffer[]) {
	if (stock.length !== cached.length) {
		throw new Error(`${workload} round ${round}: captured frame counts differ`);
	}
	for (const [step, expected] of stock.entries()) {
		const actual = cached[step];
		if (!actual || !expected.equals(actual)) {
			throw new Error(
				`${workload} round ${round}, step ${step}: stdout differs (stock ${expected.length} B, cached ${actual?.length ?? "missing"} B)`,
			);
		}
	}
}

function median(numbers: number[]) {
	const sorted = numbers.sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

type Metrics = Omit<Sample, "output">;

function summarize(workload: Workload, variant: Variant, samples: Metrics[]) {
	const perFrame = (field: "bytes" | "wallMs" | "cpuMs" | "inkMs") =>
		median(samples.map((s) => s[field] / frames));
	return {
		workload,
		variant,
		"wall ms/frame": perFrame("wallMs").toFixed(3),
		"CPU ms/frame": perFrame("cpuMs").toFixed(3),
		"Ink render ms/frame": perFrame("inkMs").toFixed(3),
		"stdout B/frame": perFrame("bytes").toFixed(1),
	};
}

const results = [];
for (const workload of ["spinner", "scroll"] as const) {
	const stock: Metrics[] = [];
	const cached: Metrics[] = [];
	for (let round = 1; round <= rounds; round++) {
		// Alternate order to reduce systematic JIT/temperature bias in either variant.
		let candidate =
			installInkOutputCache && round % 2 === 0 ? await sample(workload, "cached") : undefined;
		const { output: stockOutput, ...stockMetrics } = await sample(workload, "stock");
		stock.push(stockMetrics);
		if (installInkOutputCache) {
			candidate ??= await sample(workload, "cached");
			const { output: cachedOutput, ...cachedMetrics } = candidate;
			assertParity(workload, round, stockOutput, cachedOutput);
			cached.push(cachedMetrics);
		}
	}
	results.push(summarize(workload, "stock", stock));
	if (cached.length > 0) results.push(summarize(workload, "cached", cached));
}

console.log(
	`Bun ${Bun.version} · ${process.platform}/${process.arch} · ${columns}×${rows} · ${rounds} rounds × (${warmup} warmup + ${frames} measured frames) per workload/variant`,
);
console.log(
	"Median per-round averages. Wall and process CPU include reconciliation, rendering, and flushing to a fake terminal; no FPS sleeps or terminal emulator.",
);
console.table(results);
console.log(
	installInkOutputCache
		? "Parity PASS: exact ANSI/UTF-8 stdout for initial, warmup, and measured frames."
		: "Stock only: cache parity not checked.",
);

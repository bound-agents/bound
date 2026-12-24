// FORCE_COLOR=3 bun packages/less/scripts/bench-chat-view.tsx
// Real-time spinner-only comparison. No server, terminal emulator or production clock changes.
import { prewarmHighlighter } from "@bound/shared/syntax";
import instances from "../node_modules/ink/build/instances.js";
import { mountTerminal, tick } from "../src/__tests__/ink-terminal-harness";
import { messageFixture } from "../src/__tests__/tui-message-fixtures";
import { createFrameClock, sharedSpinnerClock } from "../src/tui/util/frame-clock";
import { installInkOutputCache } from "../src/tui/util/ink-output-cache";
import { BOUNDLESS_INK_RENDER_OPTIONS } from "../src/tui/util/ink-render-options";
import { ChatView, type ChatViewProps } from "../src/tui/views/ChatView";

const cards = Number(process.env.CARDS ?? 1);
if (!Number.isInteger(cards) || cards < 1 || cards > 5) throw Error("CARDS must be 1–5");
const noop = () => {};
const messages = Array.from({ length: 80 }, (_, i) =>
	messageFixture({
		id: `m${i}`,
		role: i % 2 ? "assistant" : "user",
		content: `message number ${i} ${"lorem ipsum dolor sit amet ".repeat(4)}`,
		created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
	}),
);
const original = { ...sharedSpinnerClock };
async function sample(intervalMs: number, mode: "stock" | "base" | "clip") {
	const clock = createFrameClock({ intervalMs });
	Object.assign(sharedSpinnerClock, clock);
	const restore = mode === "stock" ? noop : installInkOutputCache({ clip: mode === "clip" });
	const props: ChatViewProps = {
		client: null,
		threadId: "t1",
		model: "gpt-4",
		connectionState: "connected",
		cwd: "/work",
		commitHash: "test-sha",
		messages,
		inFlightTools: new Map(
			Array.from(
				{ length: cards },
				(_, i) =>
					[
						`c${i}`,
						{
							toolName: "boundless_bash",
							startTime: Date.now(),
							args: { command: `bun test ${i}` },
							stdout: "line 1\nline 2\nline 3",
						},
					] as const,
			),
		),
		mcpServerCount: 0,
		bannerMessage: null,
		bannerType: null,
		ctrlCHint: null,
		isProcessing: true,
		onModelChange: noop,
		onModelPicker: noop,
		onAttachThread: noop,
		onMcpView: noop,
		onInspect: noop,
		onClear: noop,
		onBannerDismiss: noop,
		onSendMessage: () => true,
	};
	const view = mountTerminal(<ChatView {...props} />, {
		rows: 54,
		columns: 175,
		debug: false,
		inkOptions: { ...BOUNDLESS_INK_RENDER_OPTIONS, interactive: true },
	});
	try {
		await tick(1100);
		const initial = Bun.stripANSI(view.stdout.writes.join(""));
		if (!initial.includes("line 3")) throw Error(initial.slice(-800));
		// Ink invokes onComputeLayout in resetAfterCommit even if it throttles output.
		const instance = instances.get(view.stdout as unknown as NodeJS.WriteStream) as unknown as {
			rootNode: { onComputeLayout: () => void };
		};
		const root = instance.rootNode;
		const layout = root.onComputeLayout;
		let layouts = 0;
		root.onComputeLayout = () => {
			layouts++;
			layout.call(root);
		};
		view.stdout.writes.length = 0;
		const start = performance.now(),
			frame = clock.current(),
			cpu = process.cpuUsage();
		await tick(4000);
		const { user, system } = process.cpuUsage(cpu),
			seconds = (performance.now() - start) / 1000;
		const ticks = clock.current() - frame;
		const writes = view.stdout.writes;
		const glyphs = writes.map((w) => w.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/gu) ?? []).filter((g) => g.length);
		const paints = glyphs.length;
		if (!paints || !ticks || !layouts || !glyphs.some((g) => g.length >= cards))
			throw Error(`missing updates: ${ticks} ticks, ${layouts} layouts, ${paints} paints`);
		return {
			intervalMs,
			mode,
			cards,
			layouts,
			glyphs: glyphs.flat().length,
			ticks,
			paints,
			seconds,
			ms: (user + system) / 1000,
			bytes: writes.reduce((n, w) => n + Buffer.byteLength(w), 0),
		};
	} finally {
		view.unmount();
		await tick(100);
		restore();
		Object.assign(sharedSpinnerClock, original);
	}
}
await prewarmHighlighter();
const samples = [];
const intervals = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [250, 125, 80, 64];
const modes = process.env.PROBE ? (["base"] as const) : (["base", "clip", "stock"] as const);
for (let round = 0; round < (process.env.PROBE ? 1 : 3); round++)
	for (const interval of intervals)
		for (const mode of [...modes.slice(round), ...modes.slice(0, round)]) {
			const result = await sample(interval, mode);
			samples.push(result);
			console.log(JSON.stringify(result));
		}
for (const interval of intervals)
	for (const mode of modes) {
		const group = samples.filter((s) => s.intervalMs === interval && s.mode === mode);
		const sum = (key: "ticks" | "paints" | "seconds" | "ms" | "bytes" | "layouts" | "glyphs") =>
			group.reduce((n, s) => n + s[key], 0);
		console.log(
			`${interval}ms ${cards} cards ${mode}: ${sum("layouts")} layouts, ${sum("glyphs")} glyphs, ${sum("paints")}/${sum("ticks")} paints/ticks, ${(sum("paints") / sum("seconds")).toFixed(2)} Hz, ${(sum("ms") / sum("seconds")).toFixed(2)} CPU ms/s, ${(sum("ms") / sum("paints")).toFixed(3)} CPU ms/paint, ${(sum("bytes") / sum("paints")).toFixed(1)} B/paint`,
		);
	}

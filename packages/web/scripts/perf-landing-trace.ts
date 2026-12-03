#!/usr/bin/env bun
/**
 * Landing-page perf trace harness (#257-A).
 *
 * Boots the web server in-process against a seeded in-memory DB
 * (`seedPerfDb`), drives headless Chromium through Playwright with CDP CPU
 * throttling, and prints a JSON report covering:
 *
 *  - initial load: long tasks over `--long-task-ms` (default 200 ms) from
 *    navigation until the thread list has rendered and the main thread has
 *    gone quiet;
 *  - thread-list scroll: per-frame intervals over `--frame-ms` (default 50 ms)
 *    and long tasks observed while scrolling `.thread-list` top to bottom.
 *
 * Prerequisites: the web bundle must be built (`bun run --cwd packages/web
 * build`, same as the e2e suite) and Playwright's Chromium installed
 * (`bunx playwright install chromium`).
 *
 * Usage:
 *   bun packages/web/scripts/perf-landing-trace.ts [--threads 2000]
 *     [--memories 5000] [--edges 2500] [--cpu-throttle 4] [--port 3124]
 *     [--long-task-ms 200] [--frame-ms 50] [--out report.json] [--headed]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppContext } from "@bound/core";
import { BOUND_NAMESPACE, deterministicUUID, TypedEventEmitter } from "@bound/shared";
import { chromium } from "@playwright/test";
import { createWebServer } from "../src/index";
import { SEED_PERF_DEFAULTS, seedPerfDb } from "./seed-perf-db";

interface TraceArgs {
	threads: number;
	memories: number;
	edges: number;
	cpuThrottle: number;
	port: number;
	longTaskMs: number;
	frameMs: number;
	out: string | null;
	headed: boolean;
}

export function parseTraceArgs(argv: string[]): TraceArgs {
	const args: TraceArgs = {
		threads: SEED_PERF_DEFAULTS.threadCount,
		memories: SEED_PERF_DEFAULTS.memoryCount,
		edges: SEED_PERF_DEFAULTS.edgeCount,
		cpuThrottle: 4,
		port: Number(process.env.E2E_PORT ?? 3124),
		longTaskMs: 200,
		frameMs: 50,
		out: null,
		headed: false,
	};
	const numeric: Record<string, keyof TraceArgs> = {
		"--threads": "threads",
		"--memories": "memories",
		"--edges": "edges",
		"--cpu-throttle": "cpuThrottle",
		"--port": "port",
		"--long-task-ms": "longTaskMs",
		"--frame-ms": "frameMs",
	};
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i] as string;
		if (flag === "--headed") {
			args.headed = true;
			continue;
		}
		if (flag === "--out") {
			args.out = argv[++i] ?? null;
			continue;
		}
		const key = numeric[flag];
		if (!key) throw new Error(`unknown flag ${flag}`);
		const value = Number(argv[++i]);
		if (!Number.isFinite(value)) throw new Error(`${flag} needs a numeric value`);
		(args as unknown as Record<string, number>)[key] = value;
	}
	return args;
}

interface LongTask {
	startTime: number;
	duration: number;
}

/** Installed before any page script runs; buffers long tasks into window. */
const OBSERVER_INIT = `
	window.__perf = { longTasks: [] };
	try {
		new PerformanceObserver((list) => {
			for (const e of list.getEntries()) {
				window.__perf.longTasks.push({ startTime: e.startTime, duration: e.duration });
			}
		}).observe({ type: "longtask", buffered: true });
	} catch {}
`;

function summarize(values: number[]) {
	if (values.length === 0) return { count: 0, max: 0, p50: 0, p95: 0, total: 0 };
	const sorted = [...values].sort((a, b) => a - b);
	const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
	const round = (n: number) => Math.round(n * 10) / 10;
	return {
		count: values.length,
		max: round(sorted[sorted.length - 1] ?? 0),
		p50: round(at(0.5)),
		p95: round(at(0.95)),
		total: round(values.reduce((a, b) => a + b, 0)),
	};
}

async function main(): Promise<void> {
	const args = parseTraceArgs(process.argv.slice(2));

	const configDir = join(tmpdir(), `bound-perf-${Date.now()}`);
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		join(configDir, "allowlist.json"),
		JSON.stringify({
			default_web_user: "test-user",
			users: { "test-user": { display_name: "Test User" } },
		}),
	);
	writeFileSync(
		join(configDir, "model_backends.json"),
		JSON.stringify({
			backends: [
				{
					id: "test-model",
					provider: "openai-compatible",
					model: "test",
					base_url: "http://localhost:11434/v1",
					api_key: "test",
					context_window: 4096,
				},
			],
			default: "test-model",
		}),
	);

	const ctx = await createAppContext(configDir, ":memory:");
	const seedStarted = performance.now();
	const seed = seedPerfDb(ctx.db, {
		threadCount: args.threads,
		memoryCount: args.memories,
		edgeCount: args.edges,
		siteId: ctx.siteId,
	});
	const seedMs = Math.round(performance.now() - seedStarted);

	const webServer = await createWebServer(ctx.db, new TypedEventEmitter(), {
		port: args.port,
		host: "127.0.0.1",
		operatorUserId: deterministicUUID(BOUND_NAMESPACE, "test-user"),
	});
	await webServer.start();
	const baseUrl = `http://127.0.0.1:${args.port}`;

	const browser = await chromium.launch({ headless: !args.headed });
	try {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const page = await context.newPage();
		await page.addInitScript(OBSERVER_INIT);
		const cdp = await context.newCDPSession(page);
		await cdp.send("Emulation.setCPUThrottlingRate", { rate: args.cpuThrottle });
		await cdp.send("Performance.enable");

		// ---- Initial load ----
		const navStarted = performance.now();
		await page.goto(baseUrl, { waitUntil: "load" });
		await page.waitForSelector(".thread-list .thread-card", { timeout: 120_000 });
		const firstThreadCardMs = Math.round(performance.now() - navStarted);
		// Let the main thread settle (deferred renders, memory graph fetch).
		await page.evaluate(
			() =>
				new Promise<void>((resolve) => {
					let quietSince = performance.now();
					let last = performance.now();
					const tick = (now: number) => {
						if (now - last > 50) quietSince = now;
						last = now;
						if (now - quietSince > 1000) resolve();
						else requestAnimationFrame(tick);
					};
					requestAnimationFrame(tick);
					setTimeout(resolve, 15_000);
				}),
		);
		const loadLongTasks = (await page.evaluate(
			() => (window as unknown as { __perf: { longTasks: LongTask[] } }).__perf.longTasks,
		)) as LongTask[];
		const navTiming = await page.evaluate(() => {
			const nav = performance.getEntriesByType("navigation")[0] as
				PerformanceNavigationTiming | undefined;
			const fcp = performance.getEntriesByName("first-contentful-paint")[0];
			return {
				domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
				loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
				firstContentfulPaintMs: fcp ? Math.round(fcp.startTime) : null,
			};
		});
		const renderedCards = await page.locator(".thread-list .thread-card").count();
		const cdpMetrics = (await cdp.send("Performance.getMetrics")).metrics;
		const metric = (name: string) => cdpMetrics.find((m) => m.name === name)?.value ?? null;

		// ---- Thread-list scroll ----
		const scroll = (await page.evaluate(async () => {
			const el = document.querySelector(".thread-list") as HTMLElement | null;
			if (!el) return { frames: [] as number[], longTasks: [] as LongTask[], scrolledPx: 0 };
			const perf = (window as unknown as { __perf: { longTasks: LongTask[] } }).__perf;
			const before = perf.longTasks.length;
			const frames: number[] = [];
			el.scrollTop = 0;
			const step = Math.max(40, Math.round(el.clientHeight / 4));
			const deadline = performance.now() + 30_000;
			await new Promise<void>((resolve) => {
				let last = performance.now();
				let stalls = 0;
				const tick = (now: number) => {
					frames.push(now - last);
					last = now;
					const prev = el.scrollTop;
					el.scrollTop = prev + step;
					// Infinite-scroll pagination can grow the list; stop after the
					// scroll position has stuck at the bottom for a few frames.
					stalls = el.scrollTop === prev ? stalls + 1 : 0;
					if (stalls > 30 || now > deadline) resolve();
					else requestAnimationFrame(tick);
				};
				requestAnimationFrame(tick);
			});
			return {
				frames: frames.slice(1),
				longTasks: perf.longTasks.slice(before),
				scrolledPx: el.scrollTop,
			};
		})) as { frames: number[]; longTasks: LongTask[]; scrolledPx: number };

		const slowFrames = scroll.frames.filter((f) => f > args.frameMs);
		const report = {
			generatedAt: new Date().toISOString(),
			config: {
				cpuThrottleRate: args.cpuThrottle,
				longTaskThresholdMs: args.longTaskMs,
				frameThresholdMs: args.frameMs,
				viewport: { width: 1280, height: 800 },
			},
			seed: { ...seed, ms: seedMs },
			initialLoad: {
				firstThreadCardMs,
				...navTiming,
				renderedThreadCards: renderedCards,
				scriptDurationS: metric("ScriptDuration"),
				layoutDurationS: metric("LayoutDuration"),
				recalcStyleDurationS: metric("RecalcStyleDuration"),
				jsHeapUsedBytes: metric("JSHeapUsedSize"),
				domNodes: metric("Nodes"),
				longTasks: summarize(loadLongTasks.map((t) => t.duration)),
				longTasksOverThreshold: loadLongTasks
					.filter((t) => t.duration > args.longTaskMs)
					.map((t) => ({ startMs: Math.round(t.startTime), durationMs: Math.round(t.duration) })),
			},
			threadListScroll: {
				scrolledPx: scroll.scrolledPx,
				frames: summarize(scroll.frames),
				framesOverThreshold: slowFrames.length,
				slowFrameRatio:
					scroll.frames.length > 0
						? Math.round((slowFrames.length / scroll.frames.length) * 1000) / 1000
						: 0,
				longTasks: summarize(scroll.longTasks.map((t) => t.duration)),
				longTasksOverFrameThreshold: scroll.longTasks.filter((t) => t.duration > args.frameMs)
					.length,
			},
		};

		const json = JSON.stringify(report, null, 2);
		if (args.out) writeFileSync(args.out, `${json}\n`);
		console.log(json);
	} finally {
		await browser.close();
		await webServer.stop();
		ctx.db.close();
	}
}

if (import.meta.main) {
	main().catch((error) => {
		console.error("perf-landing-trace failed:", error);
		process.exit(1);
	});
}

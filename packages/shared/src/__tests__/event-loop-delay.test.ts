import { expect, it } from "bun:test";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { monitorDaemonEventLoopDelay } from "../event-loop-delay";

it("exports recovered loop delay in ms, resets the window, and unregisters on stop", async () => {
	const reader = new (class extends MetricReader {
		protected async onForceFlush() {}
		protected async onShutdown() {}
	})();
	const provider = new MeterProvider({ readers: [reader] });
	const stop = monitorDaemonEventLoopDelay(provider.getMeter("test"));
	const collect = async () => {
		const result = await reader.collect();
		return result.resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
	};
	try {
		expect(await collect()).toEqual([]);
		await Bun.sleep(250);
		const until = performance.now() + 450;
		while (performance.now() < until) {
			/* block the main loop */
		}
		await Bun.sleep(150);
		const [gauge] = await collect();
		if (!gauge) throw new Error("No delay metric collected");
		expect(gauge?.descriptor.name).toBe("bound.event_loop.delay");
		expect(gauge?.descriptor.unit).toBe("ms");
		const stats = Object.fromEntries(
			gauge.dataPoints.map((point) => [point.attributes.statistic, point.value]),
		);
		expect(Object.keys(stats).sort()).toEqual(["max", "mean", "min", "p50", "p99"]);
		expect(stats.max).toBeGreaterThan(400);
		expect(stats.p99).toBeGreaterThan(400);
		await Bun.sleep(250);
		const [idle] = await collect();
		const idleMax = idle?.dataPoints.find((point) => point.attributes.statistic === "max");
		expect(idleMax?.value).toBeLessThan(stats.max);
		stop();
		await Bun.sleep(250);
		// The cumulative reader retains its last gauge observations; stopping
		// the monitor must not give it any new ones.
		const [stopped] = await collect();
		const values = (metric: typeof idle) => metric?.dataPoints.map((point) => point.value);
		expect(values(stopped)).toEqual(values(idle));
	} finally {
		stop();
		await provider.shutdown();
	}
});

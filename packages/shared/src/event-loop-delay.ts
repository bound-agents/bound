import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Meter, ObservableResult } from "@opentelemetry/api";

/** Collect one native delay histogram window per OTLP collection. */
export function monitorDaemonEventLoopDelay(meter: Meter): () => void {
	const delay = monitorEventLoopDelay({ resolution: 100 });
	const gauge = meter.createObservableGauge("bound.event_loop.delay", {
		unit: "ms",
		description: "Main event loop timer delay by statistic (100 ms sampling resolution)",
	});
	const observe = (result: ObservableResult) => {
		if (!delay.count) return;
		const values = {
			min: delay.min,
			max: delay.max,
			mean: delay.mean,
			p50: delay.percentile(50),
			p99: delay.percentile(99),
		};
		delay.reset();
		for (const [statistic, ns] of Object.entries(values)) {
			result.observe(ns / 1e6, { statistic });
		}
	};
	delay.enable();
	gauge.addCallback(observe);
	return () => {
		gauge.removeCallback(observe);
		delay.disable();
	};
}

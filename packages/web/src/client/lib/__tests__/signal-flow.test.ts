import { describe, expect, it } from "bun:test";
import type {
	CheckListEntry,
	ConnectorBindingEntry,
	RssFeedListEntry,
	TaskListEntry,
	WebhookListEntry,
} from "@bound/client";
import { buildSignalFlow, signalNodeHash } from "../signal-flow";

const NOW = Date.parse("2026-12-08T10:00:00.000Z");
const RECENT = new Date(NOW - 60_000).toISOString();
const STALE = new Date(NOW - 3_600_000).toISOString();

function task(over: Partial<TaskListEntry>): TaskListEntry {
	return {
		id: "t",
		type: "cron",
		status: "pending",
		thread_id: null,
		last_run_at: null,
		...over,
	} as TaskListEntry;
}

const empty = { tasks: [], webhooks: [], rssFeeds: [], connectors: [], checks: [], nowMs: NOW };

describe("buildSignalFlow", () => {
	it("collapses every category to bounded counts with zero inputs", () => {
		const flow = buildSignalFlow(empty);
		expect(flow.sources.map((s) => s.id)).toEqual(["cron", "webhooks", "rss", "connectors"]);
		expect(flow.filters.map((f) => f.id)).toEqual(["prechecks", "direct"]);
		expect(flow.sources.every((s) => s.active === 0 && s.paused === 0 && s.pulses === 0)).toBe(
			true,
		);
		expect(flow.targets).toEqual({ threads: 0, tasks: 0 });
		expect(flow.edges).toHaveLength(7);
	});

	it("counts active/paused and recent pulses per source", () => {
		const tasks = [
			task({ id: "c1", thread_id: "th1", last_run_at: RECENT }),
			task({ id: "c2", thread_id: "th1", status: "cancelled", last_run_at: STALE }),
			task({ id: "c3", status: "running" }),
			task({ id: "w1", type: "event", thread_id: "thw", last_run_at: RECENT }),
			task({ id: "r1", type: "event", last_run_at: STALE }),
			task({ id: "k1", type: "event", last_run_at: RECENT }),
		];
		const flow = buildSignalFlow({
			...empty,
			tasks,
			webhooks: [{ id: "wh", task_id: "w1", thread_id: "thw" } as WebhookListEntry],
			rssFeeds: [{ id: "rf", task_id: "r1", thread_id: "thr" } as RssFeedListEntry],
			connectors: [
				{ id: "a", task_id: "k1", task_thread_id: "thk", task_status: "pending" },
				{ id: "b", task_id: null, task_thread_id: null, task_status: "cancelled" },
			] as ConnectorBindingEntry[],
			checks: [
				{ id: "x", task_id: "ck1", thread_id: "thc", paused: false, last_fired_at: RECENT },
				{ id: "y", task_id: "ck2", thread_id: "thc2", paused: true, last_fired_at: STALE },
			] as CheckListEntry[],
		});
		const byId = Object.fromEntries(
			[...flow.sources, ...flow.filters, flow.firing].map((n) => [n.id, n]),
		);
		expect(byId.cron).toMatchObject({ active: 2, paused: 1, pulses: 1 });
		expect(byId.webhooks).toMatchObject({ active: 1, pulses: 1 });
		expect(byId.rss).toMatchObject({ active: 1, pulses: 0 });
		expect(byId.connectors).toMatchObject({ active: 1, paused: 1, pulses: 1 });
		expect(byId.prechecks).toMatchObject({ active: 1, paused: 1, pulses: 1 });
		expect(byId.direct).toMatchObject({ pulses: 3 });
		expect(byId.firing).toMatchObject({ active: 1, pulses: 4 });
		// c1/c2 share a thread; distinct tasks across cron, drivers, and checks.
		expect(flow.targets).toEqual({ threads: 6, tasks: 8 });
		expect(flow.edges.find((e) => e.from === "prechecks")?.pulses).toBe(1);
	});

	it("ignores future and unparseable timestamps and honors windowMs", () => {
		const flow = buildSignalFlow({
			...empty,
			tasks: [
				task({ id: "a", last_run_at: new Date(NOW + 60_000).toISOString() }),
				task({ id: "b", last_run_at: "not-a-date" }),
				task({ id: "c", last_run_at: STALE }),
			],
			windowMs: 2 * 3_600_000,
		});
		expect(flow.sources[0]?.pulses).toBe(1);
	});
});

describe("signalNodeHash", () => {
	it("maps navigable nodes to their routes and leaves summary nodes non-navigable", () => {
		expect(signalNodeHash("cron")).toBe("#/timetable");
		expect(signalNodeHash("webhooks")).toBe("#/timetable/webhooks");
		expect(signalNodeHash("rss")).toBe("#/timetable/rss");
		expect(signalNodeHash("prechecks")).toBe("#/timetable/prechecks");
		expect(signalNodeHash("connectors")).toBe("#/interchanges/connectors");
		expect(signalNodeHash("direct")).toBeNull();
		expect(signalNodeHash("firing")).toBeNull();
	});
});

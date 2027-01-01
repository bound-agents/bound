import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { BOUND_TABLE_COLUMNS } from "../db-types";
import {
	createTaskRowMerge,
	isLegacyTaskRow,
	mergeLegacyTaskRows,
	mergeTaskRows,
	RUN_KEY_PARTS,
	type RunKeyPart,
	SETTINGS_KEY_PARTS,
	type SettingsKeyPart,
	TASK_FIXED_COLUMNS,
	TASK_RUN_COLUMNS,
	TASK_RUN_KEY_COLUMNS,
	TASK_SETTINGS_COLUMNS,
	TASK_SETTINGS_KEY_COLUMNS,
	type TaskRowCopy,
} from "../task-row-merge";

// Model of #1112: hosts write one task row while partitioned, with skewed clocks and
// reordered, duplicated delivery, then heal. The checks are R-ET188, R-ET204, R-ET205,
// R-ET206, plus "causal": the surviving run state is not one a later run write had seen.
// R-ET204 is read with the cancel-wins decision: no write moves a task out of cancelled or
// deleted, so a cancel or delete any host made must survive, seen or not.

type Row = TaskRowCopy;
type Merge = (stored: Row, incoming: Row) => Row;
type Kind =
	| "claim"
	| "start"
	| "refresh"
	| "finish"
	| "evict"
	| "expire"
	| "cancel"
	| "delete"
	| "restore"
	| "edit"
	| "retype"
	| "assign"
	| "reschedule";

const MIN = 60_000;
const STEP_MS = 30_000;
const STALE = 10 * MIN;
const BASE = Date.parse("2027-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(BASE + ms).toISOString();
const ms = (v: unknown) =>
	typeof v === "string" && v ? Date.parse(v) - BASE : Number.NEGATIVE_INFINITY;
const maxText = (a: unknown, b: unknown) => [String(a ?? ""), String(b ?? "")].sort()[1];

const RUN = new Set<Kind>([
	"claim",
	"start",
	"refresh",
	"finish",
	"evict",
	"expire",
	"cancel",
	"delete",
	"restore",
	"reschedule",
]);
// "assign" is advisory-events.ts setting thread_id without a claim.
const SETTINGS = new Set<Kind>(["edit", "retype", "assign", "reschedule"]);
const NEW_GEN = new Set<Kind>(["claim", "evict", "expire", "cancel", "delete", "restore"]);
// Only cancel and delete raise run_epoch. A restore tries to leave cancelled without it.
const NEW_EPOCH = new Set<Kind>(["cancel", "delete"]);
const ENDS = new Set<Kind>(["evict", "expire", "cancel", "delete"]);
const UNDER_LEASE = new Set<Kind>(["start", "refresh", "finish"]);

interface Rule {
	name: string;
	stamp(prev: Row, next: Row, kind: Kind, now: number, id: number): void;
	merge: Merge;
}

const keyed = (name: string, merge: Merge): Rule => ({
	name,
	stamp(prev, next, kind, now, id) {
		if (RUN.has(kind)) {
			next.run_modified_at = iso(Math.max(now, ms(prev.run_modified_at) + 1));
			if (NEW_GEN.has(kind)) {
				next.run_gen = Number(prev.run_gen) + 1;
				next.run_gen_key = `k${id}`; // opaque: must not encode the kind, or it would order delete over cancel by itself
			}
			if (NEW_EPOCH.has(kind)) next.run_epoch = Number(prev.run_epoch) + 1;
		}
		if (SETTINGS.has(kind))
			next.settings_modified_at = iso(Math.max(now, ms(prev.settings_modified_at) + 1));
		next.modified_at = maxText(next.settings_modified_at, next.run_modified_at);
	},
	merge,
});

// Today's updateRow stamps; refreshes use advanceStoredVersion with a 2 minute lag.
const legacyStamp = (prev: Row, next: Row, kind: Kind, now: number) => {
	const last = ms(prev.modified_at);
	next.modified_at = iso(
		kind === "refresh" ? Math.max(last + 1, now - 2 * MIN) : Math.max(now, last + 1),
	);
	if (NEW_GEN.has(kind)) next.run_gen = Number(prev.run_gen) + 1;
};
const newer = (a: unknown, b: unknown) => String(a ?? "") > String(b ?? "");
const today: Rule = {
	name: "today (whole row by modified_at)",
	stamp: legacyStamp,
	merge: (s, i) => (newer(i.modified_at, s.modified_at) ? { ...i } : s),
};
const genThenTime = (a: Row, b: Row) =>
	Number(a.run_gen) !== Number(b.run_gen)
		? Number(a.run_gen) > Number(b.run_gen)
		: newer(a.modified_at, b.modified_at);
const wholeGen: Rule = {
	name: "whole-row generation counter",
	stamp: legacyStamp,
	merge: (s, i) => (genThenTime(i, s) ? { ...i } : s),
};
const sharedStamp: Rule = {
	name: "option (a) shared modified_at",
	stamp: legacyStamp,
	merge(s, i) {
		const out = { ...s };
		if (newer(i.modified_at, s.modified_at)) for (const c of TASK_SETTINGS_COLUMNS) out[c] = i[c];
		if (genThenTime(i, s)) for (const c of [...TASK_RUN_COLUMNS, "run_gen"]) out[c] = i[c];
		out.modified_at = maxText(s.modified_at, i.modified_at);
		return out;
	},
};
const proposed = keyed("proposed", mergeTaskRows);

function mulberry(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const blank = (): Row => {
	const row: Row = { id: "t" };
	for (const c of [...TASK_SETTINGS_COLUMNS, ...TASK_RUN_COLUMNS]) row[c] = null;
	return Object.assign(row, {
		type: "cron",
		trigger_spec: "s0",
		status: "pending",
		deleted: 0,
		run_count: 0,
		consecutive_failures: 0,
		settings_modified_at: "",
		run_epoch: 0,
		run_gen: 0,
		run_gen_key: "",
		run_modified_at: "",
		modified_at: "",
	});
};
const stripKeys = (row: Row): Row => {
	const out = { ...row };
	for (const c of [...TASK_SETTINGS_KEY_COLUMNS, ...TASK_RUN_KEY_COLUMNS]) delete out[c];
	return out;
};

interface Write {
	id: number;
	kind: Kind;
	img: Row;
	knows: Set<number>;
	token: unknown;
	ends: unknown;
}

function simulate(
	rule: Rule,
	seed: number,
	steps = 200,
	skewMinutes = 10,
	restores = true,
): Set<string> {
	const r = mulberry(seed);
	const n = 3 + Math.floor(r() * 3);
	const skew = Array.from({ length: n }, () => (r() * 2 - 1) * skewMinutes * MIN);
	const hosts = Array.from({ length: n }, () => ({
		row: blank(),
		knows: new Set<number>(),
		up: true,
		downUntil: 0,
	}));
	const writes: Write[] = [];
	let queue: { src: number; dest: number; wid: number }[] = [];
	const receive = (h: number, wid: number) => {
		hosts[h].row = rule.merge(hosts[h].row, writes[wid].img);
		hosts[h].knows.add(wid);
		for (const k of writes[wid].knows) hosts[h].knows.add(k);
	};
	const write = (h: number, kind: Kind, now: number, change: (x: Row, id: number) => void) => {
		const id = writes.length;
		const prev = hosts[h].row;
		const next = { ...prev };
		change(next, id);
		if (RUN.has(kind)) next.result = `w${id}`; // provenance tags, one per group
		if (SETTINGS.has(kind)) next.payload = `w${id}`;
		rule.stamp(prev, next, kind, now, id);
		// A restore is applied through the merge like any write, and loses to the cancel it left.
		hosts[h].row = kind === "restore" ? rule.merge(prev, next) : next;
		hosts[h].knows.add(id);
		writes.push({
			id,
			kind,
			img: { ...next },
			knows: new Set(hosts[h].knows),
			token: UNDER_LEASE.has(kind) ? prev.lease_id : null,
			ends: ENDS.has(kind) ? prev.lease_id : null,
		});
		for (let d = 0; d < n; d++) if (d !== h) queue.push({ src: h, dest: d, wid: id });
	};
	const vacate = (x: Row) =>
		Object.assign(x, { claimed_by: null, claimed_at: null, lease_id: null });
	for (let t = 0; t < steps; t++) {
		for (const host of hosts) {
			if (host.up && r() < 0.015) {
				host.up = false;
				host.downUntil = t + 10 + Math.floor(r() * 40); // 5 to 25 minutes
			} else if (!host.up && t >= host.downUntil) host.up = true;
		}
		for (let i = queue.length - 1; i > 0; i--) {
			const j = Math.floor(r() * (i + 1));
			[queue[i], queue[j]] = [queue[j], queue[i]];
		}
		const rest: typeof queue = [];
		for (const m of queue) {
			if (hosts[m.src].up && hosts[m.dest].up && r() < 0.6) {
				receive(m.dest, m.wid);
				if (r() < 0.1) rest.push(m);
			} else rest.push(m);
		}
		queue = rest;
		for (let h = 0; h < n; h++) {
			const now = t * STEP_MS + skew[h];
			const row = hosts[h].row;
			const me = `h${h}`;
			if (!row.deleted && row.status !== "cancelled") {
				if (row.claimed_by === me && row.status === "claimed") {
					if (r() < 0.5)
						write(h, "start", now, (x) =>
							Object.assign(x, { status: "running", heartbeat_at: iso(now) }),
						);
				} else if (row.claimed_by === me && row.status === "running") {
					if (r() < 0.05)
						write(h, "finish", now, (x, id) => {
							vacate(x);
							x.status = "pending";
							x.run_count = Number(x.run_count) + 1;
							x.consecutive_failures = r() < 0.3 ? Number(x.consecutive_failures) + 1 : 0;
							x.last_run_at = iso(now);
							x.next_run_at = `n${id}`;
						});
					else if (r() < 0.8)
						write(h, "refresh", now, (x) => {
							x.heartbeat_at = iso(now);
						});
				} else if (row.status === "pending" && r() < 0.08) {
					write(h, "claim", now, (x, id) =>
						Object.assign(x, {
							status: "claimed",
							claimed_by: me,
							claimed_at: iso(now),
							lease_id: `c${id}`,
							heartbeat_at: iso(now),
						}),
					);
				} else if (
					row.claimed_by &&
					row.claimed_by !== me &&
					now - ms(row.heartbeat_at) > STALE &&
					r() < 0.3
				) {
					const kind = row.status === "running" ? "evict" : "expire";
					write(h, kind, now, (x) => {
						vacate(x);
						x.status = "pending";
						if (kind === "evict") x.consecutive_failures = Number(x.consecutive_failures) + 1;
					});
				}
				if (r() < 0.006)
					write(h, "cancel", now, (x) =>
						Object.assign(vacate(x), { status: "cancelled", next_run_at: null }),
					);
				else if (r() < 0.003)
					write(h, "delete", now, (x) =>
						Object.assign(vacate(x), { status: "cancelled", next_run_at: null, deleted: 1 }),
					);
			} else if (restores && r() < 0.01)
				// boundctl restore and the heal arm today: leave cancelled without raising run_epoch.
				write(h, "restore", now, (x, id) =>
					Object.assign(x, { status: "pending", deleted: 0, next_run_at: `n${id}` }),
				);
			else if (!row.deleted && r() < 0.004)
				write(h, "delete", now, (x) => {
					x.deleted = 1;
				});
			if (r() < 0.02)
				write(h, "edit", now, (x, id) => {
					x.model_hint = `e${id}`;
				});
			else if (r() < 0.01)
				write(h, "retype", now, (x, id) => {
					x.type = `t${id}`;
				});
			else if (r() * 50 < 1)
				write(h, "assign", now, (x, id) => {
					x.thread_id = `a${id}`;
				});
			else if (r() * 100 < 1)
				write(h, "reschedule", now, (x, id) =>
					Object.assign(x, { trigger_spec: `s${id}`, next_run_at: `r${id}` }),
				);
		}
	}
	const tail = [
		...queue,
		...writes.flatMap((w) => hosts.map((_, d) => ({ src: 0, dest: d, wid: w.id }))),
	];
	for (let i = tail.length - 1; i > 0; i--) {
		const j = Math.floor(r() * (i + 1));
		[tail[i], tail[j]] = [tail[j], tail[i]];
	}
	for (const m of tail) receive(m.dest, m.wid);
	const v = new Set<string>();
	if (new Set(hosts.map((h) => JSON.stringify(h.row))).size > 1) v.add("R-ET206");
	const tag = (x: unknown) => (typeof x === "string" ? Number(x.slice(1)) : -1);
	const settingsWrites = writes.filter((w) => SETTINGS.has(w.kind));
	const maximalSettings = new Set(
		settingsWrites
			.filter((e) => !settingsWrites.some((o) => o.id !== e.id && o.knows.has(e.id)))
			.map((e) => e.id),
	);
	for (const { row: f } of hosts) {
		const w = writes[tag(f.result)];
		const knows = (x: Write) => w !== undefined && (w.id === x.id || w.knows.has(x.id));
		if (w?.token && writes.some((x) => x.ends === w.token && !knows(x))) v.add("R-ET188");
		if (f.lease_id && writes.some((x) => x.ends === f.lease_id)) v.add("R-ET188");
		for (const x of writes) {
			if (x.kind === "cancel" && f.status !== "cancelled") v.add("R-ET204");
			if (x.kind === "delete" && !f.deleted) v.add("R-ET204");
		}
		const s = writes[tag(f.payload)];
		if (settingsWrites.length === 0 ? f.payload !== null : !maximalSettings.has(tag(f.payload)))
			v.add("R-ET205");
		// The settings group is kept whole: thread_id comes from the same write as payload.
		if (s && f.thread_id !== s.img.thread_id) v.add("R-ET205");
		const later = (x: Write) => RUN.has(x.kind) && x.kind !== "restore" && x.id !== w?.id;
		if (w && writes.some((x) => later(x) && x.knows.has(w.id))) v.add("causal");
	}
	return v;
}

const SEEDS = 150;
const violations = (rule: Rule, seeds = SEEDS, skew = 10, restores = false) => {
	const count: Record<string, number> = {};
	for (let s = 1; s <= seeds; s++)
		for (const x of simulate(rule, s, 200, skew, restores)) count[x] = (count[x] ?? 0) + 1;
	return count;
};

// Arbitrary copies of one row, in small domains so that every key part ties often.
const stamp = fc.constantFrom(
	"2027-01-01T00:00:00.000Z",
	"2027-01-01T00:00:00.001Z",
	"2027-01-01T00:05:00.000Z",
);
const copy: fc.Arbitrary<Row> = fc
	.record({
		type: fc.constantFrom("cron", "deferred"),
		model_hint: fc.constantFrom(null, "a", "b"),
		thread_id: fc.constantFrom(null, "th1"),
		settings_modified_at: stamp,
		status: fc.constantFrom("pending", "running", "cancelled"),
		deleted: fc.constantFrom(0, 1),
		lease_id: fc.constantFrom(null, "l1", "l2"),
		next_run_at: fc.constantFrom(null, "n1"),
		run_epoch: fc.integer({ min: 0, max: 1 }),
		run_gen: fc.integer({ min: 0, max: 1 }),
		run_gen_key: fc.constantFrom("", "claim:1", "evict:2"),
		run_modified_at: stamp,
		extra: fc.constantFrom("", "2027-01-01T00:09:00.000Z"),
	})
	.map(({ extra, ...p }) => {
		const row = blank();
		Object.assign(row, p);
		// A stored modified_at may run ahead of both stamps (e.g. written by another rule).
		row.modified_at = maxText(maxText(row.settings_modified_at, row.run_modified_at), extra);
		return row;
	});
const legacyCopy: fc.Arbitrary<Row> = copy.map(stripKeys);
// A stored row written before the keys existed: SELECT * returns them as NULL.
const nullKeys = (row: Row): Row => ({
	...row,
	...Object.fromEntries(
		[...TASK_SETTINGS_KEY_COLUMNS, ...TASK_RUN_KEY_COLUMNS].map((c) => [c, null]),
	),
});
const nulledCopy: fc.Arbitrary<Row> = copy.map(nullKeys);
const mixedCopy: fc.Arbitrary<Row> = fc.oneof(copy, legacyCopy, nulledCopy);

const algebraHolds = (merge: Merge, runs = 1500, rows = mixedCopy) => {
	const result = fc.check(
		fc.property(rows, rows, rows, (a, b, c) => {
			const aa = merge(a, a);
			if (!isLegacyTaskRow(a)) expect(aa).toEqual(a);
			expect(merge(aa, a)).toEqual(aa);
			expect(merge(a, b)).toEqual(merge(b, a));
			expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
		}),
		{ seed: 1112, numRuns: runs },
	);
	return !result.failed;
};

const keyedMerge = (settingsParts: readonly SettingsKeyPart[], runParts: readonly RunKeyPart[]) =>
	createTaskRowMerge({ mode: "keyed", settingsParts, runParts });

describe("mergeTaskRows (#1112)", () => {
	test("every tasks column belongs to exactly one group", () => {
		const groups = [TASK_SETTINGS_COLUMNS, TASK_RUN_COLUMNS, TASK_FIXED_COLUMNS].flat() as string[];
		expect(new Set(groups).size).toBe(groups.length);
		const keys = [...TASK_SETTINGS_KEY_COLUMNS, ...TASK_RUN_KEY_COLUMNS] as string[];
		expect([...groups, ...keys].sort()).toEqual(Object.keys(BOUND_TABLE_COLUMNS.tasks).sort());
		expect(keys.filter((k) => groups.includes(k))).toEqual([]);
		expect(TASK_SETTINGS_COLUMNS as readonly string[]).toContain("thread_id");
	});

	test("keyed mode is idempotent, commutative and associative over keyed and legacy copies", () => {
		expect(algebraHolds(mergeTaskRows)).toBe(true);
	});

	test("keyed mode treats a legacy copy the same whichever pair it meets first", () => {
		const t1 = "2027-01-01T00:01:00.000Z";
		const t2 = "2027-01-01T00:02:00.000Z";
		const k = {
			...blank(),
			settings_modified_at: "2027-01-01T00:00:00.000Z",
			run_modified_at: "2027-01-01T00:00:00.000Z",
			modified_at: "2027-01-01T00:00:00.000Z",
		};
		const l1 = stripKeys({ ...blank(), modified_at: t2 });
		const l2 = stripKeys({ ...blank(), status: "cancelled", modified_at: t1 });
		const m = mergeTaskRows;
		expect(m(m(k, l2), l1)).toEqual(m(m(l1, l2), k));
		expect(m(m(l1, l2), k).status).toBe("cancelled");
	});

	test("modified_at never goes backwards", () => {
		fc.assert(
			fc.property(mixedCopy, mixedCopy, (a, b) => {
				const out = String(mergeTaskRows(a, b).modified_at);
				expect(out >= String(a.modified_at)).toBe(true);
				expect(out >= String(b.modified_at)).toBe(true);
			}),
			{ seed: 1112, numRuns: 1000 },
		);
	});

	test("keyed mode refuses a copy without the id, a group column or some key columns", () => {
		const full = blank();
		const without = (c: string) => {
			const out = { ...full };
			delete out[c];
			return out;
		};
		expect(() => mergeTaskRows(full, without("id"))).toThrow();
		for (const c of [...TASK_SETTINGS_COLUMNS, ...TASK_RUN_COLUMNS]) {
			expect(() => mergeTaskRows(full, without(c))).toThrow();
			expect(() => mergeTaskRows(without(c), full)).toThrow();
		}
		for (const c of [...TASK_SETTINGS_KEY_COLUMNS, ...TASK_RUN_KEY_COLUMNS])
			expect(() => mergeTaskRows(full, without(c))).toThrow();
		// null is a value, and a copy with no key columns at all is a legacy copy.
		expect(() => mergeTaskRows(full, { ...full, thread_id: null })).not.toThrow();
		expect(() => mergeTaskRows(full, stripKeys(full))).not.toThrow();
	});

	test("a stored row whose key columns are all NULL reads as a copy without keys", () => {
		const full = { ...blank(), run_gen: 1, run_modified_at: "2027-01-01T00:05:00.000Z" };
		const old = { ...blank(), status: "cancelled", modified_at: "2027-01-01T00:09:00.000Z" };
		expect(isLegacyTaskRow(nullKeys(old))).toBe(true);
		expect(mergeTaskRows(full, nullKeys(old))).toEqual(mergeTaskRows(full, stripKeys(old)));
		expect(mergeTaskRows(nullKeys(old), full)).toEqual(mergeTaskRows(stripKeys(old), full));
		// A mix of NULL and set keys is still refused.
		expect(() => mergeTaskRows(full, { ...full, run_gen: null })).toThrow();
		expect(isLegacyTaskRow({ ...full, run_gen: null })).toBe(false);
	});

	test("a non-finite number compares the same way in both directions", () => {
		const a = { ...blank(), run_epoch: Number.NaN };
		const b = { ...blank(), run_epoch: Number.NEGATIVE_INFINITY };
		const c = { ...blank(), run_epoch: 0 };
		for (const [x, y] of [
			[a, b],
			[a, c],
			[b, c],
		])
			expect(mergeTaskRows(x, y)).toEqual(mergeTaskRows(y, x));
		expect(mergeTaskRows(a, c).run_epoch).toBe(0);
	});

	test("meets R-ET188, R-ET204, R-ET205, R-ET206 and causality under partitions and 10 minute skew", () => {
		expect(violations(proposed)).toEqual({});
	});

	test("a write leaving cancelled or deleted without raising run_epoch loses (R-ET204)", () => {
		expect(violations(proposed, SEEDS, 10, true)).toEqual({});
		const cancelled = {
			...blank(),
			status: "cancelled",
			run_epoch: 1,
			run_gen: 1,
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:01:00.000Z",
			modified_at: "2027-01-01T00:01:00.000Z",
		};
		// Written by a host that saw the cancel: newer stamp and generation, same epoch.
		const restored = {
			...cancelled,
			status: "pending",
			run_gen: 2,
			run_gen_key: "k2",
			run_modified_at: "2027-01-01T00:09:00.000Z",
			modified_at: "2027-01-01T00:09:00.000Z",
		};
		expect(mergeTaskRows(cancelled, restored).status).toBe("cancelled");
		expect(mergeTaskRows(restored, cancelled).status).toBe("cancelled");
		const deleted = { ...cancelled, deleted: 1 };
		expect(mergeTaskRows(deleted, { ...restored, status: "cancelled" }).deleted).toBe(1);
	});

	test("a thread assignment racing a claim keeps both (R-ET205)", () => {
		const base = blank();
		const assigned = {
			...base,
			thread_id: "th-advisory",
			settings_modified_at: "2027-01-01T00:02:00.000Z",
			modified_at: "2027-01-01T00:02:00.000Z",
		};
		const claimed = {
			...base,
			status: "claimed",
			claimed_by: "h1",
			lease_id: "c1",
			run_gen: 1,
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:03:00.000Z",
			modified_at: "2027-01-01T00:03:00.000Z",
		};
		for (const out of [mergeTaskRows(assigned, claimed), mergeTaskRows(claimed, assigned)]) {
			expect(out.thread_id).toBe("th-advisory");
			expect(out.lease_id).toBe("c1");
		}
	});

	test("today's rule and the rejected rules fail the same model", () => {
		expect(Object.keys(violations(today))).toEqual(expect.arrayContaining(["R-ET188", "R-ET205"]));
		expect(Object.keys(violations(wholeGen))).toContain("R-ET205");
		expect(Object.keys(violations(sharedStamp))).toContain("R-ET205");
	});

	// applyLWWReducer lives in @bound/sync, which depends on @bound/core; importing it here
	// would invert the package dependency, so the rule is restated from reducers.ts.
	test("legacy mode merges exactly as today", () => {
		fc.assert(
			fc.property(legacyCopy, legacyCopy, (s, i) => {
				expect(isLegacyTaskRow(s) && isLegacyTaskRow(i)).toBe(true);
				// applyLWWReducer: keep the stored copy unless the incoming modified_at is greater.
				const expected = newer(i.modified_at, s.modified_at) ? { ...s, ...i } : s;
				expect(mergeLegacyTaskRows(s, i)).toEqual(expected);
			}),
			{ seed: 1112, numRuns: 500 },
		);
	});

	test("a mixed pair reads the old copy as epoch 0, generation 0", () => {
		const old = stripKeys({
			...blank(),
			status: "running",
			lease_id: "old",
			modified_at: "2027-01-01T01:00:00.000Z",
		});
		const keyedCopy = {
			...blank(),
			status: "cancelled",
			run_epoch: 1,
			run_gen: 1,
			run_gen_key: "cancel:1",
			run_modified_at: "2027-01-01T00:00:00.000Z",
			settings_modified_at: "2027-01-01T00:00:00.000Z",
			modified_at: "2027-01-01T00:00:00.000Z",
		};
		const merged = mergeTaskRows(old, keyedCopy);
		expect(merged.status).toBe("cancelled");
		expect(merged).toEqual(mergeTaskRows(keyedCopy, old));
		// The old copy's settings are newer by stamp and survive.
		expect(merged.settings_modified_at).toBe("2027-01-01T01:00:00.000Z");
		expect(merged.modified_at).toBe("2027-01-01T01:00:00.000Z");
	});

	const without = <T>(parts: readonly T[], part: T) => parts.filter((p) => p !== part);
	const mutants: [string, Merge][] = [
		...SETTINGS_KEY_PARTS.map((p): [string, Merge] => [
			`settings ${p}`,
			keyedMerge(without<SettingsKeyPart>(SETTINGS_KEY_PARTS, p), RUN_KEY_PARTS),
		]),
		...RUN_KEY_PARTS.map((p): [string, Merge] => [
			`run ${p}`,
			keyedMerge(SETTINGS_KEY_PARTS, without<RunKeyPart>(RUN_KEY_PARTS, p)),
		]),
	];
	// Directed trace: cancel (e1) on A; a restore on B that saw it (no epoch raise, newer
	// generation and stamp). Only `cancelled` keeps the cancel at equal epoch.
	const sameEpochCancelHolds = (merge: Merge) => {
		const at = { ...blank(), run_epoch: 1, settings_modified_at: "" };
		const cancelled = {
			...at,
			status: "cancelled",
			run_gen: 1,
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:01:00.000Z",
		};
		const restored = {
			...at,
			status: "pending",
			run_gen: 2,
			run_gen_key: "k9",
			run_modified_at: "2027-01-01T00:09:00.000Z",
		};
		restored.modified_at = restored.run_modified_at;
		cancelled.modified_at = cancelled.run_modified_at;
		return (
			merge(restored, cancelled).status === "cancelled" &&
			merge(cancelled, restored).status === "cancelled"
		);
	};
	// Directed trace: a cancel at epoch 2 against a copy from a host that saw only epoch 1 but
	// made more generations since. Only run_epoch keeps the later cancel.
	const epochHolds = (merge: Merge) => {
		const a = {
			...blank(),
			status: "cancelled",
			run_epoch: 2,
			run_gen: 1,
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:01:00.000Z",
			modified_at: "2027-01-01T00:01:00.000Z",
		};
		const b = {
			...a,
			run_epoch: 1,
			run_gen: 5,
			run_gen_key: "k5",
			result: "b",
			run_modified_at: "2027-01-01T00:09:00.000Z",
			modified_at: "2027-01-01T00:09:00.000Z",
		};
		return merge(a, b).run_epoch === 2 && merge(b, a).run_epoch === 2;
	};
	// Directed trace: a delete and a cancel made concurrently from epoch 0, the cancel with the
	// greater generation key and stamp. Only `deleted` keeps the deletion.
	const deleteHolds = (merge: Merge) => {
		const del = {
			...blank(),
			status: "cancelled",
			deleted: 1,
			run_epoch: 1,
			run_gen: 1,
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:01:00.000Z",
			modified_at: "2027-01-01T00:01:00.000Z",
		};
		const cancel = {
			...del,
			deleted: 0,
			run_gen_key: "k9",
			run_modified_at: "2027-01-01T00:09:00.000Z",
			modified_at: "2027-01-01T00:09:00.000Z",
		};
		return merge(del, cancel).deleted === 1 && merge(cancel, del).deleted === 1;
	};
	// Directed trace: lease c1 at generation 1 (key k9); an eviction makes generation 2 (key k2)
	// while the holder, its clock 10 minutes ahead, refreshes. Only run_gen ends the lease.
	const evictHolds = (merge: Merge) => {
		const refresh = {
			...blank(),
			status: "running",
			lease_id: "c1",
			run_gen: 1,
			run_gen_key: "k9",
			run_modified_at: "2027-01-01T00:15:00.000Z",
			modified_at: "2027-01-01T00:15:00.000Z",
		};
		const evict = {
			...refresh,
			status: "pending",
			lease_id: null,
			run_gen: 2,
			run_gen_key: "k2",
			run_modified_at: "2027-01-01T00:05:00.000Z",
			modified_at: "2027-01-01T00:05:00.000Z",
		};
		return merge(refresh, evict).lease_id === null && merge(evict, refresh).lease_id === null;
	};
	// Directed trace: two concurrent claims at generation 1; the loser then refreshes with a
	// later stamp. Only run_gen_key keeps the winning claim's lease.
	const claimHolds = (merge: Merge) => {
		const claim = { ...blank(), status: "claimed", run_gen: 1 };
		const a = {
			...claim,
			lease_id: "a",
			run_gen_key: "k1",
			run_modified_at: "2027-01-01T00:01:00.000Z",
			modified_at: "2027-01-01T00:01:00.000Z",
		};
		const b = {
			...claim,
			lease_id: "b",
			run_gen_key: "k9",
			run_modified_at: "2027-01-01T00:09:00.000Z",
			modified_at: "2027-01-01T00:09:00.000Z",
		};
		const aRefresh = {
			...a,
			status: "running",
			run_modified_at: "2027-01-01T00:10:00.000Z",
			modified_at: "2027-01-01T00:10:00.000Z",
		};
		return merge(merge(a, b), aRefresh).lease_id === merge(a, b).lease_id;
	};
	test("a cancel beats a restore that saw it at equal epoch, and a delete beats a cancel", () => {
		expect(sameEpochCancelHolds(mergeTaskRows)).toBe(true);
		expect(epochHolds(mergeTaskRows)).toBe(true);
		expect(deleteHolds(mergeTaskRows)).toBe(true);
		expect(evictHolds(mergeTaskRows)).toBe(true);
		expect(claimHolds(mergeTaskRows)).toBe(true);
	});

	// A mutant is caught when the algebra fails, a directed trace fails, or the model finds a
	// violation, or more failing seeds of one, that the full key does not show (restores on and off).
	const MUTANT_SEEDS = 100;
	const baseline = [false, true].map((restores) =>
		violations(proposed, MUTANT_SEEDS, 10, restores),
	);
	for (const [name, merge] of mutants) {
		test(`removing ${name} from its key breaks a property`, () => {
			const worse = [false, true].some((restores, i) =>
				Object.entries(violations(keyed(name, merge), MUTANT_SEEDS, 10, restores)).some(
					([k, c]) => c > (baseline[i][k] ?? 0),
				),
			);
			expect(
				!algebraHolds(merge, 300) ||
					!sameEpochCancelHolds(merge) ||
					!epochHolds(merge) ||
					!deleteHolds(merge) ||
					!evictHolds(merge) ||
					!claimHolds(merge) ||
					worse,
			).toBe(true);
		});
	}
});

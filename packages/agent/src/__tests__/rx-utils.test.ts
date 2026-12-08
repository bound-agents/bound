import { beforeEach, describe, expect, it } from "bun:test";
import { TypedEventEmitter } from "@bound/shared";
import { firstValueFrom, Subject, TimeoutError, toArray } from "rxjs";
import { fromAbortSignal, fromEventBus, pollUntil$ } from "../rx-utils.js";

describe("rx-utils", () => {
	describe("fromEventBus", () => {
		let emitter: TypedEventEmitter;

		beforeEach(() => {
			emitter = new TypedEventEmitter();
		});

		it("emits event data when eventBus fires the subscribed event", (done) => {
			const results: string[] = [];

			const subscription = fromEventBus(emitter, "task:triggered").subscribe({
				next: (data) => {
					results.push(data.task_id);
				},
			});

			emitter.emit("task:triggered", { task_id: "task-1", trigger: "manual" });
			emitter.emit("task:triggered", { task_id: "task-2", trigger: "manual" });

			setTimeout(() => {
				expect(results).toEqual(["task-1", "task-2"]);
				subscription.unsubscribe();
				done();
			}, 10);
		});

		it("does not emit for unrelated events", (done) => {
			const results: unknown[] = [];
			const subscription = fromEventBus(emitter, "task:triggered").subscribe({
				next: (data) => {
					results.push(data);
				},
			});

			emitter.emit("file:changed", {
				path: "/test",
				operation: "created",
			});

			emitter.emit("task:triggered", { task_id: "task-1", trigger: "manual" });

			setTimeout(() => {
				expect(results.length).toBe(1);
				expect(results[0]).toEqual({ task_id: "task-1", trigger: "manual" });
				subscription.unsubscribe();
				done();
			}, 10);
		});

		it("stops receiving after unsubscribe (verifies .off() teardown)", (done) => {
			const results: string[] = [];

			const subscription = fromEventBus(emitter, "task:triggered").subscribe({
				next: (data) => {
					results.push(data.task_id);
				},
			});

			emitter.emit("task:triggered", { task_id: "task-1", trigger: "manual" });

			subscription.unsubscribe();

			emitter.emit("task:triggered", { task_id: "task-2", trigger: "manual" });

			setTimeout(() => {
				expect(results).toEqual(["task-1"]);
				done();
			}, 10);
		});

		it("multiple subscribers each receive events independently", (done) => {
			const results1: string[] = [];
			const results2: string[] = [];

			const sub1 = fromEventBus(emitter, "task:triggered").subscribe({
				next: (data) => {
					results1.push(data.task_id);
				},
			});

			const sub2 = fromEventBus(emitter, "task:triggered").subscribe({
				next: (data) => {
					results2.push(data.task_id);
				},
			});

			emitter.emit("task:triggered", { task_id: "task-1", trigger: "manual" });
			emitter.emit("task:triggered", { task_id: "task-2", trigger: "manual" });

			setTimeout(() => {
				expect(results1).toEqual(["task-1", "task-2"]);
				expect(results2).toEqual(["task-1", "task-2"]);
				sub1.unsubscribe();
				sub2.unsubscribe();
				done();
			}, 10);
		});
	});

	describe("fromAbortSignal", () => {
		it("never emits when the signal is omitted", async () => {
			let emitted = false;
			const sub = fromAbortSignal().subscribe(() => {
				emitted = true;
			});
			await new Promise((r) => setTimeout(r, 10));
			expect(emitted).toBe(false);
			sub.unsubscribe();
		});

		it("emits once and completes immediately for an already-aborted signal", async () => {
			const controller = new AbortController();
			controller.abort();
			const values = await firstValueFrom(fromAbortSignal(controller.signal).pipe(toArray()));
			expect(values).toEqual([undefined]);
		});

		it("emits once and completes when the signal aborts later", async () => {
			const controller = new AbortController();
			const done = firstValueFrom(fromAbortSignal(controller.signal).pipe(toArray()));
			controller.abort();
			controller.abort();
			expect(await done).toEqual([undefined]);
		});

		it("removes its abort listener on unsubscribe", () => {
			const controller = new AbortController();
			let emitted = false;
			const sub = fromAbortSignal(controller.signal).subscribe(() => {
				emitted = true;
			});
			sub.unsubscribe();
			controller.abort();
			expect(emitted).toBe(false);
		});
	});

	describe("pollUntil$", () => {
		it("reads on the first tick without waiting a full poll interval", async () => {
			const start = Date.now();
			const value = await firstValueFrom(
				pollUntil$(() => "ready", { pollIntervalMs: 10_000, timeoutMs: 5_000 }),
			);
			expect(value).toBe("ready");
			expect(Date.now() - start).toBeLessThan(1_000);
		});

		it("keeps polling past null/undefined reads and emits the first value once", async () => {
			let reads = 0;
			const values = await firstValueFrom(
				pollUntil$(
					() => {
						reads++;
						if (reads === 1) return null;
						if (reads === 2) return undefined;
						return reads;
					},
					{ pollIntervalMs: 5, timeoutMs: 1_000 },
				).pipe(toArray()),
			);
			expect(values).toEqual([3]);
			expect(reads).toBe(3);
		});

		it("re-reads on wake$ emissions between poll ticks", async () => {
			const wake$ = new Subject<void>();
			let ready = false;
			const done = firstValueFrom(
				pollUntil$(() => (ready ? "woken" : null), {
					pollIntervalMs: 60_000,
					timeoutMs: 5_000,
					wake$,
				}),
			);
			await new Promise((r) => setTimeout(r, 5));
			ready = true;
			wake$.next();
			expect(await done).toBe("woken");
		});

		it("errors with TimeoutError when no value lands in time", async () => {
			await expect(
				firstValueFrom(pollUntil$(() => null, { pollIntervalMs: 5, timeoutMs: 20 })),
			).rejects.toBeInstanceOf(TimeoutError);
		});

		it("completes empty when aborted$ emits", async () => {
			const controller = new AbortController();
			const done = firstValueFrom(
				pollUntil$(() => null, {
					pollIntervalMs: 5,
					timeoutMs: 5_000,
					aborted$: fromAbortSignal(controller.signal),
				}).pipe(toArray()),
			);
			setTimeout(() => controller.abort(), 10);
			expect(await done).toEqual([]);
		});

		it("does not read at all when already aborted at subscribe", async () => {
			const controller = new AbortController();
			controller.abort();
			let reads = 0;
			const values = await firstValueFrom(
				pollUntil$(
					() => {
						reads++;
						return "x";
					},
					{ pollIntervalMs: 5, timeoutMs: 5_000, aborted$: fromAbortSignal(controller.signal) },
				).pipe(toArray()),
			);
			expect(values).toEqual([]);
			expect(reads).toBe(0);
		});

		it("propagates an error thrown by read", async () => {
			await expect(
				firstValueFrom(
					pollUntil$(
						() => {
							throw new Error("boom");
						},
						{ pollIntervalMs: 5, timeoutMs: 5_000 },
					),
				),
			).rejects.toThrow("boom");
		});
	});
});

import type { EventMap, TypedEventEmitter } from "@bound/shared";
import {
	defer,
	filter,
	fromEvent,
	map,
	merge,
	NEVER,
	Observable,
	of,
	type SchedulerLike,
	take,
	takeUntil,
	timeout,
	timer,
} from "rxjs";

export function fromEventBus<K extends keyof EventMap>(
	eventBus: TypedEventEmitter,
	event: K,
): Observable<EventMap[K]> {
	return new Observable<EventMap[K]>((subscriber) => {
		const listener = (data: EventMap[K]) => {
			subscriber.next(data);
		};
		eventBus.on(event, listener);
		return () => {
			eventBus.off(event, listener);
		};
	});
}

/**
 * Wrap an AbortSignal as an Observable that emits once and completes when the
 * signal aborts — immediately on subscribe when it is already aborted. An
 * omitted signal never emits (`NEVER`). The aborted check runs at subscribe
 * time, so a signal that aborts between construction and subscription is seen.
 */
export function fromAbortSignal(signal?: AbortSignal): Observable<void> {
	if (!signal) return NEVER;
	return defer(() =>
		signal.aborted
			? of(undefined)
			: fromEvent(signal, "abort").pipe(
					take(1),
					map(() => undefined),
				),
	);
}

export interface PollUntilOptions {
	/** Re-read cadence. The first read fires on timer(0). */
	pollIntervalMs: number;
	/** If set, error with rxjs `TimeoutError` when no value lands within this budget. */
	timeoutMs?: number;
	/** Extra read triggers (e.g. an event-bus wakeup) between poll ticks. */
	wake$?: Observable<unknown>;
	/** Complete without a value as soon as this emits. */
	aborted$?: Observable<unknown>;
	scheduler?: SchedulerLike;
}

/**
 * Poll `read` on a fixed cadence (plus optional `wake$` triggers) until it
 * returns a non-null value, emit that value once, and complete. A configured
 * deadline errors with `TimeoutError`; an `aborted$` emission completes empty.
 * A `read` that throws errors the stream.
 */
export function pollUntil$<T>(
	read: () => T | null | undefined,
	opts: PollUntilOptions,
): Observable<T> {
	const triggers$ = opts.wake$
		? merge(timer(0, opts.pollIntervalMs, opts.scheduler), opts.wake$)
		: timer(0, opts.pollIntervalMs, opts.scheduler);
	const value$ = triggers$.pipe(
		map(() => read()),
		filter((value): value is T => value !== null && value !== undefined),
		take(1),
	);
	const bounded$ =
		opts.timeoutMs === undefined
			? value$
			: value$.pipe(timeout({ first: opts.timeoutMs, scheduler: opts.scheduler }));
	return opts.aborted$ ? bounded$.pipe(takeUntil(opts.aborted$)) : bounded$;
}

import type { AgyTimers } from "../../agy-guest/memory";

export async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Virtual clock: timers fire in due order (ties in creation order), microtasks drained after each. */
export class FakeTimers implements AgyTimers {
	t = 0;
	private seq = 0;
	private readonly pending = new Map<number, { at: number; fn: () => void }>();
	now = () => this.t;
	setTimeout = (fn: () => void, ms: number) => {
		const id = ++this.seq;
		this.pending.set(id, { at: this.t + ms, fn });
		return id;
	};
	clearTimeout = (h: unknown) => {
		this.pending.delete(h as number);
	};
	get count() {
		return this.pending.size;
	}
	async advance(ms: number) {
		const end = this.t + ms;
		for (;;) {
			const due = [...this.pending.entries()]
				.filter(([, p]) => p.at <= end)
				.sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
			if (!due) break;
			this.pending.delete(due[0]);
			this.t = due[1].at;
			due[1].fn();
			await flush();
		}
		this.t = end;
		await flush();
	}
}

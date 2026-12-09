import { describe, expect, it, mock } from "bun:test";
import { render } from "ink-testing-library";
import { formatWaitWindow, StartupWaitStore, StartupWaitView } from "../tui/views/StartupWaitView";

const flush = () => new Promise((r) => setTimeout(r, 20));

function mountView(onCancel = mock(() => {})) {
	const store = new StartupWaitStore();
	const view = render(
		<StartupWaitView
			url="http://localhost:3001"
			commitHash="abc1234"
			cwd="/tmp/work"
			store={store}
			windowMs={120_000}
			startedAt={Date.now() - 12_000}
			onCancel={onCancel}
			frame={0}
		/>,
	);
	return { store, view, onCancel };
}

describe("StartupWaitView", () => {
	it("formats the hold window as m:ss", () => {
		expect(formatWaitWindow(120_000)).toBe("2:00");
		expect(formatWaitWindow(90_000)).toBe("1:30");
	});

	it("reuses the SessionHeader splash and shows url, elapsed / window, cancel hint", () => {
		const { view } = mountView();
		const frame = view.lastFrame() ?? "";
		expect(frame).toContain("Beginning service to the Boundless Satellite Station");
		expect(frame).toContain("abc1234");
		expect(frame).toContain("Waiting for Bound daemon at");
		expect(frame).toContain("http://localhost:3001");
		expect(frame).toContain("12s / 2:00");
		expect(frame).toContain("Ctrl+C or Esc to cancel");
		expect(frame).toContain("╭");
		view.unmount();
	});

	it("renders the last transient status while holding and switches label once the daemon answers", async () => {
		const { store, view } = mountView();
		store.update({ lastStatus: "connection refused" });
		await flush();
		expect(view.lastFrame()).toContain("connection refused");
		store.update({ phase: "connecting" });
		await flush();
		expect(view.lastFrame()).toContain("Daemon answered; connecting to");
		expect(view.lastFrame()).not.toContain("connection refused");
		store.update({ phase: "attaching" });
		await flush();
		expect(view.lastFrame()).toContain("Boarding thread on");
		view.unmount();
	});

	it("cancels on Esc and Ctrl+C", async () => {
		const { view, onCancel } = mountView();
		await flush();
		view.stdin.write("\u001b");
		await flush();
		expect(onCancel).toHaveBeenCalledTimes(1);
		view.stdin.write("\u0003");
		await flush();
		expect(onCancel).toHaveBeenCalledTimes(2);
		view.unmount();
	});
});

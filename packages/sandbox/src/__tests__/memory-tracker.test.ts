import { describe, expect, test } from "bun:test";
import { MemoryTracker, wrapWithMemoryTracking } from "../memory-tracker";
import { InMemoryFs } from "../vfs";

describe("MemoryTracker", () => {
	test("starts with zero memory usage", () => {
		const tracker = new MemoryTracker();
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(0);
		expect(tracker.checkMemoryThreshold().overThreshold).toBe(false);
	});

	test("tracks file writes correctly", () => {
		const tracker = new MemoryTracker();
		tracker.trackWrite("/home/user/file.txt", "hello world");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength("hello world"));
	});

	test("handles file overwrites by adjusting total", () => {
		const tracker = new MemoryTracker();
		tracker.trackWrite("/home/user/file.txt", "short");
		const initialUsage = tracker.checkMemoryThreshold().usageBytes;

		tracker.trackWrite("/home/user/file.txt", "a much longer string");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(
			Buffer.byteLength("a much longer string"),
		);
		expect(tracker.checkMemoryThreshold().usageBytes).toBeGreaterThan(initialUsage);
	});

	test("handles file removal by subtracting from total", () => {
		const tracker = new MemoryTracker();
		tracker.trackWrite("/home/user/file.txt", "hello");
		tracker.trackRemove("/home/user/file.txt");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(0);
	});

	test("removing non-existent file is a no-op", () => {
		const tracker = new MemoryTracker();
		tracker.trackRemove("/home/user/nonexistent.txt");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(0);
	});

	test("overThreshold is true when usage exceeds threshold", () => {
		const tracker = new MemoryTracker(10); // 10 bytes
		tracker.trackWrite("/home/user/file.txt", "this is more than ten bytes");
		expect(tracker.checkMemoryThreshold().overThreshold).toBe(true);
	});

	test("overThreshold is false when usage is at threshold", () => {
		const tracker = new MemoryTracker(10);
		tracker.trackWrite("/home/user/file.txt", "1234567890"); // exactly 10
		expect(tracker.checkMemoryThreshold().overThreshold).toBe(false);
	});

	test("checkMemoryThreshold returns full status", () => {
		const tracker = new MemoryTracker(1024);
		tracker.trackWrite("/home/user/file.txt", "hello");

		const result = tracker.checkMemoryThreshold();
		expect(result.overThreshold).toBe(false);
		expect(result.usageBytes).toBe(Buffer.byteLength("hello"));
		expect(result.thresholdBytes).toBe(1024);
	});

	test("defaults to 500MB threshold", () => {
		const tracker = new MemoryTracker();
		expect(tracker.checkMemoryThreshold().thresholdBytes).toBe(500 * 1024 * 1024);
	});

	test("tracks Uint8Array content correctly", () => {
		const tracker = new MemoryTracker();
		const buffer = new Uint8Array([1, 2, 3, 4, 5]);
		tracker.trackWrite("/home/user/file.bin", buffer);
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(5);
	});

	test("tracks multiple files independently", () => {
		const tracker = new MemoryTracker();
		tracker.trackWrite("/home/user/a.txt", "aaa");
		tracker.trackWrite("/home/user/b.txt", "bbbbb");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(8);

		tracker.trackRemove("/home/user/a.txt");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(5);
	});
});

describe("wrapWithMemoryTracking", () => {
	test("intercepts writeFile and tracks memory", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);

		await fs.writeFile("/test.txt", "hello world");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength("hello world"));

		// Verify the file was actually written
		const content = await fs.readFile("/test.txt");
		expect(content).toBe("hello world");
	});

	test("intercepts rm and reduces memory", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);

		await fs.writeFile("/test.txt", "hello world");
		expect(tracker.checkMemoryThreshold().usageBytes).toBeGreaterThan(0);

		await fs.rm("/test.txt");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(0);
	});

	test("intercepts appendFile and updates memory", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);

		await fs.writeFile("/test.txt", "hello");
		const beforeAppend = tracker.checkMemoryThreshold().usageBytes;

		await fs.appendFile("/test.txt", " world");
		expect(tracker.checkMemoryThreshold().usageBytes).toBeGreaterThan(beforeAppend);
	});

	test("counts only the appended bytes for a file that predates tracking", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/test.txt", "hello");

		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);
		await fs.appendFile("/test.txt", " world");

		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength(" world"));
		await fs.rm("/test.txt");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(-Buffer.byteLength("hello"));
	});

	test("overwriting a file that predates tracking counts only the size difference", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/big.bin", new Uint8Array(100));

		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);
		await fs.writeFile("/big.bin", new Uint8Array(120));
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(20);
		await fs.writeFile("/big.bin", new Uint8Array(100));
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(0);
	});

	test("deleting files that predate tracking frees space", async () => {
		const fs = new InMemoryFs();
		await fs.writeFile("/tmp/old/a.bin", new Uint8Array(30));
		await fs.writeFile("/tmp/old/nested/b.bin", new Uint8Array(40));
		await fs.writeFile("/tmp/old.bin", new Uint8Array(50));

		const tracker = new MemoryTracker(10);
		wrapWithMemoryTracking(fs, tracker);
		await fs.writeFile("/tmp/new.bin", new Uint8Array(60));
		expect(tracker.checkMemoryThreshold().overThreshold).toBe(true);

		await fs.rm("/tmp/old", { recursive: true, force: true });
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(60 - 70);
		await fs.rm("/tmp/old.bin", { recursive: true, force: true });
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(60 - 120);
		expect(tracker.checkMemoryThreshold().overThreshold).toBe(false);
	});

	test("a failed rm leaves the total unchanged", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);
		await fs.writeFile("/dir/a.txt", "hello");

		await expect(fs.rm("/dir")).rejects.toThrow();
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength("hello"));
	});

	test("a recursive rm of a missing path is a no-op", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);
		await fs.writeFile("/a.txt", "hello");

		await fs.rm("/missing", { recursive: true, force: true });
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength("hello"));
	});

	test("tracks appended bytes without rereading a known tracked file", async () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		wrapWithMemoryTracking(fs, tracker);

		await fs.writeFile("/test.txt", "hello");
		fs.readFile = async () => {
			throw new Error("known tracked append must not reread the file");
		};

		await fs.appendFile("/test.txt", " world");
		expect(tracker.checkMemoryThreshold().usageBytes).toBe(Buffer.byteLength("hello world"));
	});

	test("returns the same filesystem reference", () => {
		const fs = new InMemoryFs();
		const tracker = new MemoryTracker();
		const wrapped = wrapWithMemoryTracking(fs, tracker);
		expect(wrapped).toBe(fs);
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RotatingFileStream, resolveLogRotationPolicy } from "../rotating-file-stream.js";
import { cleanupTmpDirSync } from "../test-utils.js";

function line(i: number): string {
	return `${JSON.stringify({ seq: i, msg: "x".repeat(40) })}\n`;
}

/** Read every generation oldest-first and return the seq numbers in order. */
function readAllSeqs(path: string, maxFiles: number): number[] {
	const seqs: number[] = [];
	for (let gen = maxFiles - 1; gen >= 0; gen--) {
		const file = gen === 0 ? path : `${path}.${gen}`;
		if (!existsSync(file)) continue;
		for (const raw of readFileSync(file, "utf-8").split("\n")) {
			if (raw) seqs.push(JSON.parse(raw).seq);
		}
	}
	return seqs;
}

describe("RotatingFileStream", () => {
	let dir: string;
	let path: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "bound-rotate-"));
		path = join(dir, "bound.log");
	});

	afterEach(() => {
		cleanupTmpDirSync(dir);
	});

	it("rotates at maxBytes and keeps at most maxFiles generations", () => {
		const maxBytes = 1024;
		const maxFiles = 3;
		const stream = new RotatingFileStream({ path, maxBytes, maxFiles });
		for (let i = 0; i < 500; i++) stream.write(line(i));
		stream.end();

		const files = readdirSync(dir).sort();
		expect(files).toEqual(["bound.log", "bound.log.1", "bound.log.2"]);
		let total = 0;
		for (const f of files) {
			const size = statSync(join(dir, f)).size;
			expect(size).toBeLessThanOrEqual(maxBytes);
			total += size;
		}
		expect(total).toBeLessThanOrEqual(maxBytes * maxFiles);
	});

	it("loses no lines across a rotation boundary", () => {
		const maxFiles = 4;
		const stream = new RotatingFileStream({ path, maxBytes: 600, maxFiles });
		// Few enough lines that nothing ages out of the oldest generation.
		const count = 30;
		for (let i = 0; i < count; i++) stream.write(line(i));
		stream.end();

		expect(existsSync(`${path}.1`)).toBe(true);
		const seqs = readAllSeqs(path, maxFiles);
		expect(seqs).toEqual(Array.from({ length: count }, (_, i) => i));
	});

	it("keeps surviving lines contiguous once old generations are dropped", () => {
		const maxFiles = 2;
		const stream = new RotatingFileStream({ path, maxBytes: 500, maxFiles });
		const count = 200;
		for (let i = 0; i < count; i++) stream.write(line(i));
		stream.end();

		const seqs = readAllSeqs(path, maxFiles);
		expect(seqs[seqs.length - 1]).toBe(count - 1);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe(seqs[i - 1] + 1);
	});

	it("appends to an existing file and counts its size toward the threshold", () => {
		const first = new RotatingFileStream({ path, maxBytes: 10_000, maxFiles: 2 });
		first.write(line(0));
		first.end();
		const second = new RotatingFileStream({ path, maxBytes: 10_000, maxFiles: 2 });
		second.write(line(1));
		second.end();
		expect(readAllSeqs(path, 2)).toEqual([0, 1]);
		expect(existsSync(`${path}.1`)).toBe(false);
	});

	it("writes are durable immediately (no buffering to flush on fatal exit)", () => {
		const stream = new RotatingFileStream({ path, maxBytes: 10_000, maxFiles: 2 });
		stream.write(line(7));
		// Not ended: the line must already be on disk.
		expect(readAllSeqs(path, 2)).toEqual([7]);
		stream.flushSync();
		stream.end();
	});

	it("never rotates when maxBytes is 0", () => {
		const stream = new RotatingFileStream({ path, maxBytes: 0, maxFiles: 3 });
		for (let i = 0; i < 100; i++) stream.write(line(i));
		stream.end();
		expect(readdirSync(dir)).toEqual(["bound.log"]);
	});

	it("reopens instead of renaming when another process already rotated the file", () => {
		const maxFiles = 3;
		const stream = new RotatingFileStream({ path, maxBytes: 300, maxFiles });
		stream.write(line(0));
		// Simulate a sibling process rotating the shared log out from under us.
		renameSync(path, `${path}.1`);
		for (let i = 1; i < 10; i++) stream.write(line(i));
		stream.end();
		// The externally rotated generation must not be shifted again by us.
		const seqs = readAllSeqs(path, maxFiles);
		expect(seqs[0]).toBe(0);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
		expect(seqs[seqs.length - 1]).toBe(9);
	});

	it("a failed active-file rename keeps every rotated generation and backs off a full maxBytes", () => {
		const maxBytes = 300;
		const maxFiles = 5;
		let failActive = false;
		let activeAttempts = 0;
		const stream = new RotatingFileStream({
			path,
			maxBytes,
			maxFiles,
			rename: (from, to) => {
				if (from === path) {
					activeAttempts++;
					if (failActive) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
				}
				renameSync(from, to);
			},
		});
		let seq = 0;
		// Fill .1-.4 through normal rotations.
		while (!existsSync(`${path}.4`)) stream.write(line(seq++));
		const before = [1, 2, 3, 4].map((g) => readFileSync(`${path}.${g}`, "utf-8"));

		failActive = true;
		activeAttempts = 0;
		const lineBytes = Buffer.byteLength(line(0));
		// Two full maxBytes of growth past the first failed crossing.
		const writes = Math.ceil((3 * maxBytes) / lineBytes);
		for (let i = 0; i < writes; i++) stream.write(line(seq++));

		// One attempt at the first crossing, then one per further maxBytes -- not one per write.
		expect(activeAttempts).toBeGreaterThanOrEqual(1);
		expect(activeAttempts).toBeLessThanOrEqual(3);
		expect(activeAttempts).toBeLessThan(writes / 2);
		// No older generation was deleted or shifted while the active rename failed.
		expect([1, 2, 3, 4].map((g) => readFileSync(`${path}.${g}`, "utf-8"))).toEqual(before);
		expect(existsSync(`${path}.rotating`)).toBe(false);

		// Once the rename works again the oversized file rotates and the cap holds.
		failActive = false;
		for (let i = 0; i < writes; i++) stream.write(line(seq++));
		stream.end();
		expect(readdirSync(dir).sort()).toEqual([
			"bound.log",
			"bound.log.1",
			"bound.log.2",
			"bound.log.3",
			"bound.log.4",
		]);
		const seqs = readAllSeqs(path, maxFiles);
		expect(seqs[seqs.length - 1]).toBe(seq - 1);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe(seqs[i - 1] + 1);
		expect(statSync(path).size).toBeLessThanOrEqual(maxBytes);
	});

	it("loses no record when only an older generation's rename fails", () => {
		const maxFiles = 3;
		let failOlder = false;
		let activeRotations = 0;
		const stream = new RotatingFileStream({
			path,
			maxBytes: 300,
			maxFiles,
			rename: (from, to) => {
				if (from === path) activeRotations++;
				if (failOlder && from === `${path}.1`) throw new Error("EBUSY");
				renameSync(from, to);
			},
		});
		let seq = 0;
		while (!existsSync(`${path}.1`)) stream.write(line(seq++));
		failOlder = true;
		const start = activeRotations;
		while (activeRotations === start) stream.write(line(seq++));
		stream.end();
		// The staged active file still lands in .1 and the newest records are contiguous.
		expect(existsSync(`${path}.rotating`)).toBe(false);
		const seqs = readAllSeqs(path, maxFiles);
		expect(seqs[seqs.length - 1]).toBe(seq - 1);
		for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBe(seqs[i - 1] + 1);
	});
});

describe("resolveLogRotationPolicy", () => {
	it("defaults to 50 MiB x 5 files", () => {
		expect(resolveLogRotationPolicy({})).toEqual({ maxBytes: 50 * 1024 * 1024, maxFiles: 5 });
	});

	it("reads size suffixes and file counts from the environment", () => {
		expect(
			resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "10M", BOUND_LOG_MAX_FILES: "3" }),
		).toEqual({ maxBytes: 10 * 1024 * 1024, maxFiles: 3 });
		expect(resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "512k" }).maxBytes).toBe(512 * 1024);
		expect(resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "2g" }).maxBytes).toBe(
			2 * 1024 * 1024 * 1024,
		);
		expect(resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "4096" }).maxBytes).toBe(4096);
	});

	it("treats BOUND_LOG_MAX_SIZE=0 as rotation disabled", () => {
		expect(resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "0" }).maxBytes).toBe(0);
	});

	it("falls back to defaults on unparseable values", () => {
		expect(
			resolveLogRotationPolicy({ BOUND_LOG_MAX_SIZE: "lots", BOUND_LOG_MAX_FILES: "-1" }),
		).toEqual({ maxBytes: 50 * 1024 * 1024, maxFiles: 5 });
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { createLogger, resetLogger } from "../logger.js";

describe("createLogger", () => {
	const logDir = join(process.cwd(), "logs");
	const logFile = join(logDir, "bound.log");

	beforeEach(() => {
		resetLogger();
		if (existsSync(logFile)) rmSync(logFile);
	});

	afterEach(() => {
		resetLogger();
	});

	it("writes structured JSON to log file", async () => {
		process.env.LOG_LEVEL = "debug";
		const logger = createLogger("@bound/test", "TestComponent");

		logger.info("Test message");

		// pino file destination is synchronous (sync: true) — file is ready immediately
		expect(existsSync(logFile)).toBe(true);
		const content = readFileSync(logFile, "utf-8").trim();
		const lines = content.split("\n").filter(Boolean);
		expect(lines.length).toBeGreaterThanOrEqual(1);

		const logEntry = JSON.parse(lines[lines.length - 1]);
		expect(logEntry.level).toBe(30); // pino info = 30
		expect(logEntry.msg).toBe("Test message");
		expect(logEntry.package).toBe("@bound/test");
		expect(logEntry.component).toBe("TestComponent");
		expect(logEntry.time).toBeDefined();
	});

	it("includes context in log output", async () => {
		process.env.LOG_LEVEL = "debug";
		const logger = createLogger("@bound/test", "TestComponent");

		logger.warn("Test warning", { userId: "user-123", action: "delete" });

		const content = readFileSync(logFile, "utf-8").trim();
		const lines = content.split("\n").filter(Boolean);
		const logEntry = JSON.parse(lines[lines.length - 1]);
		expect(logEntry.userId).toBe("user-123");
		expect(logEntry.action).toBe("delete");
	});

	it("respects LOG_LEVEL environment variable", async () => {
		process.env.LOG_LEVEL = "error";
		const logger = createLogger("@bound/test", "TestComponent");

		logger.debug("Debug message");
		logger.info("Info message");
		logger.warn("Warn message");
		logger.error("Error message");

		const content = readFileSync(logFile, "utf-8").trim();
		const lines = content.split("\n").filter(Boolean);
		expect(lines.length).toBe(1);

		const logEntry = JSON.parse(lines[0]);
		expect(logEntry.level).toBe(50); // pino error = 50
	});

	it("defaults to info level when LOG_LEVEL not set", async () => {
		// `process.env.X = undefined` coerces to the literal string "undefined" (process.env
		// stringifies all values), which then bypasses `process.env.LOG_LEVEL || "info"` in
		// logger.ts. `delete` is the only correct way to make the env var actually absent;
		// biome's auto-fix for noDelete would silently reintroduce the bug.
		delete process.env.LOG_LEVEL;
		const logger = createLogger("@bound/test", "TestComponent");

		logger.debug("Debug message");
		logger.info("Info message");

		const content = readFileSync(logFile, "utf-8").trim();
		const lines = content.split("\n").filter(Boolean);
		expect(lines.length).toBe(1);

		const logEntry = JSON.parse(lines[0]);
		expect(logEntry.msg).toBe("Info message");
	});

	it("creates logs directory automatically", () => {
		process.env.LOG_LEVEL = "info";
		createLogger("@bound/test", "TestComponent");
		expect(existsSync(logDir)).toBe(true);
	});

	it("isLevelEnabled reflects the configured LOG_LEVEL", () => {
		process.env.LOG_LEVEL = "warn";
		const logger = createLogger("@bound/test", "TestComponent");
		expect(logger.isLevelEnabled("debug")).toBe(false);
		expect(logger.isLevelEnabled("info")).toBe(false);
		expect(logger.isLevelEnabled("warn")).toBe(true);
		expect(logger.isLevelEnabled("error")).toBe(true);
	});

	it("isLevelEnabled is true for debug when LOG_LEVEL=debug", () => {
		process.env.LOG_LEVEL = "debug";
		const logger = createLogger("@bound/test", "TestComponent");
		expect(logger.isLevelEnabled("debug")).toBe(true);
	});

	it("rotates bound.log at BOUND_LOG_MAX_SIZE without losing records", () => {
		for (const f of ["bound.log.1", "bound.log.2"]) {
			if (existsSync(join(logDir, f))) rmSync(join(logDir, f));
		}
		process.env.LOG_LEVEL = "info";
		process.env.BOUND_LOG_MAX_SIZE = "4k";
		process.env.BOUND_LOG_MAX_FILES = "3";
		try {
			const logger = createLogger("@bound/test", "Rotation");
			const count = 40;
			for (let i = 0; i < count; i++) logger.info("rotation line", { seq: i });

			expect(existsSync(join(logDir, "bound.log.1"))).toBe(true);
			const seqs: number[] = [];
			for (const f of ["bound.log.2", "bound.log.1", "bound.log"]) {
				const file = join(logDir, f);
				if (!existsSync(file)) continue;
				expect(statSync(file).size).toBeLessThanOrEqual(4096);
				for (const raw of readFileSync(file, "utf-8").split("\n")) {
					if (!raw) continue;
					const entry = JSON.parse(raw);
					if (entry.component === "Rotation") seqs.push(entry.seq);
				}
			}
			expect(seqs).toEqual(Array.from({ length: count }, (_, i) => i));
		} finally {
			delete process.env.BOUND_LOG_MAX_SIZE;
			delete process.env.BOUND_LOG_MAX_FILES;
			resetLogger();
			for (const f of ["bound.log.1", "bound.log.2"]) {
				if (existsSync(join(logDir, f))) rmSync(join(logDir, f));
			}
		}
	});
});

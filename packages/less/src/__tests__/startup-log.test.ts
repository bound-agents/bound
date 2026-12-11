import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import { AppLogger } from "../logging";
import { DaemonWaitError } from "../session/daemon-readiness";
import {
	createStartupStatusLogger,
	logDaemonWaitFailure,
	logFastProbeOutcome,
	logStartupStageFailure,
} from "../session/startup-log";

const URL = "http://localhost:3001";

describe("startup readiness logging (#607)", () => {
	let dir: string;
	let logger: AppLogger;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "boundless-startup-log-"));
		logger = new AppLogger(dir);
	});

	afterEach(() => {
		cleanupTmpDirSync(dir);
	});

	function entries(): Array<Record<string, unknown>> {
		logger.close();
		return readFileSync(join(dir, "logs", "application.log"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("logs fast-probe outcomes with their classification", () => {
		logFastProbeOutcome(logger, URL, { kind: "ready" });
		logFastProbeOutcome(logger, URL, { kind: "transient", status: "connection refused" });
		logFastProbeOutcome(logger, URL, { kind: "fatal", message: "HTTP 401" });
		const log = entries();
		expect(log.map((e) => [e.event, e.level, e.outcome])).toEqual([
			["startup.fast_probe", "INFO", "ready"],
			["startup.fast_probe", "INFO", "transient"],
			["startup.fast_probe", "ERROR", "fatal"],
		]);
		expect(log[1]?.status).toBe("connection refused");
		expect(log[2]?.message).toBe("HTTP 401");
		expect(log[2]?.url).toBe(URL);
	});

	it("logs status transitions once and still forwards every status", () => {
		const forwarded: string[] = [];
		const onStatus = createStartupStatusLogger(logger, URL, (s) => forwarded.push(s.phase));
		onStatus({ phase: "waiting", elapsedMs: 10, lastStatus: "connection refused" });
		onStatus({ phase: "waiting", elapsedMs: 260, lastStatus: "connection refused" });
		onStatus({ phase: "waiting", elapsedMs: 760, lastStatus: "HTTP 503" });
		onStatus({ phase: "connecting", elapsedMs: 1200 });
		expect(forwarded).toEqual(["waiting", "waiting", "waiting", "connecting"]);
		const log = entries();
		expect(log.map((e) => [e.event, e.level, e.phase, e.lastStatus])).toEqual([
			["startup.daemon_status", "WARN", "waiting", "connection refused"],
			["startup.daemon_status", "WARN", "waiting", "HTTP 503"],
			["startup.daemon_status", "INFO", "connecting", undefined],
		]);
	});

	it("logs waitForDaemon timeout, fatal, cancel, and unexpected failures", () => {
		logDaemonWaitFailure(
			logger,
			URL,
			new DaemonWaitError("timeout", "did not come online", "connection refused"),
		);
		logDaemonWaitFailure(logger, URL, new DaemonWaitError("fatal", "HTTP 404"));
		logDaemonWaitFailure(logger, URL, new DaemonWaitError("cancelled", "Cancelled"));
		logDaemonWaitFailure(logger, URL, new Error("boom"));
		const log = entries();
		expect(log.map((e) => [e.event, e.level, e.failure, e.lastStatus])).toEqual([
			["startup.daemon_wait_failed", "ERROR", "timeout", "connection refused"],
			["startup.daemon_wait_failed", "ERROR", "fatal", null],
			["startup.daemon_wait_failed", "INFO", "cancelled", null],
			["startup.daemon_wait_failed", "ERROR", "unexpected", undefined],
		]);
		expect(log[3]?.message).toBe("boom");
	});

	it("logs thread resolution and lock acquisition failures", () => {
		logStartupStageFailure(
			logger,
			"resolve_thread",
			{ attach: "abc" },
			new Error("Thread not found: abc"),
		);
		logStartupStageFailure(
			logger,
			"acquire_lock",
			{ threadId: "t1", cwd: "/tmp/w" },
			new Error("locked by pid 42"),
		);
		const log = entries();
		expect(log[0]).toMatchObject({
			event: "startup.resolve_thread_failed",
			level: "ERROR",
			attach: "abc",
			message: "Thread not found: abc",
		});
		expect(log[1]).toMatchObject({
			event: "startup.acquire_lock_failed",
			level: "ERROR",
			threadId: "t1",
			message: "locked by pid 42",
		});
		expect(typeof log[1]?.ts).toBe("string");
		expect(typeof log[1]?.pid).toBe("number");
	});
});

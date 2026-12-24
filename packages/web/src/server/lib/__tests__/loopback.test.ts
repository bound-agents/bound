import { describe, expect, it } from "bun:test";
import {
	extractHostName,
	hasAllowedHostHeader,
	isAllowedWebHostName,
	isLoopbackHost,
} from "../loopback";

describe("loopback helpers", () => {
	it("recognizes every loopback spelling, including ::1", () => {
		for (const host of ["localhost", "127.0.0.1", "::1", "[::1]"]) {
			expect(isLoopbackHost(host)).toBe(true);
		}
		expect(isLoopbackHost("0.0.0.0")).toBe(false);
		expect(isLoopbackHost("evil.example.com")).toBe(false);
	});

	it("strips ports from Host headers and keeps IPv6 brackets", () => {
		expect(extractHostName("localhost:3001")).toBe("localhost");
		expect(extractHostName("[::1]:3001")).toBe("[::1]");
		expect(extractHostName("[::1")).toBe("[::1");
	});

	it("accepts a missing Host header and rejects a non-loopback one", () => {
		expect(hasAllowedHostHeader(null)).toBe(true);
		expect(hasAllowedHostHeader("[::1]:3001")).toBe(true);
		expect(hasAllowedHostHeader("evil.example.com:3001")).toBe(false);
	});

	it("accepts the configured specific bind host but never a wildcard bind", () => {
		expect(hasAllowedHostHeader("bound.lan:3001", "bound.lan")).toBe(true);
		expect(hasAllowedHostHeader("BOUND.LAN", "bound.lan")).toBe(true);
		expect(hasAllowedHostHeader("other.lan:3001", "bound.lan")).toBe(false);
		expect(hasAllowedHostHeader("0.0.0.0:3001", "0.0.0.0")).toBe(false);
		expect(isAllowedWebHostName("[::]", "::")).toBe(false);
		expect(isAllowedWebHostName("[fd00::1]", "fd00::1")).toBe(true);
		expect(isAllowedWebHostName("localhost", "0.0.0.0")).toBe(true);
	});
});

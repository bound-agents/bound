import { describe, expect, it } from "bun:test";
import { canonicalIpAddress, isBlockedAddress, isHostLocalAddress } from "../network.js";

describe("canonicalIpAddress", () => {
	it.each([
		["012.0.0.5", "12.0.0.5"],
		["127.000.000.001", "127.0.0.1"],
		["::FFFF:203.0.113.9", "203.0.113.9"],
		["::ffff:cb00:7109", "203.0.113.9"],
		["[::1]", "0:0:0:0:0:0:0:1"],
		["2001:DB8:0:0::0A", "2001:db8:0:0:0:0:0:a"],
	])("spells %s as %s", (input, expected) => {
		expect(canonicalIpAddress(input)).toBe(expected);
	});

	it.each(["0177.0.0.1", "0x7f.0.0.1", "2130706433", "example.com", "fe80::1%en0", ""])(
		"rejects %s, which is not a literal this parser reads unambiguously",
		(input) => {
			expect(canonicalIpAddress(input)).toBeNull();
		},
	);
});

describe("isHostLocalAddress", () => {
	it.each([
		"127.0.0.1",
		"127.255.0.9",
		"0.0.0.0",
		"0.1.2.3",
		"::1",
		"::",
		"[::1]",
		"::ffff:127.0.0.1",
		"::ffff:7f00:1",
		"::127.0.0.1",
		"::ffff:0.0.0.0",
		"0:0:0:0:0:0:0:1",
		"not-an-address",
		"",
	])("treats %s as host-local", (address) => {
		expect(isHostLocalAddress(address)).toBe(true);
	});

	it("matches the host's own interface addresses in any notation", () => {
		const own = ["192.0.2.7", "2001:db8::7"];
		expect(isHostLocalAddress("192.0.2.7", own)).toBe(true);
		expect(isHostLocalAddress("::ffff:192.0.2.7", own)).toBe(true);
		expect(isHostLocalAddress("::ffff:c000:207", own)).toBe(true);
		expect(isHostLocalAddress("2001:DB8:0::7", own)).toBe(true);
		expect(isHostLocalAddress("192.0.2.8", own)).toBe(false);
	});

	it.each(["8.8.8.8", "192.168.1.20", "10.0.0.5", "169.254.169.254", "2001:4860:4860::8888"])(
		"leaves %s to other policy (not host-local)",
		(address) => {
			expect(isHostLocalAddress(address)).toBe(false);
		},
	);
});

describe("isBlockedAddress", () => {
	it.each([
		["127.0.0.1", "IPv4 loopback"],
		["0.0.0.0", "IPv4 unspecified"],
		["10.0.0.1", "IPv4 private 10/8"],
		["172.16.0.1", "IPv4 private 172.16/12 lower bound"],
		["172.31.255.255", "IPv4 private 172.16/12 upper bound"],
		["192.168.1.1", "IPv4 private 192.168/16"],
		["169.254.169.254", "IPv4 link-local metadata"],
		["224.0.0.1", "IPv4 multicast"],
		["::1", "IPv6 loopback"],
		["::", "IPv6 unspecified"],
		["fe80::1", "IPv6 link-local"],
		["febf::1", "IPv6 link-local upper bound"],
		["fc00::1", "IPv6 unique local lower bound"],
		["fdff::1", "IPv6 unique local upper bound"],
		["ff02::1", "IPv6 multicast"],
		["::ffff:127.0.0.1", "IPv4-mapped IPv6 loopback"],
		["::ffff:169.254.169.254", "IPv4-mapped IPv6 metadata"],
		["::ffff:10.0.0.1", "IPv4-mapped IPv6 private"],
	])("rejects %s (%s)", (address) => {
		expect(isBlockedAddress(address)).toBe(true);
	});

	it.each([
		"8.8.8.8",
		"172.15.255.255",
		"172.32.0.0",
		"1.1.1.1",
		"2001:4860:4860::8888",
		"::ffff:8.8.8.8",
	])("allows public address %s", (address) => {
		expect(isBlockedAddress(address)).toBe(false);
	});
});

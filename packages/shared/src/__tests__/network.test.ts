import { describe, expect, it } from "bun:test";
import {
	canonicalIpAddress,
	cloudMetadataEndpoint,
	isBlockedAddress,
	isCloudMetadataAddress,
	isHostLocalAddress,
	printableHost,
} from "../network.js";

describe("cloudMetadataEndpoint", () => {
	it("keys every spelling of one endpoint to the same listed address", () => {
		for (const spelling of [
			"169.254.169.254",
			"::ffff:169.254.169.254",
			"::FFFF:A9FE:A9FE",
			"::169.254.169.254",
			"64:ff9b::a9fe:a9fe",
			"[::ffff:a9fe:a9fe]",
		]) {
			expect(cloudMetadataEndpoint(spelling)).toBe("169.254.169.254");
		}
		expect(cloudMetadataEndpoint("FD00:0EC2::0254")).toBe("fd00:ec2::254");
		expect(cloudMetadataEndpoint("fd00:c1:0:0:0:0:a9fe:a9fe")).toBe("fd00:c1::a9fe:a9fe");
		expect(cloudMetadataEndpoint("169.254.1.1")).toBeNull();
		expect(cloudMetadataEndpoint("2852039166")).toBeNull();
	});
});

describe("printableHost", () => {
	it("escapes controls, DEL, C1, bidi and zero-width characters, and backslashes", () => {
		expect(printableHost("a\nb\r\u0000\u001b[0m\u007f\u0085")).toBe(
			"a\\x0ab\\x0d\\x00\\x1b[0m\\x7f\\x85",
		);
		expect(printableHost("x\u202ey\u200bz\u2066\ufeff")).toBe("x\\u202ey\\u200bz\\u2066\\ufeff");
		expect(printableHost("a\\x0a")).toBe("a\\\\x0a");
		expect(printableHost("api.example.com")).toBe("api.example.com");
	});

	it.each([
		["061C", "\u061c", "\\u061c"],
		["00AD", "\u00ad", "\\u00ad"],
		["180E", "\u180e", "\\u180e"],
		["FFF9", "\ufff9", "\\ufff9"],
		["FFFA", "\ufffa", "\\ufffa"],
		["FFFB", "\ufffb", "\\ufffb"],
		["E0000", "\u{e0000}", "\\u{e0000}"],
		["E0001", "\u{e0001}", "\\u{e0001}"],
		["E007F", "\u{e007f}", "\\u{e007f}"],
	])("escapes U+%s", (_name, input, escaped) => {
		expect(printableHost(`a${input}b`)).toBe(`a${escaped}b`);
	});

	it("cuts a long host to a bounded length", () => {
		const out = printableHost("\n".repeat(10_000));
		expect(out.length).toBe(257);
		expect(out.endsWith("…")).toBe(true);
	});
});

describe("isCloudMetadataAddress", () => {
	it.each([
		["169.254.169.254", "AWS/GCP/Azure/OCI IMDS"],
		["::ffff:169.254.169.254", "IPv4-mapped dotted"],
		["::FFFF:A9FE:A9FE", "IPv4-mapped hex, upper case"],
		["0:0:0:0:0:ffff:a9fe:a9fe", "IPv4-mapped, full groups"],
		["::169.254.169.254", "IPv4-compatible"],
		["[::ffff:169.254.169.254]", "bracketed"],
		["64:ff9b::169.254.169.254", "NAT64 well-known prefix"],
		["64:ff9b::a9fe:a9fe", "NAT64 hex"],
		["fd00:ec2::254", "AWS IMDS v6"],
		["FD00:0EC2:0000:0000:0000:0000:0000:0254", "AWS IMDS v6, full spelling"],
		["169.254.170.2", "Amazon ECS task metadata"],
		["::ffff:169.254.170.2", "Amazon ECS, mapped"],
		["169.254.170.23", "EKS Pod Identity v4"],
		["fd00:ec2::23", "EKS Pod Identity v6"],
		["fd20:ce::254", "GCE metadata v6"],
		["fd00:c1::a9fe:a9fe", "OCI metadata, IPv6-only VNIC"],
		["FD00:00C1:0:0:0:0:A9FE:A9FE", "OCI metadata v6, full spelling"],
		["100.100.100.200", "Alibaba Cloud ECS"],
	])("blocks %s (%s)", (address) => {
		expect(isCloudMetadataAddress(address)).toBe(true);
	});

	it.each([
		"169.254.169.253",
		"169.254.1.1",
		"169.254.170.3",
		"fe80::1",
		"fd00:ec2::255",
		"fd00::254",
		"192.168.1.20",
		"10.0.0.5",
		"172.16.0.1",
		"100.100.100.201",
		"8.8.8.8",
		"64:ff9b::808:808",
		"fd00:c1::a9fe:a9ff",
		"fd00:c1::254",
		"not-an-address",
		"",
	])("leaves %s alone", (address) => {
		expect(isCloudMetadataAddress(address)).toBe(false);
	});
});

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

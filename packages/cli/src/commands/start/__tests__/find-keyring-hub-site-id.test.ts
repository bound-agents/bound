import { describe, expect, it } from "bun:test";
import type { KeyringConfig } from "@bound/shared";
import { findKeyringHubSiteId } from "../relay.js";

const key = "bWxkc2E=";

describe("findKeyringHubSiteId", () => {
	it("matches the hub when the keyring URL differs only by a trailing slash", () => {
		const keyring: KeyringConfig = {
			hosts: {
				"spoke-site": { public_keys: { "ml-dsa-87": key }, url: "https://spoke.example.com" },
				"hub-site": { public_keys: { "ml-dsa-87": key }, url: "https://hub.example.com/" },
			},
		};

		expect(findKeyringHubSiteId(keyring, "https://hub.example.com")).toBe("hub-site");
	});

	it("skips a malformed keyring URL without throwing", () => {
		const keyring: KeyringConfig = {
			hosts: {
				"broken-site": { public_keys: { "ml-dsa-87": key }, url: "not a url" },
				"hub-site": { public_keys: { "ml-dsa-87": key }, url: "https://hub.example.com" },
			},
		};

		expect(findKeyringHubSiteId(keyring, "https://hub.example.com/")).toBe("hub-site");
	});

	it("returns undefined when no keyring host matches the hub", () => {
		const keyring: KeyringConfig = {
			hosts: {
				"spoke-site": { public_keys: { "ml-dsa-87": key }, url: "https://spoke.example.com" },
				"broken-site": { public_keys: { "ml-dsa-87": key }, url: "::::" },
			},
		};

		expect(findKeyringHubSiteId(keyring, "https://hub.example.com")).toBeUndefined();
	});

	it("finds the hub beside an inbound-only peer that has no url", () => {
		const keyring: KeyringConfig = {
			hosts: {
				"inbound-site": { public_keys: { "ml-dsa-87": key } },
				"hub-site": { public_keys: { "ml-dsa-87": key }, url: "wss://hub.example.com" },
			},
		};

		expect(findKeyringHubSiteId(keyring, "wss://hub.example.com")).toBe("hub-site");
	});

	it("never treats a peer without a url as the hub", () => {
		const keyring: KeyringConfig = {
			hosts: { "inbound-site": { public_keys: { "ml-dsa-87": key } } },
		};

		expect(findKeyringHubSiteId(keyring, "wss://hub.example.com")).toBeUndefined();
	});
});

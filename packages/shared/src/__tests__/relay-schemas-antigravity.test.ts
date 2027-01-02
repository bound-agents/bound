/**
 * `oauth_provider_request` Antigravity actions (R-ET67–R-ET69).
 */
import { describe, expect, it } from "bun:test";
import { oauthProviderRequestPayloadSchema } from "../relay-schemas";

const ok = (v: unknown) => oauthProviderRequestPayloadSchema.safeParse(v).success;

describe("oauthProviderRequestPayloadSchema Antigravity actions", () => {
	it("accepts complete with a code or a redirect URL", () => {
		expect(ok({ action: "complete", backend_id: "antigravity", session_id: "s", code: "c" })).toBe(
			true,
		);
		expect(
			ok({ action: "complete", backend_id: "codex", session_id: "s", redirect_url: "u" }),
		).toBe(true);
		expect(ok({ action: "complete", backend_id: "antigravity", session_id: "s", code: "" })).toBe(
			false,
		);
	});

	it("accepts confirm only with an account", () => {
		expect(
			ok({ action: "confirm", backend_id: "antigravity", session_id: "s", account: "a@b.co" }),
		).toBe(true);
		expect(ok({ action: "confirm", backend_id: "antigravity", session_id: "s" })).toBe(false);
	});

	it("accepts sign_out and rejects extra fields", () => {
		expect(ok({ action: "sign_out", backend_id: "antigravity" })).toBe(true);
		expect(ok({ action: "sign_out", backend_id: "antigravity", login: "x" })).toBe(false);
	});
});

import { expect, it, spyOn } from "bun:test";
import { createHmac } from "node:crypto";
import fc from "fast-check";
import { validateWebhookSignature } from "../webhook-hmac";

const format = fc.constantFrom("github", "stripe", "slack", "raw");
const secret = fc.constantFrom("", "0", "-1", "__proto__", ":,=");
const epoch = 1_800_000_000;
const bodies = fc.oneof(fc.uint8Array({ maxLength: 64 }), fc.constant(Uint8Array.of(0xff)));

type Format = fc.ArbitraryValue<typeof format>;
function signedHeaders(format: Format, secret: string, timestamp: string, body: Buffer): Headers {
	const prefix =
		format === "github" ? "" : format === "slack" ? `v0:${timestamp}:` : `${timestamp}.`;
	const mac = createHmac("sha256", secret)
		.update(Buffer.concat([Buffer.from(prefix), body]))
		.digest("hex");
	switch (format) {
		case "github":
			return new Headers({ "X-Hub-Signature-256": `sha256=${mac}` });
		case "raw":
			return new Headers({ "X-Webhook-Signature": mac, "X-Webhook-Timestamp": timestamp });
		case "stripe":
			return new Headers({ "Stripe-Signature": `t=${timestamp},v1=${mac}` });
		case "slack":
			return new Headers({
				"X-Slack-Signature": `v0=${mac}`,
				"X-Slack-Request-Timestamp": timestamp,
			});
	}
}

it("validates a local signer's exact bytes and the inclusive replay window", () => {
	const clock = spyOn(Date, "now").mockReturnValue(epoch * 1000 + 999);
	try {
		fc.assert(
			fc.property(
				format,
				secret,
				bodies,
				fc.constantFrom(-301, -300, -299, 0, 299, 300, 301),
				(scheme, key, bytes, offset) => {
					const body = Buffer.from(bytes);
					const headers = signedHeaders(scheme, key, String(epoch + offset), body);
					const fresh = scheme === "github" || Math.abs(offset) <= 300;
					expect(validateWebhookSignature(scheme, key, headers, body).valid).toBe(fresh);
					expect(validateWebhookSignature(scheme, `${key}!`, headers, body).valid).toBe(false);
					const changed = Buffer.concat([body, Buffer.of(0)]);
					expect(validateWebhookSignature(scheme, key, headers, changed).valid).toBe(false);
					for (const name of [...headers.keys()]) {
						const incomplete = new Headers(headers);
						incomplete.delete(name);
						expect(validateWebhookSignature(scheme, key, incomplete, body).valid).toBe(false);
					}
				},
			),
			{ numRuns: 180 },
		);
	} finally {
		clock.mockRestore();
	}
});

it("checks every Stripe v1 signature during a signing-key rotation", () => {
	const clock = spyOn(Date, "now").mockReturnValue(epoch * 1000);
	try {
		fc.assert(
			fc.property(secret, fc.string({ maxLength: 64 }), fc.boolean(), (key, text, currentFirst) => {
				const body = Buffer.from(text);
				const timestamp = String(epoch);
				const old = createHmac("sha256", `${key}!`)
					.update(`${timestamp}.`)
					.update(body)
					.digest("hex");
				const current = createHmac("sha256", key)
					.update(`${timestamp}.`)
					.update(body)
					.digest("hex");
				const candidates = currentFirst ? [current, old] : [old, current];
				const headers = new Headers({
					"Stripe-Signature": `t=${timestamp},${candidates.map((v) => `v1=${v}`).join(",")}`,
				});
				expect(validateWebhookSignature("stripe", key, headers, body).valid).toBe(true);
			}),
			{ numRuns: 70 },
		);
	} finally {
		clock.mockRestore();
	}
});

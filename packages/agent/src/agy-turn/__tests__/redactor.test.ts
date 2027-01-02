/**
 * Redaction of the login and bridge token from harness text
 * (2026-12-29-antigravity-external-turns.md R-ET169, R-ET170).
 */
import { describe, expect, it } from "bun:test";
import { AGY_LOGIN_FILES, encodeAgyLogin } from "../../agy-login/login";
import {
	AGY_MIN_LOGIN_SECRET_CHARS,
	AGY_REDACTED,
	AgySecretRedactor,
	agyLoginBundleTexts,
	agyLoginFileSecrets,
	agyRedactionSecrets,
	redactAgySecrets,
} from "../redactor";

const S15 = "abcdefghijklmno";
const S16 = "abcdefghijklmnop";
const ACCESS = "ya29.A0ARrdaM-access-token-value";
const REFRESH = "1//0refresh-token-value-xyz";

function stream(redactor: AgySecretRedactor, chunks: readonly string[]): string {
	let out = "";
	for (const chunk of chunks) out += redactor.push(chunk);
	return out + redactor.flush();
}

function chars(text: string): string[] {
	return [...text];
}

describe("agyLoginFileSecrets", () => {
	it("takes every JSON string value of 16 or more characters, at any depth", () => {
		const file = JSON.stringify({
			access_token: ACCESS,
			nested: { refresh_token: REFRESH, list: [S16, "short"] },
			expiry: 1234567890123456,
			a_key_that_is_long_enough_to_count: "tiny",
		});
		expect(agyLoginFileSecrets(file).sort()).toEqual([REFRESH, S16, ACCESS].sort());
	});

	it("keeps a 16-character value and drops a 15-character one", () => {
		expect(AGY_MIN_LOGIN_SECRET_CHARS).toBe(16);
		expect(agyLoginFileSecrets(JSON.stringify({ a: S15 }))).toEqual([]);
		expect(agyLoginFileSecrets(JSON.stringify({ a: S16 }))).toEqual([S16]);
	});

	it("never takes a key, only values", () => {
		const key = "a_key_that_is_long_enough_to_count";
		expect(agyLoginFileSecrets(JSON.stringify({ [key]: 1 }))).toEqual([]);
	});

	it("takes lines and whitespace tokens of 16 or more characters from a file that is not JSON", () => {
		const file = `token ${ACCESS}\n${S15}\n  ${REFRESH}  \nshort line\n`;
		const secrets = agyLoginFileSecrets(file);
		expect(secrets).toContain(ACCESS);
		expect(secrets).toContain(`token ${ACCESS}`);
		expect(secrets).toContain(REFRESH);
		expect(secrets).not.toContain(S15);
		expect(secrets).not.toContain("short line");
	});

	it("reads a file that holds a bare JSON string", () => {
		expect(agyLoginFileSecrets(JSON.stringify(S16))).toEqual([S16]);
	});
});

describe("agyRedactionSecrets", () => {
	it("joins the bridge token, of any length, with the values of every login file", () => {
		const secrets = agyRedactionSecrets({
			bridgeToken: "tok",
			loginFiles: [JSON.stringify({ a: ACCESS }), JSON.stringify({ b: REFRESH, c: ACCESS })],
		});
		expect(secrets.sort()).toEqual(["tok", ACCESS, REFRESH].sort());
	});

	it("takes no empty bridge token", () => {
		expect(agyRedactionSecrets({ bridgeToken: "", loginFiles: [] })).toEqual([]);
		expect(agyRedactionSecrets({ bridgeToken: null, loginFiles: [] })).toEqual([]);
	});

	it("reads the files of a login bundle", () => {
		const files = Object.fromEntries(
			AGY_LOGIN_FILES.map((name, i) => [
				name,
				Buffer.from(JSON.stringify({ v: `${ACCESS}-${i}` })).toString("base64"),
			]),
		) as Parameters<typeof encodeAgyLogin>[0];
		const texts = agyLoginBundleTexts(encodeAgyLogin(files));
		expect(texts.map((t) => JSON.parse(t).v)).toEqual(
			AGY_LOGIN_FILES.map((_, i) => `${ACCESS}-${i}`),
		);
	});
});

describe("redactAgySecrets", () => {
	it("replaces every occurrence of every secret", () => {
		expect(redactAgySecrets(`a ${ACCESS} b ${REFRESH} c ${ACCESS}`, [ACCESS, REFRESH])).toBe(
			`a ${AGY_REDACTED} b ${AGY_REDACTED} c ${AGY_REDACTED}`,
		);
	});

	it("covers the union of overlapping secrets, so no part of either is left", () => {
		const a = "0123456789abcdefGHIJ";
		const b = "cdefGHIJklmnopqrst";
		const out = redactAgySecrets(`<${"0123456789abcdefGHIJklmnopqrst"}>`, [a, b]);
		expect(out).toBe(`<${AGY_REDACTED}>`);
	});

	it("covers a secret inside a longer one", () => {
		expect(redactAgySecrets(`x${ACCESS}x`, [ACCESS, ACCESS.slice(3, 20)])).toBe(
			`x${AGY_REDACTED}x`,
		);
	});

	it("leaves text without a secret alone", () => {
		expect(redactAgySecrets("plain text", [ACCESS])).toBe("plain text");
		expect(redactAgySecrets(`x${ACCESS}`, [])).toBe(`x${ACCESS}`);
	});
});

describe("AgySecretRedactor", () => {
	const text = `start ${ACCESS} middle ${REFRESH}${ACCESS} tok=zz9 end ${ACCESS.slice(0, 10)}`;
	const secrets = [ACCESS, REFRESH, "zz9"];

	it("finds a secret split into one-character chunks", () => {
		const out = stream(new AgySecretRedactor(secrets), chars(text));
		expect(out).toBe(redactAgySecrets(text, secrets));
		expect(out).not.toContain(ACCESS);
		expect(out).not.toContain(REFRESH);
	});

	it("finds a secret split at every pair of boundaries", () => {
		const expected = redactAgySecrets(text, secrets);
		for (let i = 0; i <= text.length; i++) {
			for (let j = i; j <= text.length; j += 3) {
				const out = stream(new AgySecretRedactor(secrets), [
					text.slice(0, i),
					text.slice(i, j),
					text.slice(j),
				]);
				expect(out).toBe(expected);
			}
		}
	});

	it("keeps overlapping secrets covered across chunks", () => {
		const a = "0123456789abcdefGHIJ";
		const b = "cdefGHIJklmnopqrst";
		const joined = `<0123456789abcdefGHIJklmnopqrst>`;
		const out = stream(new AgySecretRedactor([a, b]), chars(joined));
		expect(out).toBe(`<${AGY_REDACTED}>`);
	});

	it("redacts back-to-back copies of a secret streamed a character at a time, as the one-shot does", () => {
		const text = `[${S16}${S16}${S16}]`;
		const out = stream(new AgySecretRedactor([S16]), chars(text));
		expect(out).toBe(`[${AGY_REDACTED}${AGY_REDACTED}${AGY_REDACTED}]`);
		expect(out).toBe(redactAgySecrets(text, [S16]));
	});

	it("releases at once a tail that starts no secret", () => {
		const redactor = new AgySecretRedactor([ACCESS]);
		expect(redactor.push("hello world ")).toBe("hello world ");
		expect(redactor.push("no match here")).toBe("no match here");
	});

	it("holds back only the tail that starts a secret", () => {
		const redactor = new AgySecretRedactor([ACCESS]);
		expect(redactor.push(`see ${ACCESS.slice(0, 7)}`)).toBe("see ");
		expect(redactor.push(ACCESS.slice(7))).toBe(AGY_REDACTED);
		expect(redactor.flush()).toBe("");
	});

	it("never holds more than the longest secret less one character", () => {
		const redactor = new AgySecretRedactor([S16]);
		const out = redactor.push("a".repeat(40) + S16.slice(0, 15));
		expect(out).toBe("a".repeat(40));
	});

	it("releases everything held on flush, and starts clean after", () => {
		const redactor = new AgySecretRedactor([ACCESS]);
		expect(redactor.push(`x ${ACCESS.slice(0, 12)}`)).toBe("x ");
		expect(redactor.flush()).toBe(ACCESS.slice(0, 12));
		expect(redactor.push(ACCESS)).toBe(AGY_REDACTED);
		expect(redactor.flush()).toBe("");
	});

	it("passes text through when it has no secret", () => {
		const redactor = new AgySecretRedactor([]);
		expect(redactor.push("abc")).toBe("abc");
		expect(redactor.flush()).toBe("");
	});
});

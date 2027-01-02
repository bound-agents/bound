/**
 * Redaction of the login and bridge token from harness text
 * (2026-12-29-antigravity-external-turns.md R-ET169, R-ET170).
 *
 * The secrets of one harness are its bridge token and every string of
 * {@link AGY_MIN_LOGIN_SECRET_CHARS} or more characters that its current login
 * files hold as a value: every JSON string value at any depth, or, for a file
 * that is not JSON, every trimmed line and whitespace-separated token. Before
 * Bound stores, shows, or relays text the harness reports, every occurrence is
 * replaced with {@link AGY_REDACTED}. Occurrences that overlap are one region
 * and get one marker, so no part of either secret is left.
 *
 * {@link AgySecretRedactor} does the same over streamed text. It holds back
 * only the tail that may still become a secret: the earliest suffix that is a
 * proper prefix of a secret (at most the longest secret less one character),
 * and a found secret that such a suffix overlaps. Its output for any split of
 * a text equals {@link redactAgySecrets} of the whole text.
 *
 * Only the original form of a value is found: an encoded copy passes
 * (the spec's stated limit). Secrets never reach a log or error text here.
 */
import { decodeAgyLogin } from "../agy-login/login";

export const AGY_REDACTED = "[REDACTED]";

/** Login values shorter than this are not secrets (R-ET170). */
export const AGY_MIN_LOGIN_SECRET_CHARS = 16;

function collectStrings(value: unknown, out: Set<string>): void {
	if (typeof value === "string") {
		if (value.length >= AGY_MIN_LOGIN_SECRET_CHARS) out.add(value);
	} else if (Array.isArray(value)) {
		for (const item of value) collectStrings(item, out);
	} else if (value !== null && typeof value === "object") {
		for (const item of Object.values(value)) collectStrings(item, out);
	}
}

/** The secret values of one login file's text. */
export function agyLoginFileSecrets(text: string): string[] {
	const out = new Set<string>();
	let parsed: unknown;
	let isJson = true;
	try {
		parsed = JSON.parse(text);
	} catch {
		isJson = false;
	}
	if (isJson) {
		collectStrings(parsed, out);
		return [...out];
	}
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed.length >= AGY_MIN_LOGIN_SECRET_CHARS) out.add(trimmed);
		for (const token of trimmed.split(/\s+/)) {
			if (token.length >= AGY_MIN_LOGIN_SECRET_CHARS) out.add(token);
		}
	}
	return [...out];
}

/** The text of every file of a login bundle (`encodeAgyLogin`), in declared order. */
export function agyLoginBundleTexts(bundle: string): string[] {
	const files = decodeAgyLogin(bundle);
	return Object.values(files).map((b64) => Buffer.from(b64, "base64").toString("utf8"));
}

/** Every secret of one harness: its bridge token, of any length, and its login values. */
export function agyRedactionSecrets(opts: {
	bridgeToken: string | null;
	loginFiles: readonly string[];
}): string[] {
	const out = new Set<string>();
	if (opts.bridgeToken) out.add(opts.bridgeToken);
	for (const file of opts.loginFiles) for (const s of agyLoginFileSecrets(file)) out.add(s);
	return [...out];
}

/** Every occurrence of every secret in `text`, overlapping ones merged; sorted, half-open. */
function regions(text: string, secrets: readonly string[]): Array<[number, number]> {
	const found: Array<[number, number]> = [];
	for (const secret of secrets) {
		for (let at = text.indexOf(secret); at !== -1; at = text.indexOf(secret, at + 1)) {
			found.push([at, at + secret.length]);
		}
	}
	found.sort((a, b) => a[0] - b[0]);
	const merged: Array<[number, number]> = [];
	for (const [start, end] of found) {
		const last = merged.at(-1);
		if (last && start < last[1]) last[1] = Math.max(last[1], end);
		else merged.push([start, end]);
	}
	return merged;
}

function replaceRegions(
	text: string,
	found: ReadonlyArray<[number, number]>,
	upTo: number,
): string {
	let out = "";
	let at = 0;
	for (const [start, end] of found) {
		if (end > upTo) break;
		out += text.slice(at, start) + AGY_REDACTED;
		at = end;
	}
	return out + text.slice(at, upTo);
}

const usable = (secrets: readonly string[]) => [...new Set(secrets)].filter((s) => s !== "");

/** One-shot redaction of a whole text. */
export function redactAgySecrets(text: string, secrets: readonly string[]): string {
	const list = usable(secrets);
	return list.length === 0 ? text : replaceRegions(text, regions(text, list), text.length);
}

/**
 * Streaming redaction: `push` returns what is safe to release; `flush` releases the rest.
 *
 * When nothing matches, held text is at most `maxLen - 1` characters (the longest
 * secret less one); only an endless chain of overlapping matches holds more. The
 * secrets are fixed at construction: if the harness refreshes its login mid-run,
 * `flush` and build a new redactor from the new login.
 */
export class AgySecretRedactor {
	private readonly secrets: string[];
	private readonly maxLen: number;
	private held = "";

	constructor(secrets: readonly string[]) {
		this.secrets = usable(secrets);
		this.maxLen = this.secrets.reduce((n, s) => Math.max(n, s.length), 0);
	}

	push(chunk: string): string {
		if (this.secrets.length === 0) return chunk;
		const text = this.held + chunk;
		const found = regions(text, this.secrets);
		let cut = this.partialStart(text);
		// A found secret the held tail overlaps may still merge with a later one.
		for (const [start, end] of found) if (end > cut) cut = Math.min(cut, start);
		this.held = text.slice(cut);
		return replaceRegions(text, found, cut);
	}

	flush(): string {
		const text = this.held;
		this.held = "";
		return redactAgySecrets(text, this.secrets);
	}

	/** Start of the earliest suffix that is a proper prefix of some secret; `text.length` when none. */
	private partialStart(text: string): number {
		for (let i = Math.max(0, text.length - (this.maxLen - 1)); i < text.length; i++) {
			const tail = text.slice(i);
			if (this.secrets.some((s) => s.length > tail.length && s.startsWith(tail))) return i;
		}
		return text.length;
	}
}

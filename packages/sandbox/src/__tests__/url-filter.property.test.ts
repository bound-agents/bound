import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOptionalConfigs } from "@bound/core";
import { cleanupTmpDirSync } from "@bound/shared/test-utils";
import fc from "fast-check";
import { UrlFilter } from "../url-filter";

// The configured language is lexical: each literal prefix followed by Σ*, with
// no URL canonicalization. Recognize it with a trie and accepting sink states.
type State = { accept?: true; edges: Map<string, State> };
function recognizer(words: string[]) {
	const initial: State = { edges: new Map(), accept: words.length ? undefined : true };
	for (const word of words) {
		let state = initial;
		for (let i = 0; i < word.length; i++) {
			const next = state.edges.get(word[i]) ?? { edges: new Map() };
			state.edges.set(word[i], next);
			state = next;
		}
		state.accept = true;
	}
	return (input: string) => {
		let state: State | undefined = initial;
		for (let i = 0; i < input.length && state; i++) {
			if (state.accept) return true;
			state = state.edges.get(input[i]);
		}
		return state?.accept === true;
	};
}

const atom = fc.constantFrom("", "0", "1", "-1", "__proto__", "?", "#", "%2e", ":", "😀");
const url = fc
	.tuple(
		fc.constantFrom("https://", "HTTP://"),
		fc.constantFrom("", "user:pass@"),
		fc.constantFrom("example.test", "EXAMPLE.TEST", "example.test.", "[::1]"),
		fc.constantFrom("", ":80", ":443", ":8080"),
		fc.constantFrom("", "/", "/a/../", "/a/%2e%2e/"),
		atom,
	)
	.map((parts) => parts.join(""));

// Generate cuts through each component, not just independently unrelated URLs.
test("URL decisions recognize the union of literal prefix languages", () => {
	fc.assert(
		fc.property(
			url,
			url,
			fc.array(fc.nat(100), { maxLength: 5 }),
			atom,
			(input, other, cuts, tail) => {
				const prefixes = cuts.map((cut, i) => {
					const word = i % 2 === 0 ? input : other;
					return word.slice(0, cut % (word.length + 1));
				});
				const filter = new UrlFilter(prefixes);
				const accepts = recognizer(prefixes);
				for (const candidate of [input, other, `${input}${tail}`, input.toLowerCase(), ""]) {
					expect(filter.isAllowed(candidate)).toBe(accepts(candidate));
					if (accepts(candidate)) expect(() => filter.enforce(candidate)).not.toThrow();
					else expect(() => filter.enforce(candidate)).toThrow("blocked");
				}
			},
		),
		{ numRuns: 150 },
	);
});

test("an explicit empty unified allowlist replaces a restrictive legacy config", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bound-url-property-"));
	try {
		writeFileSync(
			join(dir, "network.json"),
			JSON.stringify({ allowedUrlPrefixes: ["https://only.example.test/"] }),
		);
		const base = (await loadOptionalConfigs(dir)).network;
		if (!base?.ok) throw new Error("Could not load legacy network config");
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ network: { allowedUrlPrefixes: [] } }),
		);
		const effective = (await loadOptionalConfigs(dir)).network;
		if (!effective?.ok) throw new Error("Could not load unified network config");
		expect(effective.value.allowedUrlPrefixes).toEqual([]);
		fc.assert(
			fc.property(url, (input) => {
				expect(new UrlFilter(base.value.allowedUrlPrefixes).isAllowed(input)).toBe(false);
				expect(new UrlFilter(effective.value.allowedUrlPrefixes).isAllowed(input)).toBe(true);
			}),
			{ numRuns: 50 },
		);
	} finally {
		cleanupTmpDirSync(dir);
	}
});

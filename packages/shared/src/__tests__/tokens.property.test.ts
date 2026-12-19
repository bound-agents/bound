import { afterAll, describe, expect, it } from "bun:test";
import fc from "fast-check";
import { __tokenCacheStats, countTokens } from "../tokens";

// The fast cl100k counter must return exactly js-tiktoken's
// `encode(text, [], []).length` for every input; context assembly's
// truncation decisions depend on the exact count.
const stats = __tokenCacheStats();

const FIXED_CASES = [
	"",
	"hello world",
	"a".repeat(5000),
	" ".repeat(300),
	"\n\n\r\n\t  \n",
	"Error: unexpected <|endoftext|> in <|fim_prefix|> output <|endofprompt|>",
	"/usr/local/lib/node_modules/@bound/agent/src/context-assembly.ts:1956:358f",
	"東海道新幹線 のぞみ 号 — 新大阪 行き",
	"emoji 🚆🚄🚅 and ZWJ 👩‍👩‍👧‍👦 sequence",
	"lone surrogates \ud800 and \udfff here",
	"0123456789012345678901234567890 1e6 3.14159 -42",
	"don't won't I'LL they'RE we'Ve",
	'{"type":"tool_use","id":"toolu_1","input":{"command":"ls -la"}}',
	"x\u0000y\u0001z\u007f\u0080\u00ff",
	"Ελληνικά кириллица العربية עברית हिन्दी",
	"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbb",
];

describe("fast cl100k counter equals js-tiktoken", () => {
	afterAll(() => stats.useReferenceTokenizer(false));

	it("matches on fixed edge cases", () => {
		for (const text of FIXED_CASES) {
			expect(stats.fastCount(text)).toBe(stats.referenceCount(text));
		}
	});

	it("matches on arbitrary unicode strings", () => {
		fc.assert(
			fc.property(fc.string({ unit: "binary", maxLength: 400 }), (text) => {
				return stats.fastCount(text) === stats.referenceCount(text);
			}),
			{ numRuns: 400 },
		);
	});

	it("matches on arbitrary UTF-16 code units (lone surrogates included)", () => {
		fc.assert(
			fc.property(
				fc.string({
					unit: fc.integer({ min: 0, max: 0xffff }).map((c) => String.fromCharCode(c)),
					maxLength: 200,
				}),
				(text) => {
					return stats.fastCount(text) === stats.referenceCount(text);
				},
			),
			{ numRuns: 300 },
		);
	});

	it("matches on long identifier/number/path prose", () => {
		const word = fc.oneof(
			fc.stringMatching(/^[a-z]{2,12}$/),
			fc.nat({ max: 10_000_000 }).map(String),
			fc.stringMatching(/^\/[a-z]{1,8}\/[a-zA-Z_]{1,10}\.ts$/),
			fc.constantFrom(" ", "\n", "  ", "\t", ", ", ". ", "()", "{}", "=>", "<|endoftext|>"),
		);
		fc.assert(
			fc.property(fc.array(word, { maxLength: 300 }), (words) => {
				const text = words.join(" ");
				return stats.fastCount(text) === stats.referenceCount(text);
			}),
			{ numRuns: 150 },
		);
	});

	it("countTokens is mode-independent after the memo caches reset", () => {
		const text = FIXED_CASES.join("\n");
		stats.useReferenceTokenizer(true);
		const reference = countTokens(text);
		stats.useReferenceTokenizer(false);
		expect(countTokens(text)).toBe(reference);
	});
});

import { Tiktoken } from "js-tiktoken/lite";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

/**
 * Minimal structural type for content blocks.
 * Satisfied by ContentBlock from @bound/llm without requiring the import.
 */
interface TokenCountableBlock {
	type: string;
	text?: string;
	[key: string]: unknown;
}

let encoding: Tiktoken | null = null;

/** Reference js-tiktoken encoder; only constructed by tests that compare against it. */
function getReferenceEncoding(): Tiktoken {
	if (!encoding) {
		encoding = new Tiktoken(cl100k_base);
	}
	return encoding;
}

/**
 * Exact cl100k_base token COUNTER, equivalent to
 * `new Tiktoken(cl100k_base).encode(text, [], []).length` but several times
 * faster on first-seen text.
 *
 * js-tiktoken's BPE keys its rank map on `bytes.join(",")`, so every regex
 * piece pays a TextEncoder allocation plus a string join for the whole-piece
 * lookup, and every merge round of `bytePairMerge` re-slices and re-joins
 * EVERY adjacent pair (quadratic allocations per piece). Cold context assembly
 * tokenizes the whole thread history once after a restart, and that path was
 * dominated by those allocations (#677).
 *
 * This counter keeps the same pre-tokenization regex and the same greedy merge
 * rule (lowest rank first, lowest index on ties — js-tiktoken's strict `<`), so
 * the resulting token count is identical; equivalence is property-tested
 * against js-tiktoken in tokens.test.ts. Differences are representation only:
 * the rank map is keyed by "binary strings" (one char per UTF-8 byte, so ASCII
 * pieces are their own key with no encoding step), adjacent-pair ranks are
 * cached and only the two neighbours of a merge are re-ranked, and per-piece
 * counts are memoized (prose repeats words heavily).
 *
 * Special-token strings are counted as ordinary text, matching
 * `encode(text, [], [])` (see memoizedEncodeLength).
 */
let byteRanks: Map<string, number> | null = null;
let pieceRegex: RegExp | null = null;

function getByteRanks(): Map<string, number> {
	if (byteRanks) return byteRanks;
	const ranks = new Map<string, number>();
	for (const line of cl100k_base.bpe_ranks.split("\n")) {
		if (line.length === 0) continue;
		const fields = line.split(" ");
		const offset = Number.parseInt(fields[1] ?? "", 10);
		for (let i = 2; i < fields.length; i++) {
			// atob yields a latin1 string with one char per decoded byte.
			ranks.set(atob(fields[i] as string), offset + i - 2);
		}
	}
	byteRanks = ranks;
	return ranks;
}

const utf8Encoder = new TextEncoder();

function isAscii(piece: string): boolean {
	for (let i = 0; i < piece.length; i++) {
		if (piece.charCodeAt(i) > 0x7f) return false;
	}
	return true;
}

function toByteString(piece: string): string {
	if (isAscii(piece)) return piece;
	// TextEncoder replaces lone surrogates with U+FFFD, exactly as js-tiktoken does.
	const bytes = utf8Encoder.encode(piece);
	let out = "";
	for (let i = 0; i < bytes.length; i += 4096) {
		out += String.fromCharCode(...bytes.subarray(i, i + 4096));
	}
	return out;
}

/**
 * Token count of one BPE piece (byte string not itself a rank).
 *
 * Same greedy rule as js-tiktoken's `bytePairMerge` (merge the lowest-ranked
 * adjacent pair, lowest index on ties), but parts live in a linked list and
 * candidate pairs in a min-heap keyed on (rank, start). A linear min-scan plus
 * array splice per merge is quadratic in the piece length; one regex piece can
 * be a 100k-character run of letters or digits (minified code, hex, base64
 * without `+`/`/`), which took seconds. The heap makes it O(n log n).
 */
function bytePairCount(piece: string, ranks: Map<string, number>): number {
	const n = piece.length;
	if (n === 1) return 1;
	const ids0 = getByteIds(ranks);
	// Part k spans [k, next[k]); next[k] === n marks the last part.
	const next = new Int32Array(n);
	const prev = new Int32Array(n);
	const ids = new Int32Array(n);
	for (let i = 0; i < n; i++) {
		next[i] = i + 1;
		prev[i] = i - 1;
		ids[i] = ids0[piece.charCodeAt(i)] as number;
	}
	const alive = new Uint8Array(n).fill(1);
	// rank[k]: rank of part k merged with its successor.
	const rank = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
	const heapRank: number[] = [];
	const heapStart: number[] = [];
	const less = (a: number, b: number): boolean =>
		(heapRank[a] as number) < (heapRank[b] as number) ||
		(heapRank[a] === heapRank[b] && (heapStart[a] as number) < (heapStart[b] as number));
	const swap = (a: number, b: number): void => {
		const r = heapRank[a] as number;
		heapRank[a] = heapRank[b] as number;
		heapRank[b] = r;
		const s = heapStart[a] as number;
		heapStart[a] = heapStart[b] as number;
		heapStart[b] = s;
	};
	const push = (r: number, start: number): void => {
		heapRank.push(r);
		heapStart.push(start);
		let i = heapRank.length - 1;
		while (i > 0) {
			const parent = (i - 1) >> 1;
			if (!less(i, parent)) break;
			swap(i, parent);
			i = parent;
		}
	};
	const pop = (): void => {
		const last = heapRank.length - 1;
		swap(0, last);
		heapRank.pop();
		heapStart.pop();
		let i = 0;
		for (;;) {
			const l = 2 * i + 1;
			const r = l + 1;
			let m = i;
			if (l < heapRank.length && less(l, m)) m = l;
			if (r < heapRank.length && less(r, m)) m = r;
			if (m === i) break;
			swap(i, m);
			i = m;
		}
	};
	const rerank = (k: number): void => {
		const j = next[k] as number;
		const r =
			j < n
				? pairRank(piece, k, next[j] as number, ids[k] as number, ids[j] as number, ranks)
				: Number.POSITIVE_INFINITY;
		rank[k] = r;
		if (r !== Number.POSITIVE_INFINITY) push(r, k);
	};
	for (let k = 0; k < n - 1; k++) rerank(k);
	let parts = n;
	while (heapRank.length > 0) {
		const r = heapRank[0] as number;
		const k = heapStart[0] as number;
		pop();
		// Stale entry: the part was absorbed, or its pair was re-ranked.
		if (alive[k] === 0 || rank[k] !== r) continue;
		const j = next[k] as number;
		alive[j] = 0;
		const after = next[j] as number;
		next[k] = after;
		if (after < n) prev[after] = k;
		// A rank is the merged token's id.
		ids[k] = r;
		parts--;
		rerank(k);
		const p = prev[k] as number;
		if (p >= 0) rerank(p);
	}
	// Every part is a single byte or a merged token, so each has a rank and
	// js-tiktoken's `.filter(x => x != null)` drops nothing.
	return parts;
}

/**
 * Rank of the token formed by joining adjacent parts with token ids `a` and `b`
 * (the bytes `piece[start, end)`), or +Infinity when the join is not a token.
 *
 * A token id fixes its bytes, so the pair `(a, b)` determines the answer. Cold
 * assembly of a long thread runs the merge on hundreds of thousands of distinct
 * pieces (#677); keying the lookup on two integers instead of a freshly sliced
 * and hashed substring is where that time went.
 */
function pairRank(
	piece: string,
	start: number,
	end: number,
	a: number,
	b: number,
	ranks: Map<string, number>,
): number {
	// Open-addressed table keyed on (a, b): a Map<number, number> keyed on
	// `a * 2^17 + b` boxes keys above 2^31 as doubles, and that hashing was the
	// merge loop's largest remaining cost at the production shape (#677).
	let slot = (Math.imul(a, 0x9e3779b1) ^ Math.imul(b, 0x85ebca77)) & PAIR_SLOT_MASK;
	for (;;) {
		const ka = pairKeyA[slot] as number;
		if (ka === -1) break;
		if (ka === a && pairKeyB[slot] === b) return pairRankAt[slot] as number;
		slot = (slot + 1) & PAIR_SLOT_MASK;
	}
	const r = ranks.get(piece.slice(start, end)) ?? Number.POSITIVE_INFINITY;
	if (pairCount >= PAIR_CACHE_MAX) {
		pairKeyA.fill(-1);
		pairCount = 0;
		return r;
	}
	pairKeyA[slot] = a;
	pairKeyB[slot] = b;
	pairRankAt[slot] = r;
	pairCount++;
	return r;
}

/** Pair-rank table slots; kept at most half full so probes stay short. */
const PAIR_SLOTS = 1 << 21;
const PAIR_SLOT_MASK = PAIR_SLOTS - 1;
const PAIR_CACHE_MAX = PAIR_SLOTS >> 1;
const pairKeyA = new Int32Array(PAIR_SLOTS).fill(-1);
const pairKeyB = new Int32Array(PAIR_SLOTS);
const pairRankAt = new Float64Array(PAIR_SLOTS);
let pairCount = 0;
let byteIds: Int32Array | null = null;

/** Token id of each single byte; cl100k has a token for all 256. */
function getByteIds(ranks: Map<string, number>): Int32Array {
	if (byteIds) return byteIds;
	const ids = new Int32Array(256);
	for (let b = 0; b < 256; b++) {
		const id = ranks.get(String.fromCharCode(b));
		if (id === undefined) throw new Error(`cl100k has no token for byte ${b}`);
		ids[b] = id;
	}
	byteIds = ids;
	return ids;
}

/**
 * Byte length at or below which a piece is merged by {@link smallBytePairCount}.
 * Most first-seen pieces are short words, identifiers and digit runs; the heap
 * path's per-call typed-array and closure allocations dominated their cost.
 */
const SMALL_PIECE_MAX = 32;
const smallStarts = new Int32Array(SMALL_PIECE_MAX + 1);
const smallIds = new Int32Array(SMALL_PIECE_MAX);
const smallPairRanks = new Float64Array(SMALL_PIECE_MAX);

/**
 * Same greedy merge as {@link bytePairCount} (lowest rank first, lowest index on
 * ties) for short pieces: a linear min-scan over reused module buffers.
 * Quadratic, so length-capped.
 */
function smallBytePairCount(piece: string, ranks: Map<string, number>): number {
	const n = piece.length;
	if (n === 1) return 1;
	const ids0 = getByteIds(ranks);
	const starts = smallStarts;
	const ids = smallIds;
	const pairRanks = smallPairRanks;
	for (let i = 0; i < n; i++) {
		starts[i] = i;
		ids[i] = ids0[piece.charCodeAt(i)] as number;
	}
	starts[n] = n;
	for (let i = 0; i < n - 1; i++) {
		pairRanks[i] = pairRank(piece, i, i + 2, ids[i] as number, ids[i + 1] as number, ranks);
	}
	// Part i spans [starts[i], starts[i + 1]); pair i joins parts i and i + 1.
	let parts = n;
	while (parts > 1) {
		let best = Number.POSITIVE_INFINITY;
		let at = -1;
		for (let i = 0; i < parts - 1; i++) {
			const r = pairRanks[i] as number;
			if (r < best) {
				best = r;
				at = i;
			}
		}
		if (at < 0) break;
		// A rank is the merged token's id.
		ids[at] = best;
		for (let i = at + 1; i < parts - 1; i++) ids[i] = ids[i + 1] as number;
		for (let i = at + 1; i < parts; i++) starts[i] = starts[i + 1] as number;
		for (let i = at; i < parts - 2; i++) pairRanks[i] = pairRanks[i + 1] as number;
		parts--;
		if (at < parts - 1) {
			pairRanks[at] = pairRank(
				piece,
				starts[at] as number,
				starts[at + 2] as number,
				ids[at] as number,
				ids[at + 1] as number,
				ranks,
			);
		}
		if (at > 0) {
			pairRanks[at - 1] = pairRank(
				piece,
				starts[at - 1] as number,
				starts[at + 1] as number,
				ids[at - 1] as number,
				ids[at] as number,
				ranks,
			);
		}
	}
	return parts;
}

const PIECE_CACHE_MAX = 200_000;
const pieceCache = new Map<string, number>();

const NON_ASCII = /[\u0080-\uffff]/;
const C_LETTER = 1;
const C_DIGIT = 2;
const C_NEWLINE = 3;
const C_SPACE = 4;
const C_OTHER = 5;
/** cl100k regex class of each ASCII char: `\p{L}`, `\p{N}`, `[\r\n]`, other `\s`, the rest. */
const asciiClass = (() => {
	const cls = new Uint8Array(128).fill(C_OTHER);
	for (let c = 0x41; c <= 0x5a; c++) cls[c] = C_LETTER;
	for (let c = 0x61; c <= 0x7a; c++) cls[c] = C_LETTER;
	for (let c = 0x30; c <= 0x39; c++) cls[c] = C_DIGIT;
	cls[0x0a] = C_NEWLINE;
	cls[0x0d] = C_NEWLINE;
	for (const c of [0x09, 0x0b, 0x0c, 0x20]) cls[c] = C_SPACE;
	return cls;
})();

/** Length of the cl100k contraction (`'s`, `'re`, ...) at `i`, or 0. */
function contractionLength(text: string, i: number): number {
	const a = text.charCodeAt(i + 1) | 0x20;
	if (a === 0x73 || a === 0x74 || a === 0x6d || a === 0x64) return 2; // s t m d
	const b = text.charCodeAt(i + 2) | 0x20;
	if ((a === 0x72 || a === 0x76) && b === 0x65) return 3; // re ve
	if (a === 0x6c && b === 0x6c) return 3; // ll
	return 0;
}

/**
 * cl100k pre-tokenization of pure-ASCII text, piece for piece what
 * `text.match(cl100k_base.pat_str)` returns, without the regex engine (#677).
 * The pattern's alternatives, tried in order at each position:
 *
 *   1. `'s|'t|'re|'ve|'m|'ll|'d` (any letter case)
 *   2. `[^\r\n\p{L}\p{N}]?\p{L}+`  one optional non-newline, non-alnum prefix
 *   3. `\p{N}{1,3}`
 *   4. ` ?[^\s\p{L}\p{N}]+[\r\n]*`
 *   5. `\s*[\r\n]+`  a whitespace run up to and including its last newline
 *   6. `\s+(?!\S)`  a whitespace run minus the char before the next non-space
 *   7. `\s+`
 *
 * Callers must pass ASCII only; the property test pins equivalence to the regex.
 */
function asciiPieces(text: string): string[] {
	const n = text.length;
	const cls = asciiClass;
	const out: string[] = [];
	let i = 0;
	while (i < n) {
		const c = text.charCodeAt(i);
		const k = cls[c] as number;
		let j: number;
		if (c === 0x27 && i + 1 < n) {
			const len = contractionLength(text, i);
			if (len > 0) {
				out.push(text.slice(i, i + len));
				i += len;
				continue;
			}
		}
		if (k === C_LETTER) {
			j = i + 1;
			while (j < n && cls[text.charCodeAt(j)] === C_LETTER) j++;
		} else if (
			k !== C_NEWLINE &&
			k !== C_DIGIT &&
			i + 1 < n &&
			cls[text.charCodeAt(i + 1)] === C_LETTER
		) {
			j = i + 2;
			while (j < n && cls[text.charCodeAt(j)] === C_LETTER) j++;
		} else if (k === C_DIGIT) {
			j = i + 1;
			const max = Math.min(n, i + 3);
			while (j < max && cls[text.charCodeAt(j)] === C_DIGIT) j++;
		} else if (
			k === C_OTHER ||
			(c === 0x20 && i + 1 < n && cls[text.charCodeAt(i + 1)] === C_OTHER)
		) {
			j = k === C_OTHER ? i + 1 : i + 2;
			while (j < n && cls[text.charCodeAt(j)] === C_OTHER) j++;
			while (j < n && cls[text.charCodeAt(j)] === C_NEWLINE) j++;
		} else {
			// Whitespace run [i, end).
			let end = i;
			let lastNewline = -1;
			for (; end < n; end++) {
				const e = cls[text.charCodeAt(end)];
				if (e === C_NEWLINE) lastNewline = end;
				else if (e !== C_SPACE) break;
			}
			if (lastNewline >= 0) j = lastNewline + 1;
			else if (end === n || end - i === 1) j = end;
			else j = end - 1;
		}
		out.push(text.slice(i, j));
		i = j;
	}
	return out;
}

function getPieceRegex(): RegExp {
	if (!pieceRegex) pieceRegex = new RegExp(cl100k_base.pat_str, "ug");
	return pieceRegex;
}

function regexPieces(text: string): string[] {
	return text.match(getPieceRegex()) ?? [];
}

function fastEncodeLength(text: string): number {
	const ranks = getByteRanks();
	// ASCII text (most history: code, JSON, English) skips the regex engine.
	// Otherwise `match` with the global flag returns every piece in one native
	// call; it is markedly cheaper than an `exec` loop (#677).
	const allAscii = !NON_ASCII.test(text);
	const pieces = allAscii ? asciiPieces(text) : regexPieces(text);
	let total = 0;
	for (let i = 0; i < pieces.length; i++) {
		const piece = pieces[i] as string;
		if (piece.length === 0) continue;
		// Most pieces are ASCII and a token on their own: one rank lookup settles
		// them without touching the piece cache (#677). The ASCII check matters:
		// rank keys are byte strings, so a U+0080-U+00FF char would alias a byte.
		const ascii = allAscii || isAscii(piece);
		if (ascii && ranks.has(piece)) {
			total++;
			continue;
		}
		const cached = pieceCache.get(piece);
		if (cached !== undefined) {
			total += cached;
			continue;
		}
		const bytes = ascii ? piece : toByteString(piece);
		const count = ranks.has(bytes)
			? 1
			: bytes.length <= SMALL_PIECE_MAX
				? smallBytePairCount(bytes, ranks)
				: bytePairCount(bytes, ranks);
		// Bound retained key lengths too; large unique pieces rarely recur.
		if (piece.length <= 64) {
			if (pieceCache.size >= PIECE_CACHE_MAX) pieceCache.clear();
			pieceCache.set(piece, count);
		}
		total += count;
	}
	return total;
}

function referenceEncodeLength(text: string): number {
	return getReferenceEncoding().encode(text, [], []).length;
}

let encodeLength: (text: string) => number = fastEncodeLength;

/**
 * Bounded LRU cache for token counts, keyed on the exact input string.
 *
 * `js-tiktoken/lite` is a pure-JS BPE tokenizer that runs at a flat
 * ~8k chars/sec regardless of content. Context assembly counts the same
 * message content several times per cold rebuild (budget validation,
 * truncation, metric recording), and re-counts the full thread history on
 * every cold-cache turn — so identical strings are re-encoded constantly.
 * Memoizing the count is lossless (token count is a pure function of the
 * string) and collapses those repeats to a single encode.
 *
 * The cache is bounded by total cached CONTENT BYTES (sum of key string
 * lengths), not entry count. A prior 1024-ENTRY bound thrashed on large
 * threads: a thread with >1024 distinct message contents (observed: 1,623
 * distinct on a 1,640-message thread; 39k+ on the largest) overflowed the
 * cache within a single full-history pass, dropping the hit rate to ~1%.
 * Every one of the ~4-8 full-history token passes per cold assembly then
 * re-encoded the entire multi-MB history from scratch (~1.5s/pass), pegging
 * a CPU core for 80-110s. A byte bound sized above a realistic thread's
 * distinct-content footprint keeps the whole working set resident so the hit
 * rate stays high across every pass, while still capping worst-case memory
 * (Map insertion order = LRU; a hit refreshes recency, overflow evicts oldest
 * until back under budget).
 */
const TOKEN_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const tokenCache = new Map<string, number>();
let tokenCacheBytes = 0;
let tokenCacheHits = 0;
let tokenCacheMisses = 0;
let encodeObserver: ((text: string) => void) | undefined;

function memoizedEncodeLength(text: string): number {
	const cached = tokenCache.get(text);
	if (cached !== undefined) {
		// Refresh LRU recency: re-insert moves the key to the newest position.
		tokenCache.delete(text);
		tokenCache.set(text, cached);
		tokenCacheHits++;
		return cached;
	}
	encodeObserver?.(text);
	// Encode special-token strings (`<|endoftext|>`, `<|fim_prefix|>`, ...) as
	// ordinary text. js-tiktoken's default throws on them, and message content
	// is arbitrary user/tool text, so one literal occurrence would make every
	// later context assembly over that thread fail.
	const count = encodeLength(text);
	tokenCache.set(text, count);
	tokenCacheBytes += text.length;
	tokenCacheMisses++;
	// Evict oldest entries until back under the byte budget. A single entry
	// larger than the whole budget is still cached (then immediately evicted on
	// the next insert) rather than looping forever.
	while (tokenCacheBytes > TOKEN_CACHE_MAX_BYTES && tokenCache.size > 1) {
		const oldest = tokenCache.keys().next().value;
		if (oldest === undefined) break;
		tokenCache.delete(oldest);
		tokenCacheBytes -= oldest.length;
	}
	return count;
}

/**
 * Count tokens in a plain text string using cl100k_base encoding.
 * Labeled "estimated" in UI because cl100k_base approximates Claude's tokenizer (~5-10% variance).
 * Returns 0 for empty strings. Results are memoized (see {@link memoizedEncodeLength}).
 */
export function countTokens(text: string): number {
	if (text.length === 0) return 0;
	return memoizedEncodeLength(text);
}

/**
 * Fixed token estimate for an inline image/document block, in lieu of running
 * tiktoken over its base64 payload.
 *
 * A block's `source.data` holds base64 bytes (often multiple MB). Feeding that
 * to the BPE tokenizer is BOTH wrong and catastrophically slow: base64
 * tokenizes at roughly one token per character, so a 5 MB image would report
 * ~5M "tokens" and take tens of seconds through the pure-JS encoder (observed:
 * a single cold assembly with 37 hydrated file_ref blocks spent 51s here). The
 * model does not bill an image by its base64 length anyway — vision models use
 * a fixed per-image/tile formula. This flat estimate is a coarse stand-in that
 * keeps the budget gate roughly honest without the pathological encode. The
 * exact value is not load-bearing (the estimate already carries ±10-15%
 * cl100k-vs-real variance and a downstream safety margin); it just must not be
 * the base64 length.
 */
const IMAGE_BLOCK_TOKEN_ESTIMATE = 1_600;

/**
 * Thinking-block fields that never reach the provider as billed input.
 *
 * `signature` is the Anthropic/Bedrock cryptographic proof over the reasoning
 * text. It is echoed back for verification but is not tokenized as input, and
 * since adaptive thinking with block binding it runs to ~9k characters per
 * block, so counting it inflated the history estimate by roughly 2x on long
 * threads (#819). `reasoning_origin` is a Bound-local provenance stamp that is
 * never serialized onto the wire at all.
 */
const UNBILLED_THINKING_FIELDS = ["signature", "reasoning_origin"] as const;

/**
 * Count tokens in message content (string or content block array).
 * For text blocks, counts tokens of the text content.
 * For image/document blocks, uses a fixed estimate (see
 * {@link IMAGE_BLOCK_TOKEN_ESTIMATE}) rather than tokenizing the base64 payload.
 * For thinking blocks, omits the fields in {@link UNBILLED_THINKING_FIELDS}.
 * For other block types (tool_use, etc.), counts tokens of the JSON representation.
 */
export function countContentTokens(content: string | TokenCountableBlock[]): number {
	if (typeof content === "string") return countTokens(content);
	return content.reduce((sum, block) => {
		if (block.type === "text" && typeof block.text === "string")
			return sum + countTokens(block.text);
		// Never tokenize an image/document base64 payload — see
		// IMAGE_BLOCK_TOKEN_ESTIMATE. Count the small structural fields (type,
		// media_type, title, filename, description) so those still register, but
		// omit the `source`/`data` bytes.
		if (block.type === "image" || block.type === "document") {
			const { source, data, ...rest } = block as TokenCountableBlock & {
				source?: unknown;
				data?: unknown;
			};
			return sum + IMAGE_BLOCK_TOKEN_ESTIMATE + countTokens(JSON.stringify(rest));
		}
		if (block.type === "thinking") {
			const billed: Record<string, unknown> = { ...block };
			for (const field of UNBILLED_THINKING_FIELDS) delete billed[field];
			return sum + countTokens(JSON.stringify(billed));
		}
		return sum + countTokens(JSON.stringify(block));
	}, 0);
}

/**
 * Per-message token-count cache keyed by message IDENTITY — `${id} ${modifiedAt}`
 * — rather than by content bytes.
 *
 * The content cache above is defeated by cross-thread churn: a large thread's
 * distinct contents (multi-MB) get evicted from the 64 MB byte budget as soon
 * as a few OTHER large threads are counted, so the next COLD context rebuild of
 * that thread re-encodes its entire history from scratch (measured: hit rate
 * back to ~1%, ~2s per full-history pass, pegging a core for ~100s on the
 * biggest threads). Because assembly loads the full thread and tokenizes it to
 * decide truncation, this fires on every cold rebuild.
 *
 * Keying on `(id, modifiedAt)` makes each entry tiny (a UUID + int, ~50 bytes
 * vs multi-KB content), so this cache holds ~100x more messages in the same
 * memory and survives cross-thread churn. Messages are append-only and their
 * content is immutable EXCEPT redaction, which bumps `modified_at` (see
 * redaction.ts) — so folding `modifiedAt` into the key auto-invalidates a
 * redacted message. A message is thus tiktoken-encoded once ever (until
 * redacted), not once per cold rebuild.
 *
 * Bounded by ENTRY COUNT (safe because entries are tiny and fixed-size, unlike
 * variable-length content). LRU: a hit refreshes recency; overflow evicts the
 * oldest.
 *
 * The cap must exceed the cluster's total live message count, or a single large
 * thread's rebuild evicts another thread's entries and the cross-thread-churn
 * survival property is lost. At ~60 bytes/entry (UUID key + int), 500k entries
 * is ~30 MB worst case — comparable to the content cache but far more useful,
 * since these entries are tiny and identity-stable rather than multi-KB content.
 * (Observed live: ~309k total messages; the largest thread ~40k.)
 */
const TOKEN_ID_CACHE_MAX = 500_000;
const tokenIdCache = new Map<string, number>();
let tokenIdCacheHits = 0;
let tokenIdCacheMisses = 0;

/**
 * Count tokens for a message's content, memoized by message identity.
 * Lossless: on a miss it delegates to `countContentTokens` (which itself
 * memoizes the raw encode by content), so the returned count is identical to
 * calling `countContentTokens(content)` directly.
 *
 * `id` and `modifiedAt` come from the `messages` row. Callers that lack a
 * stable identity (freshly-built injected messages) should call
 * `countContentTokens` directly instead.
 */
export function countContentTokensById(
	id: string,
	modifiedAt: string,
	content: string | TokenCountableBlock[],
): number {
	const key = `${id} ${modifiedAt}`;
	const cached = tokenIdCache.get(key);
	if (cached !== undefined) {
		tokenIdCache.delete(key);
		tokenIdCache.set(key, cached);
		tokenIdCacheHits++;
		return cached;
	}
	const count = countContentTokens(content);
	tokenIdCache.set(key, count);
	tokenIdCacheMisses++;
	if (tokenIdCache.size > TOKEN_ID_CACHE_MAX) {
		const oldest = tokenIdCache.keys().next().value;
		if (oldest !== undefined) tokenIdCache.delete(oldest);
	}
	return count;
}

/**
 * Test-only introspection into the token-count memoization caches.
 * Not part of the public token-counting contract; exposed so tests can
 * assert cache behavior deterministically rather than via flaky timing.
 */
export function __tokenCacheStats(): {
	size: number;
	bytes: number;
	maxBytes: number;
	hits: number;
	misses: number;
	has(text: string): boolean;
	idSize: number;
	idMaxEntries: number;
	idHits: number;
	idMisses: number;
	hasId(id: string, modifiedAt: string): boolean;
	setEncodeObserver(observer: ((text: string) => void) | undefined): void;
	/** js-tiktoken's own count, the reference the fast counter must equal. */
	referenceCount(text: string): number;
	/** The production (fast) counter, bypassing every memo cache except per-piece. */
	fastCount(text: string): number;
	/** The hand-written ASCII pre-tokenizer; ASCII input only. */
	asciiPieces(text: string): string[];
	/** The cl100k pre-tokenization regex's pieces. */
	regexPieces(text: string): string[];
	/**
	 * Route every count through js-tiktoken (`true`) or the fast counter
	 * (`false`), clearing all memo caches so no count leaks across modes.
	 */
	useReferenceTokenizer(on: boolean): void;
} {
	return {
		size: tokenCache.size,
		bytes: tokenCacheBytes,
		maxBytes: TOKEN_CACHE_MAX_BYTES,
		hits: tokenCacheHits,
		misses: tokenCacheMisses,
		has: (text: string) => tokenCache.has(text),
		idSize: tokenIdCache.size,
		idMaxEntries: TOKEN_ID_CACHE_MAX,
		idHits: tokenIdCacheHits,
		idMisses: tokenIdCacheMisses,
		hasId: (id: string, modifiedAt: string) => tokenIdCache.has(`${id} ${modifiedAt}`),
		setEncodeObserver: (observer) => {
			encodeObserver = observer;
		},
		referenceCount: referenceEncodeLength,
		fastCount: fastEncodeLength,
		asciiPieces,
		regexPieces,
		useReferenceTokenizer: (on: boolean) => {
			encodeLength = on ? referenceEncodeLength : fastEncodeLength;
			tokenCache.clear();
			tokenCacheBytes = 0;
			tokenIdCache.clear();
			pieceCache.clear();
		},
	};
}

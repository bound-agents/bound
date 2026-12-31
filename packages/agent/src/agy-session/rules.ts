/**
 * Rules files for an agy session (R-ET88, R-ET89).
 *
 * The persona and operating instructions go to `AGENTS.md` first. A rules
 * file is truncated by agy beyond 24,000 bytes, so longer text continues in
 * further rules files marked `trigger: always_on`. agy also caps all rules
 * together at 20,000 tokens; text past that budget is returned as overflow,
 * which the renderer puts at the start of the session.
 */

import { countTokens } from "@bound/shared";

export const RULES_FILE_MAX_BYTES = 24_000;
export const RULES_TOKEN_BUDGET = 20_000;

interface AgyRulesFile {
	/** `AGENTS.md`, or a file name under the harness's `config/rules` folder. */
	name: string;
	content: string;
}

export interface AgyRules {
	/** `AGENTS.md` first, then the further always-on rules files in order. */
	files: AgyRulesFile[];
	/** Identity text that did not fit the token budget; empty when all fit. */
	overflow: string;
}

const byteLength = (s: string): number => Buffer.byteLength(s, "utf8");

function extraRulesHeader(n: number): string {
	return `---\ntrigger: always_on\ndescription: Operating instructions, part ${n}\n---\n`;
}

/** Index of the largest prefix of `text` that passes `fits`, at a code point boundary. */
function largestPrefix(text: string, fits: (prefix: string) => boolean): number {
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (fits(text.slice(0, mid))) lo = mid;
		else hi = mid - 1;
	}
	return safeCut(text, lo);
}

/** Move a cut back so it does not split a surrogate pair. */
export function safeCut(text: string, at: number): number {
	if (at > 0 && at < text.length) {
		const c = text.charCodeAt(at - 1);
		if (c >= 0xd800 && c <= 0xdbff) return at - 1;
	}
	return at;
}

/** Prefer ending a chunk at a line break in its second half. */
function preferLineBreak(text: string, cut: number): number {
	if (cut >= text.length) return cut;
	const nl = text.lastIndexOf("\n", cut - 1);
	return nl >= cut / 2 ? nl + 1 : cut;
}

export function splitRules(identity: string): AgyRules {
	const files: AgyRulesFile[] = [];
	let rest = identity;
	let tokens = 0;
	while (rest.length > 0) {
		const header = files.length === 0 ? "" : extraRulesHeader(files.length + 1);
		const room = RULES_TOKEN_BUDGET - tokens;
		const fits = (body: string): boolean => {
			const content = header + body;
			return byteLength(content) <= RULES_FILE_MAX_BYTES && countTokens(content) <= room;
		};
		let cut = largestPrefix(rest, fits);
		if (cut === 0) break;
		// A cut forced by the byte limit may move back to a line break; a cut
		// forced by the token budget is final, the rest is overflow anyway.
		if (cut < rest.length && byteLength(header + rest.slice(0, cut + 1)) > RULES_FILE_MAX_BYTES) {
			cut = preferLineBreak(rest, cut);
		}
		const content = header + rest.slice(0, cut);
		files.push({
			name: files.length === 0 ? "AGENTS.md" : `bound-identity-${files.length + 1}.md`,
			content,
		});
		tokens += countTokens(content);
		rest = rest.slice(cut);
		if (tokens >= RULES_TOKEN_BUDGET) break;
	}
	return { files, overflow: rest };
}

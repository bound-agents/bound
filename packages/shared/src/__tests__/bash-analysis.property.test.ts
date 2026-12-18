import { expect, test } from "bun:test";
import fc from "fast-check";
import { analyzeBashCommand, MAX_BASH_ANALYSIS_INPUT_LENGTH } from "../bash-analysis";

const name = fc.constantFrom("a", "b", "echo", "__proto__", "0", "1", "-1");
const literal = fc.constantFrom(
	"",
	"|",
	"&&",
	";",
	">",
	"#",
	"$(ignored)",
	"`ignored`",
	'"',
	"'",
	"\\",
	"\n",
	"😀",
);
const word = fc.array(literal, { maxLength: 5 }).map((parts) => parts.join(""));
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
const stage = fc.record({ name, word, style: fc.constantFrom("single", "double", "escaped") });

function renderArgument(value: string, style: string): string {
	if (style === "double") return `"${value.replace(/[\\"$`]/g, "\\$&")}"`;
	if (style === "escaped" && value !== "" && !value.includes("\n")) {
		return Array.from(value, (point) => `\\${point}`).join("");
	}
	return quote(value);
}

test("shell punctuation quoted as arguments does not change the script's structural counts", () => {
	const pipeline = fc.record({
		stages: fc.array(stage, { minLength: 1, maxLength: 4 }),
		pipe: fc.constantFrom(" | ", " |& "),
		redirect: fc.option(fc.nat(8), { nil: null }),
	});
	fc.assert(
		fc.property(fc.array(pipeline, { minLength: 3, maxLength: 7 }), (pipelines) => {
			const source = pipelines
				.map(({ stages, pipe, redirect }) =>
					stages
						.map(
							(s, index) =>
								`${s.name} ${renderArgument(s.word, s.style)}` +
								(redirect !== null && index === redirect % stages.length ? " > 'out|;#'" : ""),
						)
						.join(pipe),
				)
				.join("\n# | ignored\n");
			const names = pipelines.flatMap(({ stages }) => stages.map((s) => s.name));
			const depths = pipelines.map(({ stages }) => stages.length).filter((n) => n > 1);
			const redirects = pipelines.filter(({ redirect }) => redirect !== null).length;
			expect(analyzeBashCommand(source)).toEqual({
				parsed: true,
				hasSyntaxError: false,
				length: source.length,
				commandCount: names.length,
				commandNames: [...new Set(names)],
				pipelineCount: depths.length,
				maxPipelineDepth: Math.max(0, ...depths),
				redirectionCount: redirects,
				subshellCount: 0,
				controlFlowCount: 0,
				controlFlowTypes: [],
				heredocCount: 0,
				hereStringCount: 0,
				maxCommandSubstitutionDepth: 0,
				commands: expect.any(Array),
				complexityScore: names.length + 2 * depths.length + redirects,
			});
		}),
		{ numRuns: 80 },
	);
});
test("quoted here-doc delimiters suppress expansion, and malformed calls do not poison the parser", () => {
	fc.assert(
		fc.property(fc.array(fc.tuple(name, fc.boolean()), { minLength: 3, maxLength: 12 }), (ops) => {
			for (const [outer, quoted] of ops) {
				expect(analyzeBashCommand("echo '")).toMatchObject({ parsed: true, hasSyntaxError: true });
				const source = `${outer} <<${quoted ? "'E'" : "E"}\n$(inner) | > #\nE\n`;
				expect(analyzeBashCommand(source)).toMatchObject({
					parsed: true,
					hasSyntaxError: false,
					redirectionCount: 1,
					pipelineCount: 0,
					subshellCount: quoted ? 0 : 1,
					commandCount: quoted ? 1 : 2,
					commandNames: quoted ? [outer] : [outer, "inner"],
				});
			}
		}),
		{ numRuns: 35 },
	);
});

test("Bash input cutoff is inclusive and in UTF-16 units", () => {
	const source = `a '#${"😀".repeat((MAX_BASH_ANALYSIS_INPUT_LENGTH - 6) / 2)}'`;
	for (const extra of [-1, 0, 1]) {
		const padded = source.padEnd(MAX_BASH_ANALYSIS_INPUT_LENGTH + extra);
		const parsed = extra <= 0;
		expect(analyzeBashCommand(padded)).toMatchObject({
			parsed,
			hasSyntaxError: false,
			length: padded.length,
			commandCount: parsed ? 1 : 0,
		});
	}
});

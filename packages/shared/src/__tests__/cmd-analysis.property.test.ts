import { expect, test } from "bun:test";
import fc from "fast-check";
import { analyzeCmdCommand, parseCmdCommand } from "../cmd-analysis";

/** Characters cmd.exe treats specially, plus plain text and the keywords. */
const piece = fc.constantFrom(
	"a",
	"b",
	" ",
	"\t",
	"&",
	"&&",
	"|",
	"||",
	"(",
	")",
	"<",
	">",
	">>",
	"2>&1",
	'"',
	"^",
	"%",
	"%%x",
	"%PATH%",
	"!V!",
	"@",
	":",
	"::",
	"=",
	"==",
	"if ",
	"for ",
	"in ",
	"do ",
	"else ",
	"rem ",
	"goto ",
	"call ",
	"\n",
	"\0",
);
const line = fc.array(piece, { maxLength: 30 }).map((parts) => parts.join(""));

test("the parser and analyzer never throw", () => {
	fc.assert(
		fc.property(fc.oneof(line, fc.string({ maxLength: 60 })), (command) => {
			parseCmdCommand(command);
			analyzeCmdCommand(command);
		}),
		{ numRuns: 2000 },
	);
});

test("the command count never exceeds the commands the line can separate", () => {
	// Every command past the first needs an &/| operator or an else branch.
	fc.assert(
		fc.property(line, (command) => {
			const separators = (command.match(/[&|]/g) ?? []).length;
			const elses = (command.match(/else/gi) ?? []).length;
			expect(analyzeCmdCommand(command).commandCount).toBeLessThanOrEqual(1 + separators + elses);
		}),
		{ numRuns: 2000 },
	);
});

test("simple commands joined by operators count exactly, whatever their quoted arguments hold", () => {
	const argument = fc.constantFrom(
		"x",
		'"a & b"',
		'"c | d"',
		"e^&f",
		"g^|h",
		"%PATH%",
		"%X:&=y%",
		"!V!",
		"^(i^)",
		"X=1",
		">out.txt",
		"2>&1",
	);
	const command = fc
		.tuple(
			fc.constantFrom("dir", "echo", "set", "type", "@echo"),
			fc.array(argument, { maxLength: 3 }),
		)
		.map(([name, args]) => [name, ...args].join(" "));
	const operator = fc.constantFrom(" & ", "&", " && ", " | ", "|", " || ");
	fc.assert(
		fc.property(
			fc.array(command, { minLength: 1, maxLength: 8 }),
			fc.array(operator, { minLength: 8, maxLength: 8 }),
			fc.boolean(),
			(commands, operators, grouped) => {
				let joined = commands.reduce((acc, next, i) => `${acc}${operators[i - 1]}${next}`);
				if (grouped) joined = `(${joined})`;
				const analysis = analyzeCmdCommand(joined);
				expect(analysis).toEqual({
					parsed: true,
					hasSyntaxError: false,
					commandCount: commands.length,
					controlFlowTypes: [],
					commands: expect.any(Array),
				});
			},
		),
	);
});

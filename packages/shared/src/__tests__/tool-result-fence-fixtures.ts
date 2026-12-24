// Make the cut boundaries explicit: 16 retained head lines, then the omitted
// lines, then 16 retained tail lines. The probe is unique in each rendering.
const pad = (lines: string[], length: number) => [
	...lines,
	...Array<string>(length - lines.length).fill(""),
];
const code = "  const tailProbe = 314159;";
const prose = "# Tail probe 314159";

export const toolResultFenceCases = [
	["opener removed", [], ["```js", "// omitted"], [code, "```"]],
	["closer removed", ["```js", "// kept"], ["// omitted", "```"], [prose]],
	["both removed", [], ["```js", "// omitted", "```"], [prose]],
	["different block at the tail", ["```json", "{}"], ["```", "```js"], [code, "```"]],
	["tilde fence with indentation", [], ["  ~~~js", "  // omitted"], [code, "  ~~~~"]],
	[
		"longer fence containing shorter ones",
		[],
		["````js", "```", "```"],
		["```", "```", code, "`````"],
	],
	["unclosed fence", [], ["```js", "// omitted"], [code]],
	["same-language block with a different opener", ["```js", "/*"], ["```", "```js"], [code, "```"]],
	[
		"ordered list opener removed",
		["1. Run this:"],
		["    ```js", "    // omitted"],
		["    const tailProbe = 314159;", "    ```"],
		"    ",
	],
	[
		"list item introduced in the cut",
		[],
		["10. Run this:", "    ```js"],
		["    const tailProbe = 314159;", "    ```"],
		"    ",
	],
	[
		"unordered list",
		["- Run this:", "  ```js"],
		["  // omitted"],
		["  const tailProbe = 314159;", "  ```"],
		"  ",
	],
	[
		"nested list",
		["1. Outer", "   - Inner", "     ```js"],
		["     // omitted"],
		["     const tailProbe = 314159;", "     ```"],
		"     ",
	],
	["blockquote", ["> ```js"], ["> // omitted"], ["> const tailProbe = 314159;", "> ```"], "> "],
	[
		"list inside a blockquote",
		["> 1. Run this:", ">     ```js"],
		[">     // omitted"],
		[">     const tailProbe = 314159;", ">     ```"],
		">     ",
	],
	[
		"list closer removed",
		["1. Run this:", "    ```js"],
		["    // omitted", "    ```", ""],
		["   # Tail probe 314159"],
		"    ",
	],
	[
		"CRLF list opener removed",
		["1. Run this:"],
		["    ~~~js", "    // omitted"],
		["    const tailProbe = 314159;", "    ~~~"],
		"    ",
		true,
	],
	["four-space indentation outside a list", [], ["    ```js"], [prose], ""],
] as const;
export function fenceCaseSource([
	,
	head,
	omitted,
	tail,
	prefix,
	crlf,
]: (typeof toolResultFenceCases)[number]) {
	const keptHead = pad(head.length ? [...head] : ["Head prose"], 16);
	// Keep blockquotes open across the padding; blank list lines need no prefix.
	if (prefix?.startsWith(">")) keptHead.fill(">", head.length);
	const lines = [...keptHead, ...omitted, ...pad([...tail], 15), "End of result"];
	return crlf ? lines.map((line, index) => (index < lines.length - 1 ? `${line}\r` : line)) : lines;
}

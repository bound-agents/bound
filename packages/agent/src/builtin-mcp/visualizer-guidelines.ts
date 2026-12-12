/**
 * Design guidelines for the built-in `bound-visualizer` MCP App (#552a).
 *
 * `read_me` returns only the modules the model asks for, so a chart request
 * does not pay for the diagram, mockup, and art sections. Every module builds on
 * the shared core (widget shell, tokens, streaming-safe ordering), which leads
 * each response once.
 */

/** Guideline modules `read_me` can return. */
export const VISUALIZER_GUIDELINE_MODULES = [
	"diagram",
	"chart",
	"interactive",
	"mockup",
	"art",
] as const;

export type VisualizerGuidelineModule = (typeof VISUALIZER_GUIDELINE_MODULES)[number];

/** Shared rules every widget follows; prepended to every `read_me` response. */
export const VISUALIZER_CORE_GUIDELINES = `# bound-visualizer: core rules

\`show_widget({ title, html, height? })\` renders \`html\` inside a sandboxed frame in the
user's web UI. The frame already holds the host shell: a reset, Bound's paper-and-ink
tokens as CSS variables, and the streaming runtime. Send a body fragment, never a full
document (no <html>, <head>, or <body>).

## Streaming order
The fragment renders live while you write it. Order it so every prefix looks right:
1. One <style> block first (short; scoped under a wrapper class).
2. Markup next, top to bottom in reading order.
3. <script> blocks last. Scripts run once, after the whole fragment arrives; they never
   run on a partial render.
Close each element before opening the next sibling where you can; avoid giant inline
attribute values that leave the frame blank for many tokens.

## Tokens (Tokyo Metro, paper and ink)
Use the variables, never raw hex, for anything that should match the UI:
- Surfaces: --paper (page), --paper-2 (raised panel), --paper-3 (sunken/track)
- Ink: --ink (primary text, strokes), --ink-2 (secondary), --ink-3 (labels), --ink-4 (disabled)
- Rules: --rule-soft (borders), --rule-faint (gridlines, dividers)
- Status: --ok, --warn, --err
- Line colors (series, categories, node fills), in Tokyo Metro order: --line-G (amber),
  --line-M (red), --line-H (silver), --line-T (blue), --line-C (green), --line-Y (gold),
  --line-Z (violet), --line-N (teal), --line-F (brown), --line-E (ruby). --accent is the
  single vermilion signal color; use it for one highlight, not a series.
- Type: --font-body (UI sans), --font-display (headings), --font-mono (code, numbers)

## Typography
Body 13-14px in --font-body; labels 11px uppercase with 0.08em letter-spacing in --ink-3;
headings in --font-display, weight 600. Tabular figures (\`font-variant-numeric:
tabular-nums\`) for any column of numbers. Never put text below 10px.

## External code
Only these origins load: https://cdnjs.cloudflare.com, https://esm.sh,
https://cdn.jsdelivr.net, https://unpkg.com. Everything else is blocked by CSP, including
fetch() to APIs and web fonts from other hosts. Prefer hand-written SVG and CSS; reach for a
library only where the module below says to.
`;

const DIAGRAM = `# Module: diagram

Hand-write SVG for flowcharts, architecture, sequence, state, and timeline diagrams.

- Always set \`viewBox\` and \`width="100%"\`; never fixed pixel width/height. Leave 16px of
  padding inside the viewBox so strokes and labels do not clip.
- Lay out on a grid (multiples of 8). Compute box positions before writing markup; keep
  columns aligned and edge lengths consistent.
- Boxes: \`<rect rx="4">\` with fill var(--paper-2), stroke var(--ink), stroke-width 1.5.
  Emphasis node: fill one line color at 18% (\`color-mix(in srgb, var(--line-T) 18%,
  var(--paper))\`) with the full line color as stroke.
- Arrows: define one marker in <defs> and reuse it:
  \`<marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7"
  orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--ink)"/></marker>\`
  then \`marker-end="url(#arr)"\` on a <path> or <line>. End edges at the box border, not its
  center: subtract the half-width/half-height along the edge direction so heads stay visible.
- Route edges orthogonally (H/V path segments) when a straight line would cross a node.
  Label edges with small text on a --paper background rect so labels stay legible over lines.
- Text: \`text-anchor="middle"\` + \`dominant-baseline="middle"\` for centered labels; size
  boxes to the longest label (about 7px per character at 12px).
- Entity-relationship diagrams only: load Mermaid v11 as an ES module and render
  \`erDiagram\` source. Script last:
  \`<pre class="mermaid">erDiagram ...</pre>
  <script type="module">import mermaid from "https://esm.sh/mermaid@11";
  mermaid.initialize({ startOnLoad: false, theme: "neutral" }); await mermaid.run();</script>\`
  Every other diagram type stays hand-written SVG.
`;

const CHART = `# Module: chart

Bar, line, area, scatter, and pie charts.

- Small, static charts (under ~30 marks): hand-write SVG. Axis lines in var(--ink-3),
  gridlines in var(--rule-faint), marks in line colors in a fixed order (--line-T,
  --line-G, --line-C, --line-M, --line-Z, --line-Y).
- Larger or interactive charts: Chart.js 4 UMD from cdnjs, loaded on demand, script last:
  \`<div class="chart"><canvas id="c"></canvas></div>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>
  <script>...new Chart(document.getElementById("c"), config)...</script>\`
- Read colors from the tokens at runtime so the chart matches the UI:
  \`const css = getComputedStyle(document.documentElement);
  const v = (n) => css.getPropertyValue(n).trim();\` then \`v("--line-T")\`, \`v("--ink-3")\`.
  Set \`Chart.defaults.color = v("--ink-2")\`, \`Chart.defaults.borderColor = v("--rule-faint")\`,
  \`Chart.defaults.font.family = v("--font-body")\`.
- Give the canvas a sized wrapper (\`.chart { position: relative; height: 280px; }\`) and set
  \`maintainAspectRatio: false\`; Chart.js otherwise grows the frame without bound.
- Color ramps for sequential data: mix one line color toward --paper in steps
  (\`color-mix(in srgb, var(--line-T) 20%, var(--paper))\` ... 100%). Diverging data: two
  line colors meeting at --paper-3.
- Always label axes and units; put the takeaway in the title, not a legend.
`;

const INTERACTIVE = `# Module: interactive

Calculators, sliders, toggles, explorable explanations.

- Controls are plain HTML: <input type="range">, <select>, <button>. Style them with the
  tokens: 1px var(--rule-soft) border, 3px radius, --paper background, --ink text;
  \`accent-color: var(--line-T)\` for ranges and checkboxes.
- Render the initial state in markup so the widget is meaningful before scripts run, then
  wire behaviour in one trailing <script>. Keep state in a single object and one
  \`render()\` function that updates text/attributes; do not rebuild the DOM on each input.
- Show the computed value next to its control in --font-mono with tabular figures.
- No network calls: fetch() to anything outside the four allowed CDNs is blocked. Embed the
  data you need in the script.
- No storage persistence: localStorage is an in-memory stub that resets on reload.
`;

const MOCKUP = `# Module: mockup

UI mockups and wireframes.

- Build with HTML and CSS (flex/grid), not images. Wrap the mockup in a frame
  (\`border: 1px solid var(--rule-soft); background: var(--paper);\`) so it reads as a
  screen inside the chat.
- Use the tokens for chrome so the mockup feels native; use --paper-3 blocks with
  --ink-4 text for placeholder content and images.
- Keep it to one screen at roughly 360-640px wide; mockups taller than the frame scroll.
- Annotate with numbered callouts (small --line-G circles) and a legend below, rather
  than arrows across the layout.
`;

const ART = `# Module: art

Generative or illustrative pieces.

- Prefer SVG with a viewBox (scales with the frame) or a single <canvas> sized by its wrapper.
- Draw from the line-color palette on --paper; heavy saturated fills fight the UI.
- Animation: CSS keyframes or \`requestAnimationFrame\` in the trailing script. Respect
  \`prefers-reduced-motion\` by pausing or slowing animation.
- Seed any randomness explicitly so a re-render of the same html looks the same.
`;

const MODULE_TEXT: Record<VisualizerGuidelineModule, string> = {
	diagram: DIAGRAM,
	chart: CHART,
	interactive: INTERACTIVE,
	mockup: MOCKUP,
	art: ART,
};

/** True when `name` is a guideline module `read_me` can return. */
export function isVisualizerGuidelineModule(name: string): name is VisualizerGuidelineModule {
	return (VISUALIZER_GUIDELINE_MODULES as readonly string[]).includes(name);
}

/**
 * Build the `read_me` response: the core rules followed by each requested
 * module once, in the order asked. Duplicates collapse.
 */
export function buildVisualizerGuidelines(modules: readonly VisualizerGuidelineModule[]): string {
	const seen = new Set<VisualizerGuidelineModule>();
	const parts = [VISUALIZER_CORE_GUIDELINES];
	for (const module of modules) {
		if (seen.has(module)) continue;
		seen.add(module);
		parts.push(MODULE_TEXT[module]);
	}
	return parts.join("\n");
}

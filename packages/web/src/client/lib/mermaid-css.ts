const FRAGMENT = /^#[\w-]+$/;
const LOCAL_URL = /\burl\(\s*(?:"(#[\w-]+)"|'(#[\w-]+)'|(#[\w-]+))\s*\)/gi;
const SAFE_FUNCTIONS = new Set([
	"rgb",
	"rgba",
	"hsl",
	"hsla",
	"calc",
	"min",
	"max",
	"clamp",
	"translate",
	"translatex",
	"translatey",
	"rotate",
	"scale",
	"matrix",
	"cubic-bezier",
	"steps",
]);

export function isLocalFragment(value: string): boolean {
	return FRAGMENT.test(value);
}

/** Only plain presentation values and explicit local SVG references make it to the SPA. */
export function safePresentationValue(value: string): boolean {
	const localOnly = value.replace(LOCAL_URL, "#local");
	// Reject escapes, comments, custom syntax and quoted content (including
	// image-set's bare string URLs) unless the quotes enclose a plain font name.
	const plain = localOnly.replace(/(["'])[\w -]+\1/g, "name");
	if (!/^[\w\s#.%(),+!*/'-]+$/.test(plain) || plain.includes("/*") || /["']/.test(plain)) {
		return false;
	}
	return [...plain.matchAll(/([\w-]+)\(/g)].every(([, name]) =>
		SAFE_FUNCTIONS.has(name.toLowerCase()),
	);
}

function safeDeclarations(style: CSSStyleDeclaration): string {
	return Array.from(style)
		.filter((name) => !name.startsWith("--") && safePresentationValue(style.getPropertyValue(name)))
		.map((name) => {
			const priority = style.getPropertyPriority(name);
			return `${name}: ${style.getPropertyValue(name)}${priority ? " !important" : ""};`;
		})
		.join(" ");
}

export function sanitizeInlineStyle(doc: Document, value: string): string {
	const detached = doc.createElement("div");
	detached.style.cssText = value;
	return safeDeclarations(detached.style);
}

export function sanitizeDiagramStylesheet(
	view: Window & typeof globalThis,
	value: string,
	scope: string,
): string {
	// Constructed sheets do not load @imports and are never adopted. Rebuild
	// rules instead of serializing arbitrary at-rules, nesting, and declarations.
	try {
		const sheet = new view.CSSStyleSheet();
		sheet.replaceSync(value);
		return Array.from(sheet.cssRules)
			.filter((rule): rule is CSSStyleRule => rule.type === 1)
			.map((rule) => `#${scope} :is(${rule.selectorText}) { ${safeDeclarations(rule.style)} }`)
			.join("\n");
	} catch {
		return "";
	}
}

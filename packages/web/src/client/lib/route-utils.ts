/**
 * Pure route parsing utilities — no svelte/browser dependencies, fully testable.
 */

/**
 * Returns the route string for navigating to a thread (line).
 * e.g. lineRoute("abc") → "/line/abc"
 * Use as href={`#${lineRoute(thread.id)}`} on anchor elements.
 */
export function lineRoute(threadId: string): string {
	return `/line/${threadId}`;
}

export function parseLineRoute(route: string): { threadId: string; from?: string } {
	const [path, queryStr] = route.split("?");
	const threadId = path.split("/")[2] ?? "";
	const fromParam = queryStr ? new URLSearchParams(queryStr).get("from") : null;
	const from = fromParam || undefined;
	return { threadId, from };
}

/**
 * Resolves the sub-section of a consolidated tab route.
 * e.g. routeSection("/depot/skills", "/depot", ["persona", "skills"]) → "skills".
 * A bare base route, an unknown segment, or a route outside `base` resolves to
 * the first (default) section. Query strings are ignored.
 */
export function routeSection<T extends string>(
	route: string,
	base: string,
	sections: readonly T[],
): T {
	const path = route.split("?")[0];
	if (path.startsWith(`${base}/`)) {
		const segment = path.slice(base.length + 1).split("/")[0];
		const match = sections.find((s) => s === segment);
		if (match) return match;
	}
	return sections[0];
}

/** True when `route` is `base` itself or any path beneath it. */
export function isUnderRoute(route: string, base: string): boolean {
	const path = route.split("?")[0];
	return path === base || path.startsWith(`${base}/`);
}

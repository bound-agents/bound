/** BigInt keeps snowflakes exact. Separate numeric and opaque cursors before
 * comparing so mixed triples cannot form cycles or break numeric ties. */
export function compareCursors(a: string, b: string): number {
	// Empty requests replay from the beginning on the built-in connectors.
	if (a === "" || b === "") return a === b ? 0 : a === "" ? -1 : 1;
	const aBig = numericCursor(a);
	const bBig = numericCursor(b);
	if (aBig === undefined) return bBig === undefined ? a.localeCompare(b) : 1;
	if (bBig === undefined) return -1;
	return aBig < bBig ? -1 : aBig > bBig ? 1 : 0;
}

function numericCursor(value: string): bigint | undefined {
	// Empty is a valid opaque cursor, not an alias for the numeric cursor 0.
	if (!value.trim()) return undefined;
	try {
		return BigInt(value);
	} catch {
		return undefined;
	}
}

/** True when the order of the cursor against another numeric one is known. */
export function isNumericCursor(value: string | null | undefined): value is string {
	return value != null && numericCursor(value) !== undefined;
}

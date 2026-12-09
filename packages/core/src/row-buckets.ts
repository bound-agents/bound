/**
 * Deterministic digest buckets for consistency tables (#410).
 *
 * Every row of a consistency table belongs to exactly one of
 * {@link TABLE_DIGEST_BUCKET_COUNT} buckets, derived from its primary key. The
 * bucket function is a polynomial over the Unicode code points of the PK's last
 * four characters, reduced mod the bucket count. It is defined twice — once as
 * a SQLite expression (used by expression indexes, invalidation triggers, and
 * bucket-scoped reads) and once in TypeScript (used when caching row hashes) —
 * and the two must agree for every string.
 *
 * Why hash the PK tail rather than bucket by PK range: `messages.id` and
 * `turns.id` are random v4 UUIDs, so a range split would not keep appends local
 * either, and the UUID tail is uniformly random, which balances buckets. A
 * one-row change therefore dirties exactly one bucket. The cost is that k
 * concurrent writes dirty about min(k, B) buckets.
 *
 * SQLite's `substr` and `unicode` are deterministic built-ins, which is what
 * makes the expression legal in an index. A PK shorter than four characters
 * reads `unicode('')` as NULL, which both sides coalesce to 0.
 */
export const TABLE_DIGEST_BUCKET_COUNT = 64;

const WEIGHTS = [1, 37, 1369, 50653] as const;

/**
 * SQLite expression computing the bucket of `column`. `column` must be a
 * validated identifier or a bound-parameter reference; the returned text is
 * byte-stable so the planner matches it against the expression index.
 */
export function bucketSqlExpression(column: string): string {
	const terms = WEIGHTS.map(
		(weight, index) =>
			`coalesce(unicode(substr(${column}, -${index + 1}, 1)), 0)${weight === 1 ? "" : ` * ${weight}`}`,
	);
	return `((${terms.join(" + ")}) % ${TABLE_DIGEST_BUCKET_COUNT})`;
}

/** TypeScript twin of {@link bucketSqlExpression}. */
export function computePkBucket(pk: string): number {
	// SQLite's TEXT substr() stops at the first NUL; use the same prefix for
	// cache placement so the bucket index agrees with the SQL expression.
	const nul = pk.indexOf("\0");
	const chars = Array.from(nul < 0 ? pk : pk.slice(0, nul));
	let sum = 0;
	for (let index = 0; index < WEIGHTS.length; index++) {
		const char = chars[chars.length - 1 - index];
		sum += (char?.codePointAt(0) ?? 0) * (WEIGHTS[index] ?? 0);
	}
	return sum % TABLE_DIGEST_BUCKET_COUNT;
}

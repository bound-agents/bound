/**
 * Compile-only Kysely builder for typed reads over `bun:sqlite`.
 *
 * Repository functions are synchronous, so Kysely never executes anything: the
 * `DummyDriver` has no connection, and callers compile a query and run
 * `compiled.sql` / `compiled.parameters` through the existing `db.query(...)`.
 * `getOne`, `getAll`, and `withRows` carry the builder's inferred row type.
 */

import type { Database, SQLQueryBindings } from "bun:sqlite";
import { withEventLoopLabel } from "@bound/shared";
import {
	type Compilable,
	DummyDriver,
	Kysely,
	SqliteAdapter,
	SqliteIntrospector,
	SqliteQueryCompiler,
} from "kysely";
import type { BoundDatabase } from "./db-types";

export const queryBuilder = new Kysely<BoundDatabase>({
	dialect: {
		createAdapter: () => new SqliteAdapter(),
		createDriver: () => new DummyDriver(),
		createIntrospector: (db) => new SqliteIntrospector(db),
		createQueryCompiler: () => new SqliteQueryCompiler(),
	},
});

function compileForBun<O>(query: Compilable<O>): { sql: string; params: SQLQueryBindings[] } {
	const compiled = query.compile();
	return { sql: compiled.sql, params: compiled.parameters as SQLQueryBindings[] };
}

/** First row of `query`, or `null` when it matches nothing. */
export function getOne<O>(db: Database, query: Compilable<O>, threadId?: string): O | null {
	return withEventLoopLabel(
		"query",
		() => {
			const { sql, params } = compileForBun(query);
			return db.query<O, SQLQueryBindings[]>(sql).get(...params);
		},
		threadId,
	);
}

/** Every row of `query`, in the order SQLite returns them. */
export function getAll<O>(db: Database, query: Compilable<O>, threadId?: string): O[] {
	return withEventLoopLabel(
		"query",
		() => {
			const { sql, params } = compileForBun(query);
			return db.query<O, SQLQueryBindings[]>(sql).all(...params);
		},
		threadId,
	);
}

/** Consume a lazy read synchronously; the statement is finalized even on early exit. */
export function withRows<O, T>(
	db: Database,
	query: Compilable<O>,
	consume: (rows: Iterable<O>) => T,
	threadId?: string,
): T {
	return withEventLoopLabel(
		"query",
		() => {
			const { sql, params } = compileForBun(query);
			const statement = db.prepare<O, SQLQueryBindings[]>(sql);
			try {
				return consume(statement.iterate(...params));
			} finally {
				statement.finalize();
			}
		},
		threadId,
	);
}

/**
 * Like {@link getAll}, but through `db.prepare` so the statement is not cached.
 * Use for queries whose SQL text varies per call (a variable-length `IN` list),
 * where each distinct arity would otherwise add a `db.query` cache entry.
 */
export function getAllUncached<O>(db: Database, query: Compilable<O>): O[] {
	return withEventLoopLabel("query", () => {
		const { sql, params } = compileForBun(query);
		return db.prepare<O, SQLQueryBindings[]>(sql).all(...params);
	});
}

/** Bounded recovery reads reject lossy integer conversion before encoding state. */
export function getAllExactIntegers<O>(db: Database, query: Compilable<O>): O[] {
	return withEventLoopLabel("query", () => {
		const { sql, params } = compileForBun(query);
		const statement = db.prepare<O, SQLQueryBindings[]>(sql).safeIntegers(true);
		try {
			return statement.all(...params);
		} finally {
			statement.finalize();
		}
	});
}

/**
 * Upper bound on keys bound into one `IN (...)` list. SQLite's default
 * SQLITE_MAX_VARIABLE_NUMBER is 999 on older builds and each query binds a few
 * extra parameters besides the list, so 500 leaves wide headroom.
 */
const MAX_IN_LIST_KEYS = 500;

/** Split `keys` into consecutive slices of at most {@link MAX_IN_LIST_KEYS}. */
export function chunkKeys<T>(keys: readonly T[], size = MAX_IN_LIST_KEYS): T[][] {
	const chunks: T[][] = [];
	for (let i = 0; i < keys.length; i += size) chunks.push(keys.slice(i, i + size));
	return chunks;
}

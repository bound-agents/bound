# Domain query modules

Cross-table read queries that no single-table finder in the parent
`repositories/` directory can hold — JOINs, aggregates spanning multiple
tables, and operation-shaped projections. `scripts/validate-read-centralization.ts`
enforces that new SQL reads land in `repositories/` rather than inline in
feature code.

Conventions:

- Named by the **operation**, not a table (e.g. `memory-with-source.ts`,
  `threads-directory-listing.ts`), and re-exported from `../index.ts`.
- Standalone synchronous functions taking `db: Database` first — no classes,
  reads only.
- Built with the compile-only Kysely `queryBuilder` (`../../query-builder.ts`)
  and executed via `getOne` (`T | null`, never `undefined`) or `getAll` (`T[]`).
  Use `getAllUncached` (with `chunkKeys` for large inputs) when `IN (...)` list
  length varies per call, so variable-arity SQL neither bloats `db.query`'s
  statement cache nor exceeds SQLite's bind-parameter limit. Keep raw SQL only
  when an exported SQL constant is part of a test or bootstrap contract (e.g.
  `interrupted-tool-use.ts`).
- Declare a purpose-built row interface in the module when the projection
  differs from a single table's `SyncedTableRowMap[T]` row.
- Reusable subquery/expression builders shared across modules live in
  `sql-fragments.ts`, which `../index.ts` does not re-export.

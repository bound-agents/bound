/**
 * Source files whose contents decide what opening a database migrates: table,
 * index, and trigger DDL, startup migrations, and connection pragmas (#1116).
 * Paths are relative to `packages/core/src/`.
 */
export const SCHEMA_MIGRATION_SOURCES = [
	"schema.ts",
	"metrics-schema.ts",
	"database.ts",
	"external-wake-erasures.ts",
	"external-wake-sends.ts",
	"external-wake-turns.ts",
	"memory-relations.ts",
	"row-buckets.ts",
] as const;

/**
 * SHA-256 over {@link SCHEMA_MIGRATION_SOURCES} (each normalized to LF, joined
 * as `name\0contents\0`). `createAppContext` records it in `host_meta`; `bound
 * service upgrade` skips its database copy when the staged binary's value
 * matches the recorded one. `schema-fingerprint.test.ts` fails whenever a
 * listed file changes without this constant being updated, so no schema or
 * migration change can reuse an old fingerprint.
 */
export const SCHEMA_MIGRATION_FINGERPRINT =
	"b9f00388a9c1018ee0f8c2fef99f090947b7a76134faa926676c75f0a8f556c4";

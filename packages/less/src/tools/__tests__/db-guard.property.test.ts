import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import fc from "fast-check";
import { checkDbCommand, checkDbRead, checkDbWrite, isBoundDbPath } from "../db-guard";

test("database path classification includes the conventional names and SQLite sidecars", () => {
	const cwd = tmpdir();
	fc.assert(
		fc.property(
			fc.constantFrom("data", "DATA", "metadata", "0"),
			fc.constantFrom("bound", "0", "1", "-1", "__proto__", ""),
			fc.constantFrom(".db", ".sqlite", ".sqlite3", ".dbml"),
			fc.constantFrom("", "-wal", "-shm", "-journal", "-old"),
			fc.boolean(),
			(parent, stem, extension, sidecar, caps) => {
				const expected =
					extension !== ".dbml" &&
					sidecar !== "-old" &&
					(parent.toLowerCase() === "data" || (stem === "bound" && extension === ".db"));
				const name = `${stem}${extension}${sidecar}`;
				const relative = `${parent}${sep}.${sep}${caps ? name.toUpperCase() : name}`;
				for (const input of [relative, `${cwd}${sep}${relative}`, join(cwd, relative)]) {
					expect(isBoundDbPath(input, cwd)).toBe(expected);
					expect(checkDbRead(input, cwd) !== null).toBe(expected);
					expect(checkDbWrite("write", input, cwd) !== null).toBe(expected);
				}
			},
		),
		{ numRuns: 140 },
	);
});

test("database command advisory recognizes bare CLI tokens and conventional database arguments", () => {
	fc.assert(
		fc.property(
			fc.constantFrom("", "echo ok;", "echo ok | ", "echo ok && ", "("),
			fc.constantFrom("sqlite", "sqlite3", "SQLITE3"),
			fc.constantFrom("", " \"0.sqlite\" 'SELECT 1'", "\n", ";", ")"),
			fc.constantFrom("", "-wal", "-journal", "-shm"),
			(prefix, cli, tail, sidecar) => {
				expect(checkDbCommand(`${prefix}${cli}${tail}`)).not.toBeNull();
				expect(checkDbCommand(`cp 'data/BOUND.DB${sidecar}' backup`)).not.toBeNull();
				expect(checkDbCommand(`echo ${cli}-wrapper fixtures/app.db`)).toBeNull();
				// data/ databases are protected for shell commands exactly as for file tools.
				expect(checkDbCommand(`echo ${cli}-wrapper data/fixture.db`)).not.toBeNull();
			},
		),
		{ numRuns: 100 },
	);
});

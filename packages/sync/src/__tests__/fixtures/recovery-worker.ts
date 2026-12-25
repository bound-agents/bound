import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";

const [mode, ready] = process.argv.slice(2);
const send = (value: unknown) => process.send?.(JSON.stringify(value));
send({ kind: "ready" });
if (mode === "duplicate-ready") send({ kind: "ready" });
process.on("message", ({ path }: { path: string }) => {
	using db = new Database(path, { readonly: true });
	db.exec("BEGIN");
	db.query("SELECT value FROM host_meta LIMIT 1").get();
	if (mode === "crash") process.exit(7);
	if (mode === "malformed") {
		send({ kind: "budget", ms: 10_000 });
		send({ kind: "proof", proof: { digest: `recovery-v2:${"0".repeat(64)}` } });
	}
	if (mode === "oversized")
		send({ kind: "schema-mismatch", table: "files", padding: "x".repeat(8_192) });
	if (mode === "invalid-json") process.send?.("{");
	if (mode === "invalid-budget") send({ kind: "budget", ms: 1 });
	if (mode === "encoding") send({ kind: "invalid-database", database: "encoding" });
	if (mode === "invalid-row") send({ kind: "invalid-row-image" });
	if (mode === "read-failed") send({ kind: "read-failed" });
	if (ready) writeFileSync(ready, "ready");
	// One native step, not a timer or an interruptible JavaScript loop. It
	// holds the already-pinned WAL view even after the parent sends a kill.
	db.query(
		`WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL
		SELECT x+1 FROM c WHERE x<2000000000) SELECT count(*) FROM c`,
	).get();
});

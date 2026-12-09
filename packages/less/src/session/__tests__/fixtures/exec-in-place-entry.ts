// Fixture for exec-in-place.test.ts: stage "first" prints its PID and execs
// itself as stage "second", which prints its PID and an env var carried over.
import { writeSync } from "node:fs";
import { execInPlace } from "../../exec-in-place";

const stage = process.argv[2];
if (stage === "first") {
	writeSync(1, `first:${process.pid}\n`);
	const result = execInPlace([process.execPath, import.meta.path, "second"], {
		...process.env,
		EXEC_MARK: "carried",
	});
	writeSync(2, `failed:${result.ok ? "returned" : result.reason}\n`);
	process.exit(3);
} else {
	writeSync(1, `second:${process.pid}:${process.env.EXEC_MARK}\n`);
}

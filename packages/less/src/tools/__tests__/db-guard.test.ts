import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { checkDbCommand, checkDbRead, checkDbWrite, isBoundDbPath } from "../db-guard";

const CWD = "/Users/op/projects/bound";

describe("isBoundDbPath (#207)", () => {
	it("matches bound.db and its WAL/SHM/journal siblings anywhere", () => {
		expect(isBoundDbPath("/Users/op/bound/bound.db", CWD)).toBe(true);
		expect(isBoundDbPath("bound.db", CWD)).toBe(true);
		expect(isBoundDbPath("../bound/bound.db-wal", CWD)).toBe(true);
		expect(isBoundDbPath("/x/bound.db-shm", CWD)).toBe(true);
		expect(isBoundDbPath("/x/bound.db-journal", CWD)).toBe(true);
		expect(isBoundDbPath("/x/BOUND.DB", CWD)).toBe(true);
	});

	it("matches generic sqlite files only under a data/ directory", () => {
		expect(isBoundDbPath("/srv/bound/data/agent.db", CWD)).toBe(true);
		expect(isBoundDbPath("/srv/bound/data/agent.sqlite", CWD)).toBe(true);
		expect(isBoundDbPath("/srv/bound/data/agent.sqlite3-wal", CWD)).toBe(true);
		expect(isBoundDbPath("data/store.db", CWD)).toBe(true);
	});

	it("leaves sqlite files outside data/ alone (fixtures, assets)", () => {
		expect(isBoundDbPath("packages/core/src/__tests__/fixture.db", CWD)).toBe(false);
		expect(isBoundDbPath("/tmp/scratch.sqlite", CWD)).toBe(false);
		expect(isBoundDbPath("assets/levels.db", CWD)).toBe(false);
	});

	it("leaves non-database files alone", () => {
		expect(isBoundDbPath("README.md", CWD)).toBe(false);
		expect(isBoundDbPath("data/notes.txt", CWD)).toBe(false);
		expect(isBoundDbPath("bound.dbml", CWD)).toBe(false);
	});
});

describe("checkDbWrite (#207)", () => {
	it("refuses writes to the system DB with an actionable message", () => {
		const msg = checkDbWrite("boundless_write", "~/bound/bound.db", CWD);
		expect(msg).toContain("boundless_write");
		expect(msg).toStartWith("[guard:db-guard] blocked: ");
		expect(msg).toContain("refused to write");
		expect(msg).toContain("soft-deletion");
	});

	it("returns null for ordinary paths", () => {
		expect(checkDbWrite("boundless_write", "src/index.ts", CWD)).toBeNull();
	});
});

describe("checkDbRead (#207)", () => {
	it("advises toward the query tool without blocking", () => {
		const note = checkDbRead("/srv/bound/data/bound.db", CWD);
		expect(note).toContain("query");
		expect(note).toStartWith("[guard:db-guard] advisory: ");
	});

	it("returns null for ordinary paths", () => {
		expect(checkDbRead("docs/notes.md", CWD)).toBeNull();
	});
});

describe("checkDbCommand (#207, fail-closed #580)", () => {
	it("blocks sqlite3 CLI invocations", () => {
		expect(checkDbCommand("sqlite3 /x/bound.db 'SELECT 1'")).toStartWith(
			"[guard:db-guard] blocked: ",
		);
		expect(checkDbCommand("cat dump.sql | sqlite3 data/app.db")).toContain("[guard:db-guard]");
		expect(checkDbCommand("sqlite /x/whatever.db")).toContain("[guard:db-guard]");
		expect(checkDbCommand("/usr/bin/sqlite3 x.db")).toContain("SQLite CLI");
		expect(checkDbCommand("env FOO=1 sqlite3 x.db")).toContain("SQLite CLI");
	});

	it.each([
		["bash", "boundctl sync-recovery-reset peer-site --yes"],
		["powershell", "boundctl.exe sync-recovery-reset peer-site --yes"],
		["cmd", "boundctl.exe sync-recovery-reset peer-site --yes"],
	] as const)(
		"refuses a recovery reset from %s without needing an explicit DB path",
		(dialect, command) => {
			expect(checkDbCommand(command, { dialect })).toContain("run from an operator shell");
		},
	);

	it.each([
		["bash", "boundctl guest-layer remove alpine --yes"],
		["bash", "boundctl 'guest-layer' 'remove' sandbox.guest_layer.odd-suffix --yes"],
		["powershell", "boundctl.exe guest-layer remove alpine --yes"],
		["cmd", "boundctl.exe guest-layer remove alpine --yes"],
	] as const)(
		"refuses guest-layer removal from %s without an explicit DB path",
		(dialect, command) => {
			expect(checkDbCommand(command, { dialect })).toContain("run from an operator shell");
			expect(checkDbCommand("boundctl guest-layer list", { dialect })).toBeNull();
		},
	);

	it.each([
		'grep -rn "guest-layer remove" docs',
		'rg "boundctl guest-layer remove" docs',
		'git commit -m "add guest-layer remove"',
		'git commit -m "add boundctl guest-layer remove"',
		"echo guest-layer remove",
		"echo boundctl guest-layer remove",
		"boundctl --help; echo guest-layer remove",
	])("allows guest-layer mention: %s", (command) => {
		expect(checkDbCommand(command)).toBeNull();
	});

	it.each([
		"/usr/local/bin/boundctl guest-layer remove alpine --yes",
		'"/opt/tools/boundctl" "guest-layer" "remove" alpine --yes',
		"printf alpine | xargs boundctl guest-layer remove --yes",
		'sh -c "boundctl guest-layer remove alpine --yes"',
		"grep text docs; boundctl guest-layer remove alpine --yes",
		'git commit -m "safe" && boundctl guest-layer remove alpine --yes',
	])("blocks guest-layer invocation: %s", (command) => {
		expect(checkDbCommand(command)).toContain("run from an operator shell");
	});

	it("blocks commands that target bound.db even without the CLI", () => {
		expect(checkDbCommand("cp ~/bound/bound.db /tmp/backup.db")).toContain("[guard:db-guard]");
		expect(checkDbCommand("rm bound.db-wal")).toContain("[guard:db-guard]");
		expect(checkDbCommand("echo x > data/agent.db")).toContain("[guard:db-guard]");
		expect(checkDbCommand("DB=bound.db ./script")).toContain("[guard:db-guard]");
		expect(checkDbCommand("tool --db=data/agent.sqlite")).toContain("[guard:db-guard]");
	});

	it("blocks database paths inside inline script arguments", () => {
		const cwd = "/srv";
		expect(
			checkDbCommand(`python3 -c "import sqlite3; sqlite3.connect('data/bound.db')"`, { cwd }),
		).toContain("targets data/bound.db");
		expect(
			checkDbCommand(`bun -e "new (require('bun:sqlite').Database)('data/bound.db')"`, { cwd }),
		).toContain("targets data/bound.db");
		expect(checkDbCommand(`node -e "open('data/bound.db')"`, { cwd })).toContain(
			"targets data/bound.db",
		);
		expect(
			checkDbCommand(`bun -e "new (require('bun:sqlite').Database)('/srv/x/bound.db')"`, { cwd }),
		).toContain("[guard:db-guard] blocked:");
		expect(checkDbCommand(`node -e "open('bound.db')"`, { cwd })).toContain(
			"[guard:db-guard] blocked:",
		);
	});

	it("does not treat an inline-script import of sqlite3 as a CLI invocation", () => {
		expect(checkDbCommand(`python3 -c "import sqlite3; print(1)"`)).toBeNull();
		expect(
			checkDbCommand(`python3 -c "import sqlite3; sqlite3.connect('fixtures/x.db')"`, {
				cwd: "/srv",
			}),
		).toBeNull();
	});

	it("sees through quoting and escapes", () => {
		expect(checkDbCommand(`rm "bound".db`)).toContain("[guard:db-guard]");
		expect(checkDbCommand("rm b\\ound.db")).toContain("[guard:db-guard]");
		expect(checkDbCommand("'sqlite3' x.db")).toContain("[guard:db-guard]");
	});

	it("resolves relative paths against the cwd option (data/ layout)", () => {
		expect(checkDbCommand("rm agent.db", { cwd: "/srv/bound/data" })).toContain("[guard:db-guard]");
		expect(checkDbCommand("rm agent.db", { cwd: "/srv/fixtures" })).toBeNull();
	});

	it("clears search commands whose arguments are search text", () => {
		expect(checkDbCommand("grep -rn bound.db docs")).toBeNull();
		expect(checkDbCommand("rg 'sqlite3' packages")).toBeNull();
		expect(checkDbCommand("git log --grep bound.db")).toBeNull();
	});

	it("fails closed: an unparseable command is inspected token-by-token with no exemptions", () => {
		// Unterminated quote: the bash parser reports an error, so the grep
		// exemption no longer applies and the bound.db token blocks the call.
		const verdict = checkDbCommand("grep bound.db docs 'unterminated");
		expect(verdict).toStartWith("[guard:db-guard] blocked: ");
		expect(verdict).toContain("could not be parsed structurally");
	});

	it("inspects non-bash dialects lexically and blocks on any hit", () => {
		expect(
			checkDbCommand("Select-String bound.db docs", {
				dialect: "powershell",
				toolName: "boundless_pwsh",
			}),
		).toContain("boundless_pwsh refused to run this command");
		expect(checkDbCommand("type data\\agent.db", { dialect: "cmd" })).toContain("[guard:db-guard]");
		expect(checkDbCommand("Get-ChildItem", { dialect: "powershell" })).toBeNull();
	});

	it("stays quiet on unrelated commands", () => {
		expect(checkDbCommand("bun test packages/core")).toBeNull();
		expect(checkDbCommand("git status")).toBeNull();
		// 'sqlite' as a substring of another word is not an invocation
		expect(checkDbCommand("echo sqlite3-is-cool")).toBeNull();
		expect(checkDbCommand("cat packages/core/src/__tests__/fixture.db")).toBeNull();
		expect(checkDbCommand("cat bound.dbml")).toBeNull();
	});
});

describe("isBoundDbPath fail-closed resolution (#580)", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "db-guard-"));
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("follows a symlink with an innocuous name to the system database", () => {
		if (process.platform === "win32") return;
		mkdirSync(join(root, "data"));
		writeFileSync(join(root, "data", "bound.db"), "");
		symlinkSync(join(root, "data", "bound.db"), join(root, "innocent.txt"));
		expect(isBoundDbPath("innocent.txt", root)).toBe(true);
		expect(checkDbWrite("boundless_write", "innocent.txt", root)).toContain("blocked");
	});

	it("follows a symlinked parent directory into data/", () => {
		if (process.platform === "win32") return;
		mkdirSync(join(root, "data"));
		symlinkSync(join(root, "data"), join(root, "store"));
		expect(isBoundDbPath("store/agent.db", root)).toBe(true);
	});

	it("treats a path that cannot be inspected as protected", () => {
		if (process.platform === "win32") return;
		symlinkSync(join(root, "loop-a"), join(root, "loop-b"));
		symlinkSync(join(root, "loop-b"), join(root, "loop-a"));
		// ELOOP is neither "exists" nor "missing": the guard cannot clear it.
		expect(isBoundDbPath("loop-a", root)).toBe(true);
	});

	it("clears an ordinary existing file and a missing one", () => {
		writeFileSync(join(root, "notes.txt"), "");
		expect(isBoundDbPath("notes.txt", root)).toBe(false);
		expect(isBoundDbPath("missing/new.ts", root)).toBe(false);
	});
});

it("classifies a dotted absolute path like its normalized equivalent", () => {
	const cwd = tmpdir();
	expect(isBoundDbPath([cwd, "data", ".", "0.db"].join(sep), cwd)).toBe(true);
});

it("blocks when sqlite is the final command token", () => {
	expect(checkDbCommand("sqlite")).toContain("[guard:db-guard] blocked:");
});
